import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ApiAuth, CustomerApiClient } from "../client.js";
import { API_BASE_URL, MCP_EXCHANGE_KEY, SERVER_VERSION } from "../config.js";
import { jsonResult, apiErrorResult, isBusinessErrorResponse } from "./results.js";
import { claimLinesSchema, validateClaimAmountAndAge } from "./claim-amount.js";

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
} as const;

const MAX_FILE_BYTES = 25 * 1024 * 1024;

// The deployed server already has exchange key material shared across processes.
// A local key-only MCP can issue reviews for its current process without more configuration.
const validationReviewKey = createHmac("sha256", MCP_EXCHANGE_KEY ?? randomBytes(32))
  .update("debitura-validation-review-v1")
  .digest();

const closureReviewKey = createHmac("sha256", MCP_EXCHANGE_KEY ?? randomBytes(32))
  .update("debitura-closure-review-v1")
  .digest();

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
    ? " When connected by signing in to Debitura, the sender defaults to the signed-in person and naming anyone else is refused."
    : "";
  server.registerTool(
    "create_case",
    {
      title: "Create Collection Case",
      description:
        "Submits a debt collection case. A collection partner starts recovery against the debtor and contractual fees apply on success. " +
        "Submission requires the user’s explicit confirmation in the current conversation after reviewing the pricing, assigned partner and required contracts. " +
        "Retries of the same request use an idempotency key. A business rejection may include contract signing URLs or duplicate-reference details.",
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
          .describe("Email of the team member to own the case" + signedInAssignee),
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

  const area = z.enum([
    "CorrectDebtorAddress",
    "ConfirmDebtorIdentity",
    "DescribeClaim",
    "ProvideCompanyRegistration",
    "ConfirmClaimAmount",
    "ConfirmClaimCurrency",
    "ConfirmCreditorIdentity",
  ]);
  server.registerTool(
    "answer_validation_request",
    {
      title: "Answer Validation Request",
      description:
        "Call get_case_validation first and draft a complete answer using confirmed facts. Review the exact draft with the user and obtain their explicit yes in this conversation. Only then call again with the same draft, reviewKey and confirmed: true. If anything changes, review again. Use the returned Creditor portal link if price, partner or evidence requires the portal.",
      inputSchema: {
        caseId: z.string().uuid(),
        expectedRunId: z.string().uuid(),
        edits: z
          .array(
            z.strictObject({
              resolutionArea: area,
              field: z.string().min(1),
              value: z.string().min(1),
            }),
          )
          .max(50)
          .optional(),
        explanations: z
          .array(z.strictObject({ resolutionArea: area, body: z.string().min(1).max(4000) }))
          .max(50)
          .optional(),
        adminRequestReplies: z
          .array(
            z.strictObject({
              adminRequestId: z.string().uuid(),
              body: z.string().min(1).max(4000),
            }),
          )
          .max(1)
          .optional(),
        userEmail: z
          .string()
          .email()
          .optional()
          .describe(
            "Required with an API key. A signed-in connection acts as the connected person.",
          ),
        reviewKey: z
          .string()
          .optional()
          .describe("The key from reviewing this exact answer. Reuse it to retry."),
        confirmed: z
          .boolean()
          .optional()
          .describe(
            "True only after the user explicitly confirms this exact answer in this conversation.",
          ),
      },
      annotations: {
        title: "Answer Validation Request",
        ...WRITE_ANNOTATIONS,
        idempotentHint: true,
      },
    },
    async ({
      caseId,
      expectedRunId,
      edits,
      explanations,
      adminRequestReplies,
      userEmail,
      reviewKey,
      confirmed,
    }) => {
      if (!edits?.length && !explanations?.length && !adminRequestReplies?.length) {
        return validationAnswerError(
          "Include at least one requested correction, explanation or reply.",
        );
      }
      if (!auth.delegated && !userEmail) {
        return validationAnswerError(
          "Name the active team member submitting this response using userEmail.",
        );
      }

      const body = { expectedRunId, edits, explanations, adminRequestReplies, userEmail };
      // Rule: only a review issued by this MCP for the same credential and payload can be submitted.
      // Why: edits or a change of connection after consent require a new review. A retry keeps the original response key.
      // Breaks if: the review makes a POST, a caller can compute the signature, or a refreshed pass changes the key.
      const credential = auth.delegated
        ? auth.headers.Authorization?.split(".")[1]
        : auth.headers.XApiKey;
      const sign = (nonce: string) =>
        createHmac("sha256", validationReviewKey)
          .update(JSON.stringify([auth.delegated, credential, nonce, caseId, body]))
          .digest();
      if (!confirmed) {
        const nonce = randomUUID();
        return jsonResult({
          status: "confirmation_required",
          message: "Show this exact draft to the user and ask for an explicit yes before sending.",
          caseId,
          ...body,
          reviewKey: `${nonce}.${sign(nonce).toString("hex")}`,
        });
      }
      const [nonce, signature, extra] = reviewKey?.split(".") ?? [];
      if (
        extra !== undefined ||
        !nonce ||
        !z.string().uuid().safeParse(nonce).success ||
        !signature ||
        !/^[0-9a-f]{64}$/.test(signature) ||
        !timingSafeEqual(Buffer.from(signature, "hex"), sign(nonce))
      ) {
        return validationAnswerError(
          "Review this exact draft on the current connection and get the user's confirmation before submitting.",
        );
      }

      try {
        const { data, error, response } = await api.POST("/cases/{id}/validation/responses", {
          params: { path: { id: caseId }, header: { "Idempotency-Key": nonce } },
          body,
        });
        if (data) return jsonResult(data);
        if ([502, 503, 504].includes(response.status)) {
          return validationAnswerError(
            "Submission could not be verified. Retry the same confirmed answer with the same reviewKey.",
          );
        }
        return apiErrorResult(response.status, error);
      } catch {
        return validationAnswerError(
          "Submission could not be verified. Retry the same confirmed answer with the same reviewKey.",
        );
      }
    },
  );

  // DEB-9709: closing a case follows the create_case pattern. The first call only previews;
  // the second sends exactly what the person reviewed. The reviewKey carries the API's
  // previewVersion and is signed over the credential, the case and the answer.
  const closureCredential = () =>
    auth.delegated ? auth.headers.Authorization?.split(".")[1] : auth.headers.XApiKey;
  const signClosure = (parts: unknown[]) =>
    createHmac("sha256", closureReviewKey)
      .update(JSON.stringify([auth.delegated, closureCredential(), ...parts]))
      .digest("hex");
  const readClosureKey = (key: string | undefined, parts: (version: string) => unknown[]) => {
    const [nonce, version, signature, extra] = key?.split(".") ?? [];
    if (
      extra !== undefined ||
      !nonce ||
      !z.string().uuid().safeParse(nonce).success ||
      !version ||
      !/^[0-9A-Fa-f]{1,128}$/.test(version) ||
      !signature ||
      !/^[0-9a-f]{64}$/.test(signature) ||
      !timingSafeEqual(
        Buffer.from(signature, "hex"),
        Buffer.from(signClosure([nonce, ...parts(version)]), "hex"),
      )
    )
      return undefined;
    return version;
  };
  const closureEmail = z
    .string()
    .email()
    .optional()
    .describe(
      "Required with an API key: the team member closing the case. A signed-in connection acts as the connected person.",
    );

  server.registerTool(
    "close_case",
    {
      title: "Close Case",
      description:
        "Close or withdraw a case, as Close case in the Debitura portal. Call it first without `confirmed`: it returns what happens " +
        "(path `withdraw`: the collection period has ended and the case closes now, free of charge; path `request`: a closure request " +
        "to the partner with one of two reasons, which pauses the case; path `portal`: only possible in the portal, use the link), " +
        "what the client may owe and the exact `consent` sentence. For `request`, ask the person which reason applies " +
        "(`paidDirectly`: the debtor paid them the full outstanding amount directly; `noLongerWanted`) — never choose it, the amount " +
        "or the date for them. Show the outcome and the consent sentence word for word and get an explicit yes in this conversation. " +
        "Only then call again with the same input, the returned reviewKey and confirmed: true.",
      inputSchema: {
        caseId: z.string().uuid(),
        reasonType: z.enum(["paidDirectly", "noLongerWanted"]).optional(),
        reportedAmount: z
          .number()
          .positive()
          .optional()
          .describe("With paidDirectly: the full outstanding amount the debtor paid."),
        reportedDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("With paidDirectly: the payment date, YYYY-MM-DD, not in the future."),
        reason: z
          .string()
          .max(2000)
          .optional()
          .describe("Anything the person wants to add for the partner."),
        userEmail: closureEmail,
        reviewKey: z
          .string()
          .optional()
          .describe("The key from the preview of this exact closure."),
        confirmed: z
          .boolean()
          .optional()
          .describe(
            "True only after the person explicitly confirmed this exact closure in this conversation.",
          ),
      },
      annotations: { title: "Close Case", ...WRITE_ANNOTATIONS, idempotentHint: true },
    },
    async ({
      caseId,
      reasonType,
      reportedAmount,
      reportedDate,
      reason,
      userEmail,
      reviewKey,
      confirmed,
    }) => {
      if (!auth.delegated && !userEmail)
        return validationAnswerError("Name the team member closing the case using userEmail.");
      const details = { reasonType, reportedAmount, reportedDate, reason, userEmail };
      if (!confirmed) {
        const { data, error, response } = await api.POST("/cases/{id}/closure/preview", {
          params: { path: { id: caseId } },
          body: details,
        });
        if (!data) return apiErrorResult(response.status, error);
        if (data.path === "portal" || data.path === "closed") return jsonResult(data);
        // Rule: on the request path an open request is shown, not sent again; an ended period still offers the withdrawal.
        // Why: as the portal, which shows "already open" only while the period runs (DEB-9709 review).
        // Breaks if: an open request hides the free withdrawal after the period ends.
        if (data.path === "request" && data.pendingRequest && !data.pendingRequest.answered)
          return jsonResult({
            ...data,
            status: "already_open",
            instruction: data.pendingRequest.canAnswer
              ? "The partner asked to close this case. Use answer_closure_request with the person's answer."
              : "A closure request is already open. The partner's reply will appear in the case chat.",
          });
        if (data.path === "request" && !reasonType)
          return jsonResult({
            ...data,
            status: "reason_required",
            instruction: "Ask the person which reason applies, then preview again with it.",
          });
        const nonce = randomUUID();
        return jsonResult({
          ...data,
          status: "confirmation_required",
          instruction:
            data.path === "withdraw"
              ? "Show the outcome and the consent sentence to the person and ask for an explicit yes. The case closes at once; no reason or note is sent with a withdrawal."
              : "Show the outcome, the message the partner receives and the consent sentence to the person, and ask for an explicit yes before closing.",
          reviewKey: `${nonce}.${data.previewVersion}.${signClosure([nonce, data.previewVersion, data.path, caseId, details])}`,
        });
      }

      // Rule: the review key is signed over the credential, case, input, previewed path and preview version; the path sent
      //       is the one the key was signed for, never inferred from the input.
      // Why: only the reviewed closure may be sent; a withdraw previewed with a note must still withdraw (DEB-9709 verifier).
      // Breaks if: the path is derived from reasonType, or any signed part is dropped.
      const signedPath = (["withdraw", "request"] as const).find((p) =>
        readClosureKey(reviewKey, (v) => [v, p, caseId, details]),
      );
      const path = signedPath;
      const version = path && readClosureKey(reviewKey, (v) => [v, path, caseId, details]);
      if (!version)
        return validationAnswerError(
          "Preview this exact closure on the current connection and get the person's confirmation first.",
        );
      const { data, error, response } =
        path === "withdraw"
          ? await api.POST("/cases/{id}/withdraw", {
              params: { path: { id: caseId } },
              body: { previewVersion: version, confirmWithdrawal: true, userEmail },
            })
          : await api.POST("/cases/{id}/closure-requests", {
              params: { path: { id: caseId } },
              body: { ...details, previewVersion: version, understandFees: true },
            });
      return data ? jsonResult(data) : apiErrorResult(response.status, error);
    },
  );

  server.registerTool(
    "answer_closure_request",
    {
      title: "Answer Closure Request",
      description:
        "Answer a closure request the collection partner sent (see `pendingRequest` with `canAnswer: true` from close_case). " +
        "`approve` accepts the exact Withdrawal Fee the partner offered and closes the case; it needs the person signed in. " +
        "`paidDirectly` reports that the debtor paid the full outstanding amount directly; `keepOpen` resumes collection. " +
        "Never choose the answer for the person. Call first without `confirmed`, show the answer and any fee, get an explicit yes, " +
        "then call again with the returned reviewKey and confirmed: true.",
      inputSchema: {
        caseId: z.string().uuid(),
        requestId: z.string().uuid(),
        response: z.enum(["approve", "paidDirectly", "keepOpen"]),
        amount: z
          .number()
          .positive()
          .optional()
          .describe("With approve: the exact offered amount."),
        reportedAmount: z
          .number()
          .positive()
          .optional()
          .describe("With paidDirectly: the full outstanding amount."),
        reportedDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("With paidDirectly: the payment date, YYYY-MM-DD."),
        userEmail: closureEmail,
        reviewKey: z.string().optional(),
        confirmed: z.boolean().optional(),
      },
      annotations: { title: "Answer Closure Request", ...WRITE_ANNOTATIONS, idempotentHint: true },
    },
    async ({
      caseId,
      requestId,
      response: answer,
      amount,
      reportedAmount,
      reportedDate,
      userEmail,
      reviewKey,
      confirmed,
    }) => {
      // Rule: approving a partner's fee is made only by the signed-in person, never by an API key.
      // Why: approval charges a Withdrawal Fee and closes the case; it mirrors the quote-accept rule (DEB-9705 rule 6).
      // Breaks if: the check moves after the preview or a key with a named userEmail can approve.
      if (answer === "approve" && !auth.delegated)
        return validationAnswerError(
          "Approving a fee needs the person signed in to Debitura. They can approve it in the case chat in the Creditor portal.",
        );
      if (!auth.delegated && !userEmail)
        return validationAnswerError("Name the team member answering using userEmail.");

      // Rule: both calls read the request from Debitura; the person agrees to the partner's offer as Debitura holds it.
      // Why: the assistant's own amount, a stale or foreign request id, or a switched-off flow must never reach a yes (DEB-9709 review).
      // Breaks if: the amount or currency comes from the tool input, or the key is issued without an answerable request.
      const preview = await api.POST("/cases/{id}/closure/preview", {
        params: { path: { id: caseId } },
        body: { userEmail },
      });
      if (!preview.data) return apiErrorResult(preview.response.status, preview.error);
      const pending = preview.data.pendingRequest;
      if (!pending || pending.id !== requestId || !pending.canAnswer)
        return jsonResult({
          status: "not_answerable",
          instruction:
            "This closure request cannot be answered here (it is not open, not from the partner, or answering is not available yet). Answer it in the case chat in the Creditor portal.",
          portalUrl: preview.data.portalUrl,
          pendingRequest: pending,
        });
      const offered = pending.offeredFeeAmount ?? undefined;
      if (answer === "approve" && amount !== undefined && amount !== offered)
        return validationAnswerError(
          `The partner offered ${offered} ${preview.data.currencyCode}. Approve only that exact amount.`,
        );
      const body = {
        response: answer,
        amount: answer === "approve" ? offered : undefined,
        reportedAmount,
        reportedDate,
        userEmail,
        understandFees: answer !== "keepOpen",
      };
      // Rule: the review key is signed over the credential, the case, the request, the exact answer and the preview version.
      // Why: only what the person confirmed may be sent; a changed answer, request or connection needs a new review.
      // Breaks if: any of those parts is left out of the signature or the version is not re-read on confirm.
      const parts = (v: string) => [v, "answer", caseId, requestId, body];
      if (!confirmed) {
        const nonce = randomUUID();
        return jsonResult({
          status: "confirmation_required",
          instruction:
            answer === "approve"
              ? `Ask the person to confirm they approve a Withdrawal Fee of ${offered} ${preview.data.currencyCode} excl. VAT and that the case closes.`
              : answer === "paidDirectly"
                ? "Ask the person to confirm: I confirm I received this payment. The success fee on it is still owed."
                : "Ask the person to confirm the case stays open and collection resumes.",
          caseId,
          requestId,
          ...body,
          currencyCode: preview.data.currencyCode,
          reviewKey: `${nonce}.${preview.data.previewVersion}.${signClosure([nonce, ...parts(preview.data.previewVersion)])}`,
        });
      }
      if (readClosureKey(reviewKey, parts) !== preview.data.previewVersion)
        return validationAnswerError(
          "Review this exact answer on the current connection and get the person's confirmation first.",
        );
      const { data, error, response } = await api.POST(
        "/cases/{id}/closure-requests/{requestId}/response",
        {
          params: { path: { id: caseId, requestId } },
          body,
        },
      );
      return data ? jsonResult(data) : apiErrorResult(response.status, error);
    },
  );

  server.registerTool(
    "send_case_message",
    {
      title: "Send Case Message",
      description:
        "Sends a message to the collection partner handling the case and notifies the partner by email. API-key connections require the sending team member’s ID or email." +
        signedInSender,
      inputSchema: {
        caseId: z.string().uuid().describe("Debitura case ID (GUID)"),
        message: z.string().min(1).describe("The message to send"),
        senderUserId: z.string().uuid().optional().describe("Team member ID sending the message"),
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

  // DEB-9707: task actions. The Customer API keeps the allowlist; these tools only name the call.
  const signedInPerson = options.oauth
    ? " When connected by signing in to Debitura, it is done as the signed-in person and naming anyone else is refused."
    : "";
  const taskPerson = {
    userEmail: z
      .string()
      .optional()
      .describe(
        "Email of the team member doing this (from list_team_members). Required with an API key; when signed in, leave it out.",
      ),
  };

  server.registerTool(
    "complete_task",
    {
      title: "Complete Task",
      description:
        'Marks an open case task as done, as "Mark as done" in the Creditor app. Only three task types can be completed: ' +
        "ReplyToChat (no reply is needed; nothing is sent to the partner), ClientInputRequired (the partner's request is done; " +
        "as in the app, the partner is not told) and MoreInfoNeeded (the information was sent: first send it with " +
        "send_case_message or upload_case_file, then complete; the partner is told the client answered). " +
        "Any other task returns TaskNotCompletable: share its solutionUrl instead. Tell the user what you are about to mark " +
        "as done before calling. Completing an already solved task changes nothing." +
        signedInPerson,
      inputSchema: {
        taskId: z.string().uuid().describe("Task ID (GUID) from list_tasks or get_case_tasks"),
        ...taskPerson,
      },
      annotations: {
        title: "Complete Task",
        ...WRITE_ANNOTATIONS,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ taskId, userEmail }) => {
      const { data, error, response } = await api.POST("/tasks/{taskId}/complete", {
        params: { path: { taskId } },
        body: { userEmail },
      });
      if (!data) return apiErrorResult(response.status, error);
      return jsonResult(data);
    },
  );

  server.registerTool(
    "skip_partner_review",
    {
      title: "Skip Partner Review",
      description:
        "Declines an open ReviewPartner task: no rating of the collection partner is given for that closed case. " +
        "Ask the user before skipping; if they want to rate the partner instead, use rate_partner." +
        signedInPerson,
      inputSchema: {
        taskId: z.string().uuid().describe("ReviewPartner task ID (GUID)"),
        ...taskPerson,
      },
      annotations: {
        title: "Skip Partner Review",
        ...WRITE_ANNOTATIONS,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ taskId, userEmail }) => {
      const { data, error, response } = await api.POST("/tasks/{taskId}/skip", {
        params: { path: { taskId } },
        body: { userEmail },
      });
      if (!data) return apiErrorResult(response.status, error);
      return jsonResult(data);
    },
  );

  server.registerTool(
    "rate_partner",
    {
      title: "Rate Partner",
      description:
        "Answers an open ReviewPartner task with the user's own rating of the collection partner on a closed case. " +
        "Every answer must come from the user: ask each question and never guess, suggest or fill in a score. " +
        "Questions: how satisfied they are with the result (or, if nothing was collected, how the case was handled), 1-5; " +
        "the partner's communication and professionalism, 1-5; how likely they are to recommend the partner, 0-10 " +
        "(only Debitura sees this); and, only for a case closed without a successful collection, whether the partner " +
        "explained why (Yes, Somewhat or No). A comment is optional. " +
        "Only works when connected by signing in to Debitura: with an API key it returns PersonRequired, and the user can " +
        "rate in the Creditor app or you can skip_partner_review.",
      inputSchema: {
        taskId: z.string().uuid().describe("ReviewPartner task ID (GUID)"),
        score: z.number().int().min(1).max(5).describe("Satisfaction with the case, 1-5"),
        communicationScore: z
          .number()
          .int()
          .min(1)
          .max(5)
          .describe("Communication and professionalism, 1-5"),
        recommendationScore: z
          .number()
          .int()
          .min(0)
          .max(10)
          .describe("Likelihood to recommend the partner, 0-10"),
        explanationClarity: z
          .enum(["Yes", "Somewhat", "No"])
          .optional()
          .describe(
            "Only for a case closed without a successful collection: did the partner explain why?",
          ),
        comment: z
          .string()
          .max(5000)
          .optional()
          .describe("Optional feedback in the user's own words"),
      },
      annotations: {
        title: "Rate Partner",
        ...WRITE_ANNOTATIONS,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({
      taskId,
      score,
      communicationScore,
      recommendationScore,
      explanationClarity,
      comment,
    }) => {
      const { data, error, response } = await api.POST("/tasks/{taskId}/rate", {
        params: { path: { taskId } },
        body: { score, communicationScore, recommendationScore, explanationClarity, comment },
      });
      if (!data) return apiErrorResult(response.status, error);
      return jsonResult(data);
    },
  );

  // DEB-9710: quote decisions. The Customer API decides who may do what; this tool shows the terms and gets the yes.
  server.registerTool(
    "decide_quote",
    {
      title: "Decide Quote",
      description:
        "Accepts or declines a partner's quote on a case. Accepting gives the partner the case on these terms (marketplace) or " +
        "moves the case to the quoted legal phase; declining a Required legal quote pauses the case. Two steps: call first " +
        "without confirmed. You get the terms, the consequence and, when signed in, the exact sentence the person confirms. " +
        "Show all of it to the user and get their explicit yes in this conversation. Then call again with the same input, " +
        "termsFingerprint, reviewKey and confirmed: true. Never decide on the user's behalf without that yes. Only a signed-in " +
        "company admin can accept; with an API key, accepting returns a link that opens the decision in the Creditor app.",
      inputSchema: {
        caseId: z.string().uuid().describe("Debitura case ID"),
        quoteRequestId: z.string().uuid().describe("Quote request ID from list_case_quotes"),
        quoteId: z.string().uuid().describe("Quote ID from list_case_quotes"),
        decision: z.enum(["accept", "decline"]),
        declineReason: z
          .enum([
            "Price",
            "Trust",
            "Location",
            "Expertise",
            "Terms",
            "Timing",
            "ConsideringClosing",
            "MoreInformation",
            "Other",
          ])
          .optional()
          .describe(
            "Decline only, the user's reason. Marketplace quotes: Price, Trust, Location, Expertise, Terms, Other. " +
              "Legal quotes: Price, Timing, ConsideringClosing, MoreInformation, Other.",
          ),
        declineComment: z
          .string()
          .max(2000)
          .optional()
          .describe("Decline only: an optional comment to the partner, in the user's words"),
        userEmail: z
          .string()
          .email()
          .optional()
          .describe(
            "API key only (decline): the team member deciding. When signed in, leave it out.",
          ),
        termsFingerprint: z
          .string()
          .optional()
          .describe("From the review step. Required with confirmed: true."),
        reviewKey: z
          .string()
          .optional()
          .describe("From the review step. Required with confirmed: true."),
        confirmed: z
          .boolean()
          .optional()
          .describe(
            "True only after the user explicitly said yes to these exact terms in this conversation.",
          ),
      },
      annotations: {
        title: "Decide Quote",
        ...WRITE_ANNOTATIONS,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    async (input) => {
      const { caseId, quoteRequestId, quoteId, decision } = input;
      const detail = await api.GET("/cases/{id}/quote-requests/{quoteRequestId}/quotes/{quoteId}", {
        params: { path: { id: caseId, quoteRequestId, quoteId } },
      });
      if (!detail.data) return apiErrorResult(detail.response.status, detail.error);
      const quote = detail.data;
      const how = quote.decision;
      if (!how?.canDecide) {
        return quoteDecisionMessage(
          "This quote cannot be decided here. Share the link so the user can open it.",
          {
            link: decision === "accept" ? how?.approvalUrl : how?.declineUrl,
          },
        );
      }
      // Rule: accepting, and declining a quote that pauses the case, needs the signed-in person; an API key gets the link.
      // Why: an API key cannot prove a person agreed (DEB-9705 rule 6). The Customer API refuses it too; this saves a call.
      // Breaks if: the tool sends an accept with an API key, or drops the link the user needs.
      if (!auth.delegated && (decision === "accept" || how.declinePausesCase)) {
        return quoteDecisionMessage(
          "Only a signed-in company admin can do this through an assistant. Share the link so the user can decide in the Creditor app.",
          { link: decision === "accept" ? how.approvalUrl : how.declineUrl },
        );
      }
      if (decision === "decline" && !input.declineReason) {
        return validationAnswerError(
          "Ask the user for their reason for declining, then review again.",
        );
      }
      if (!auth.delegated && !input.userEmail) {
        return validationAnswerError(
          "Name the team member declining with userEmail (from list_team_members).",
        );
      }
      const wording = decision === "accept" ? how.acceptWording : how.declineWording;
      const body = {
        termsFingerprint: quote.termsFingerprint ?? "",
        declineReason: decision === "decline" ? input.declineReason : undefined,
        declineComment: decision === "decline" ? input.declineComment : undefined,
        userEmail: input.userEmail,
        confirmation: auth.delegated
          ? { confirmed: true, version: how.confirmationVersion, wording }
          : undefined,
      };
      // Rule: a decision is sent only with a review this MCP issued for the same credential, quote, decision, terms and wording.
      // Why: the person said yes to what they were shown; changed terms or input need a new review (DEB-9710).
      // Breaks if: the review makes a POST, the fingerprint is taken from the caller unchecked, or the key omits the terms.
      const credential = auth.delegated
        ? auth.headers.Authorization?.split(".")[1]
        : auth.headers.XApiKey;
      const sign = (nonce: string) =>
        createHmac("sha256", validationReviewKey)
          .update(
            JSON.stringify([
              "quote",
              auth.delegated,
              credential,
              nonce,
              caseId,
              quoteRequestId,
              quoteId,
              decision,
              body,
            ]),
          )
          .digest();
      if (!input.confirmed) {
        const nonce = randomUUID();
        return jsonResult({
          status: "confirmation_required",
          message:
            "Show the user these terms and the consequence" +
            (auth.delegated ? ", and the sentence they confirm," : "") +
            " and ask for an explicit yes before sending.",
          decision,
          partner: quote.partnerName,
          quoteStatus: quote.status,
          agreementType: quote.agreementType,
          currency: quote.currency,
          pricing: quote.pricing,
          phase: quote.phase,
          offerNature: quote.offerNature,
          proposedSolution: quote.proposedSolution,
          feeComments: quote.feeComments,
          consequence:
            decision === "accept"
              ? how.kind === "legal"
                ? `The case moves to the ${quote.phase} phase with ${quote.partnerName}, the partner already on it, on these terms.`
                : `${quote.partnerName} gets the case on these terms${quote.phase ? ` (${quote.phase} phase)` : ""}.`
              : declineConsequence(how),
          confirmationWording: auth.delegated ? wording : undefined,
          termsFingerprint: quote.termsFingerprint,
          reviewKey: `${nonce}.${sign(nonce).toString("hex")}`,
        });
      }
      const [nonce, signature, extra] = input.reviewKey?.split(".") ?? [];
      if (
        input.termsFingerprint !== quote.termsFingerprint ||
        extra !== undefined ||
        !nonce ||
        !z.string().uuid().safeParse(nonce).success ||
        !signature ||
        !/^[0-9a-f]{64}$/.test(signature) ||
        !timingSafeEqual(Buffer.from(signature, "hex"), sign(nonce))
      ) {
        return validationAnswerError(
          "The quote or the decision changed since the review. Review again and get the user's yes to the current terms.",
        );
      }
      const path =
        decision === "accept"
          ? "/cases/{id}/quote-requests/{quoteRequestId}/quotes/{quoteId}/accept"
          : "/cases/{id}/quote-requests/{quoteRequestId}/quotes/{quoteId}/decline";
      const { data, error, response } = await api.POST(path, {
        params: { path: { id: caseId, quoteRequestId, quoteId } },
        body,
      });
      if (data) return jsonResult(data);
      return apiErrorResult(response.status, error);
    },
  );
}

function quoteDecisionMessage(message: string, extra: Record<string, unknown> = {}) {
  return jsonResult({ status: "not_sent", message, ...extra });
}

function validationAnswerError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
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

/** The decision block fields that decide what a decline does to the case. */
type DeclineEffect = {
  kind?: string | null;
  declinePausesCase?: boolean;
  declineClosesCase?: boolean;
};

// Rule: the decline consequence a person confirms matches what Core does: a Required legal quote pauses the case; the last
//       open marketplace quote after the partners finished quoting closes the request and the case (the Customer API's
//       declineClosesCase); otherwise the case continues. A marketplace quote from an API without declineClosesCase gets
//       the conditional sentence, never "continues".
// Why: Claude told a person "the case continues as it is" and the decline then closed the case (DEB-9710 test-all,
//      2026-12-16). The MCP server deploys before the Customer API field reaches production, so the field can be missing.
// Breaks if: a missing declineClosesCase is read as false, or the closing sentence is dropped for marketplace quotes.
export function declineConsequence(how: DeclineEffect): string {
  if (how.declinePausesCase)
    return "Declining pauses the case until the partner closes or resumes it.";
  if (how.declineClosesCase)
    return "This is the last open quote. Declining it closes the quote request and the case.";
  if (how.kind === "marketplace" && how.declineClosesCase === undefined)
    return "If no other quote on this request is still open, declining it also closes the quote request and the case.";
  return "The quote is declined; the case continues as it is.";
}
