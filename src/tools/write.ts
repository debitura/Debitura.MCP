import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ApiAuth, CustomerApiClient } from "../client.js";
import { API_BASE_URL, SERVER_VERSION } from "../config.js";
import { jsonResult, apiErrorResult, isBusinessErrorResponse } from "./results.js";
import { claimLinesSchema, validateClaimAmountAndAge } from "./claim-amount.js";

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
} as const;

const MAX_FILE_BYTES = 25 * 1024 * 1024;

/**
 * Allowed file extensions for upload_case_file.
 * Mirrors the allow-list enforced by the Debitura Customer API's file-upload endpoint.
 */
const ALLOWED_EXTENSIONS = new Set([
  ".pdf",
  ".xls",
  ".xlsx",
  ".csv",
  ".txt",
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
]);

export function registerWriteTools(
  server: McpServer,
  api: CustomerApiClient,
  auth: ApiAuth,
  options: { oauth: boolean } = { oauth: false },
): void {
  // DEB-9577: these sentences appear only with OAuth sign-in switched on.
  const signedInAssignee = options.oauth
    ? ". When connected by signing in to Debitura, only the signed-in person may be named."
    : "";
  const signedInSender = options.oauth
    ? " When connected by signing in to Debitura, leave the sender out: the message is sent as the signed-in person, and naming anyone else is refused."
    : "";
  server.registerTool(
    "create_case",
    {
      title: "Create Collection Case",
      description:
        "Submit a debt collection case to Debitura. This is a LEGAL AND FINANCIAL ACTION: a collection " +
        "partner starts recovery against the debtor, and contractual fees apply on success.\n\n" +
        "Required workflow — never skip it:\n" +
        "1. Call preview_case first and show the user the pricing, assigned partner, and any contracts that need signing.\n" +
        "2. Ask the user to explicitly confirm submission.\n" +
        "3. Only then call this tool. NEVER call it without the user's explicit confirmation in this conversation.\n\n" +
        "Submission is idempotent: the server sends a unique Idempotency-Key and safely retries transient " +
        "network failures without risk of duplicate cases. A 422 response is a business rejection — read its " +
        "payload (it may contain signing URLs for required contracts, or duplicate-reference details).",
      inputSchema: {
        amountToRecover: z
          .number()
          .positive()
          .optional()
          .describe("Total principal amount. Omit when sending claimLines"),
        amountToRecoverOver6Months: z
          .number()
          .nonnegative()
          .optional()
          .describe("Cumulative principal more than 180 days overdue"),
        amountToRecoverOver12Months: z
          .number()
          .nonnegative()
          .optional()
          .describe("Cumulative principal more than 365 days overdue"),
        amountToRecoverOver24Months: z
          .number()
          .nonnegative()
          .optional()
          .describe("Cumulative principal more than 730 days overdue"),
        claimLines: claimLinesSchema,
        currencyCode: z.string().length(3).describe('ISO 4217 currency code, e.g. "EUR"'),
        debtor: z
          .object({
            type: z
              .enum(["Company", "Private"])
              .describe("Company (B2B) or Private individual (B2C)"),
            name: z.string().describe("Company name or person's full name"),
            contactPerson: z.string().optional().describe("Contact person (companies only)"),
            companyRegistrationNumber: z
              .string()
              .optional()
              .describe("Company registration number (VAT/CVR/org number)"),
            address: z.string().describe("Street address — required by the API"),
            zipCode: z.string().optional().describe("Postal/ZIP code"),
            city: z.string().describe("City — required by the API"),
            countryAlpha2: z.string().length(2).describe("Country (ISO 3166-1 alpha-2)"),
            stateAlpha2: z
              .string()
              .optional()
              .describe('US state code, e.g. "CA" — REQUIRED for United States debtors'),
            email: z.string().optional().describe("Debtor email"),
            phone: z.string().optional().describe("Debtor phone incl. country code"),
          })
          .describe("The debtor the claim is against"),
        date: z.string().describe("Invoice date (ISO 8601, e.g. 2026-03-01) — required by the API"),
        dueDate: z
          .string()
          .optional()
          .describe(
            "Case due date (ISO 8601). When omitted with claimLines, Debitura uses the oldest line due date.",
          ),
        claimDescription: z
          .string()
          .optional()
          .describe("Description of the claim (what the debt is for)"),
        comments: z
          .string()
          .optional()
          .describe(
            "Context for the collection partner, e.g. payment history or prior communication",
          ),
        creditorReference: z
          .string()
          .max(50)
          .optional()
          .describe(
            "RECOMMENDED: your own reference (e.g. invoice number). Helps avoid business duplicates and lets you look the case up later.",
          ),
        assignedUserEmail: z
          .string()
          .optional()
          .describe(
            "Email of the team member to own the case (use list_team_members to find valid team members)" +
              signedInAssignee,
          ),
        allowPendingContracts: z
          .boolean()
          .optional()
          .describe(
            "Accept the case even if contracts (SDCA/POA) are unsigned — it waits in PendingContractSigning with signing URLs returned",
          ),
        isTest: z
          .boolean()
          .optional()
          .describe("Create as test data (persisted but excluded from production metrics)"),
        tag: z.string().optional().describe("Optional tag for grouping test data"),
      },
      annotations: { title: "Create Collection Case", ...WRITE_ANNOTATIONS, idempotentHint: false },
    },
    async (input) => {
      const amountAndAgeError = validateClaimAmountAndAge(input, "create");
      if (amountAndAgeError) {
        return { isError: true, content: [{ type: "text", text: amountAndAgeError }] };
      }

      // Pre-validate US state requirement
      if (input.debtor.countryAlpha2.toUpperCase() === "US" && !input.debtor.stateAlpha2) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: 'debtor.stateAlpha2 is required for US debtors. Provide the two-letter state code, e.g. "CA" for California.',
            },
          ],
        };
      }

      // One key per confirmed create; reused across transient-failure retries so
      // the API can replay the stored response instead of double-creating.
      const idempotencyKey = randomUUID();
      const body = {
        amountToRecover: input.amountToRecover,
        amountToRecoverOver6Months: input.amountToRecoverOver6Months,
        amountToRecoverOver12Months: input.amountToRecoverOver12Months,
        amountToRecoverOver24Months: input.amountToRecoverOver24Months,
        claimLines: input.claimLines,
        currencyCode: input.currencyCode,
        debtor: input.debtor,
        date: input.date,
        dueDate: input.dueDate,
        claimDescription: input.claimDescription,
        comments: input.comments,
        creditorReference: input.creditorReference,
        assignedUserEmail: input.assignedUserEmail,
        allowPendingContracts: input.allowPendingContracts,
        isTest: input.isTest,
        tag: input.tag,
      };

      const attempt = () =>
        api.POST("/cases", {
          body,
          headers: { "Idempotency-Key": idempotencyKey },
        });

      let lastError: unknown;
      for (let i = 0; i < 3; i++) {
        try {
          const { data, error, response } = await attempt();
          if (data) return jsonResult(data);
          // Retry only transient upstream failures; everything else is final.
          if ([502, 503, 504].includes(response.status) && i < 2) continue;
          const overlay = createCaseGuidance(response.status, error, input.creditorReference);
          return apiErrorResult(response.status, error, overlay?.guidance, overlay?.handledCodes);
        } catch (err) {
          lastError = err; // network-level failure — safe to retry with the same key
        }
      }
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Network failure submitting the case after 3 attempts (idempotency key ${idempotencyKey}): ${String(lastError)}. The same key was used for all attempts, so no duplicate case was created. Use list_cases to check whether the case was created before retrying.`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "upload_case_file",
    {
      title: "Upload Case File",
      description:
        "Attach a document to a case (invoice copy, contract, correspondence, proof of delivery). " +
        "Max 25 MB. Allowed extensions: .pdf, .xls, .xlsx, .csv, .txt, .jpg, .jpeg, .png, .gif. " +
        "Provide the file content base64-encoded.",
      inputSchema: {
        caseId: z.string().uuid().describe("Debitura case ID (GUID)"),
        fileName: z.string().describe('File name including extension, e.g. "invoice-1042.pdf"'),
        contentBase64: z.string().describe("File content, base64-encoded"),
        contentType: z
          .string()
          .optional()
          .describe('MIME type, e.g. "application/pdf" (inferred from extension if omitted)'),
        description: z.string().optional().describe("Short description of the document"),
        documentType: z
          .enum([
            "OriginalInvoice",
            "AccountStatement",
            "Contract",
            "TermsAndConditions",
            "ProofOfDelivery",
            "Correspondence",
            "PaymentProof",
            "CourtDocument",
            "IdentityDocument",
            "DebtorDocuments",
            "CreditorDocuments",
            "PartnerDocuments",
            "DemandLetter",
            "Miscellaneous",
          ])
          .optional()
          .describe(
            "Optional document category. Omit when unknown: the file is stored as Not specified (null). " +
              "Choose OriginalInvoice (invoice / credit note), AccountStatement, Contract, TermsAndConditions, " +
              "ProofOfDelivery, DemandLetter, Correspondence, PaymentProof, CourtDocument, IdentityDocument, " +
              "or Miscellaneous (Other). Legacy names remain accepted: DebtorDocuments, CreditorDocuments, PartnerDocuments.",
          ),
      },
      annotations: { title: "Upload Case File", ...WRITE_ANNOTATIONS, idempotentHint: false },
    },
    async ({ caseId, fileName, contentBase64, contentType, description, documentType }) => {
      // Pre-validate file extension
      const ext = "." + (fileName.toLowerCase().split(".").pop() ?? "");
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `File extension "${ext}" is not allowed. Supported extensions: ${[...ALLOWED_EXTENSIONS].join(", ")}.`,
            },
          ],
        };
      }

      let bytes: Buffer;
      try {
        bytes = Buffer.from(contentBase64, "base64");
      } catch {
        return {
          isError: true,
          content: [{ type: "text", text: "contentBase64 is not valid base64." }],
        };
      }
      if (bytes.length === 0) {
        return { isError: true, content: [{ type: "text", text: "Decoded file is empty." }] };
      }
      if (bytes.length > MAX_FILE_BYTES) {
        return {
          isError: true,
          content: [
            { type: "text", text: `File is ${bytes.length} bytes — exceeds the 25 MB limit.` },
          ],
        };
      }

      const form = new FormData();
      form.append(
        "File",
        new Blob([new Uint8Array(bytes)], { type: contentType ?? guessMimeType(fileName) }),
        fileName,
      );
      if (description) form.append("Description", description);
      if (documentType) form.append("DocumentType", documentType);

      const response = await fetch(`${API_BASE_URL}/cases/${caseId}/files`, {
        method: "POST",
        // multipart upload bypasses the typed client; match its auth + User-Agent headers.
        headers: { ...auth.headers, "User-Agent": `debitura-mcp/${SERVER_VERSION}` },
        body: form,
      });
      // Same rule as the typed client's 401 hook (src/client.ts): drop a refused pass.
      if (response.status === 401) auth.onUnauthorized?.();
      const responseBody = await response.json().catch(() => undefined);
      if (!response.ok) return apiErrorResult(response.status, responseBody);
      return jsonResult(responseBody);
    },
  );

  server.registerTool(
    "send_case_message",
    {
      title: "Send Case Message",
      description:
        "Send a chat message on a case to the collection partner handling it. The partner is notified " +
        "by email. The message is attributed to a named team member, so a sender is REQUIRED: pass the " +
        "sender's userId or email from list_team_members. Ask the user who the message should be sent as " +
        "if it is not obvious." +
        signedInSender,
      inputSchema: {
        caseId: z.string().uuid().describe("Debitura case ID (GUID)"),
        message: z.string().min(1).describe("The message to send"),
        senderUserId: z
          .string()
          .uuid()
          .optional()
          .describe("Team member ID sending the message (from list_team_members)"),
        senderEmail: z
          .string()
          .optional()
          .describe("Team member email sending the message (alternative to senderUserId)"),
      },
      annotations: { title: "Send Case Message", ...WRITE_ANNOTATIONS, idempotentHint: false },
    },
    async ({ caseId, message, senderUserId, senderEmail }) => {
      // Rule: with a connected assistant's pass no sender is required; the Customer
      //       API posts as the connected person and refuses anyone else (DEB-9574).
      // Why: under OAuth the sender is locked to whoever connected the assistant.
      // Breaks if: the pre-check is applied to a pass (every message fails) or
      //       dropped for an API key (the Customer API's 400 replaces this guidance).
      if (!auth.delegated && !senderUserId && !senderEmail) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "A sender is required: provide senderUserId or senderEmail. Use the list_team_members tool to find valid team members, and ask the user who the message should be sent as.",
            },
          ],
        };
      }
      const { data, error, response } = await api.POST("/cases/{id}/chats", {
        params: { path: { id: caseId } },
        body: { message, userId: senderUserId, userEmail: senderEmail },
      });
      if (!data) return apiErrorResult(response.status, error);
      return jsonResult(data);
    },
  );
}

/**
 * create_case-specific overlay for the 422 business rejection.
 *
 * The generic renderer in apiErrorResult already turns each business error into
 * an actionable line. This adds context only create_case knows about:
 *  - a duplicate creditorReference should be looked up with `get_case` using the
 *    exact reference the agent just submitted, and
 *  - a missing debt collection contract means the user must sign before retry —
 *    point the agent at the signing URL in the rendered payload as the action.
 *
 * Returns undefined for non-business or unrecognised errors so nothing extra is
 * appended (graceful fallback — the body renders exactly as it otherwise would).
 *
 * When it does fire, it reports `handledCodes` — the business-error codes whose
 * recovery advice this overlay fully restates (with create_case-specific detail
 * like the exact creditorReference). The caller passes these to apiErrorResult
 * so the generic per-error hint for those codes is suppressed, leaving one
 * crisp instruction per error instead of two overlapping ones.
 */
function createCaseGuidance(
  status: number,
  body: unknown,
  creditorReference: string | undefined,
): { guidance: string; handledCodes: Set<string> } | undefined {
  if (status !== 422 || !isBusinessErrorResponse(body)) return undefined;

  const codes = new Set((body.businessErrors ?? []).map((e) => e.type).filter(Boolean) as string[]);
  const tips: string[] = [];
  const handledCodes = new Set<string>();

  if (codes.has("DuplicateCreditorReference")) {
    const ref = creditorReference ? ` "${creditorReference}"` : "";
    tips.push(
      `A case with creditorReference${ref} already exists. Do NOT retry create_case — call get_case with creditorReference${ref} to retrieve the existing case.`,
    );
    handledCodes.add("DuplicateCreditorReference");
  }

  if (codes.has("MissingDebtCollectionContract") || codes.has("MissingPowerOfAttorney")) {
    tips.push(
      "A required contract is unsigned. Present the signing URL above to the user (the combined signing link if shown), then retry create_case once signing is complete — or pass allowPendingContracts to queue the case in PendingContractSigning.",
    );
    handledCodes.add("MissingDebtCollectionContract");
    handledCodes.add("MissingPowerOfAttorney");
  }

  // UnsupportedCountry/Currency and NoPartnerAvailable are covered by the generic
  // per-error hints (preview_case for eligibility) — no create_case-specific
  // overlay needed, so they intentionally fall through to the rendered lines.

  return tips.length > 0 ? { guidance: tips.join("\n"), handledCodes } : undefined;
}

// Only the extensions in ALLOWED_EXTENSIONS can reach this function — uploads with any
// other extension are rejected before guessMimeType is called, so the map is kept in sync
// with the allow-list (no unreachable entries).
function guessMimeType(fileName: string): string {
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  const map: Record<string, string> = {
    pdf: "application/pdf",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    csv: "text/csv",
    txt: "text/plain",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
  };
  return map[ext] ?? "application/octet-stream";
}
