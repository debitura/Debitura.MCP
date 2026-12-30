import { z } from "zod";

// Rule: an amount is accepted only when it is exactly a whole number of cents.
// Why: `value * 100` is off by a fraction for amounts such as 2049.99, so valid invoices were refused. From
//      2^46 (70 trillion) a JavaScript number no longer holds every cent, and the API would receive another amount.
// Breaks if: the check goes back to `Number.isInteger(value * 100)`, or the limit is dropped or raised.
function isExactCents(value: number): boolean {
  return Math.abs(value) < 2 ** 46 && Number(value.toFixed(2)) === value;
}

const EXACT_CENTS = "Amount must be in exact cents (at most 2 decimals)";

export const claimLinesSchema = z
  .array(
    z.object({
      dueDate: z.string().describe("Invoice due date (ISO 8601)"),
      amount: z
        .number()
        .positive()
        .refine(isExactCents, EXACT_CENTS)
        .describe(
          "Unpaid principal after payments and credit notes, without interest and fees added after the due date",
        ),
      reference: z
        .string()
        .optional()
        .describe("Optional invoice reference; must be unique within the claim"),
    }),
  )
  .min(1)
  .max(1000)
  .optional()
  .describe(
    "Unpaid invoices making up the claim. Use instead of amountToRecover and age buckets; Debitura derives the total and aging.",
  );

const chargeAmount = z.number().nonnegative().refine(isExactCents, EXACT_CENTS).optional();

// Rule: declaredCharges is the interest and fees the creditor reports on top of the principal. Left out means "not
//       reported"; it is never sent as zero or null, and an unknown category is refused here.
// Why: the collection partner reads it as the creditor's own statement. Without `.strict()` zod removes an unknown
//      category silently, so the user would confirm an amount the API never received.
// Breaks if: `.strict()` is removed, or a missing category is filled in with 0 or null.
export const declaredChargesSchema = z
  .object({
    total: z
      .number()
      .positive()
      .refine(isExactCents, EXACT_CENTS)
      .describe("All interest and fees already on the user's statement, as one amount"),
    interest: chargeAmount.describe("Part of total that the user says is interest"),
    reminderFees: chargeAmount.describe("Part of total that the user says is reminder fees"),
    collectionCosts: chargeAmount.describe("Part of total that the user says is collection costs"),
  })
  .strict()
  .optional()
  .describe(
    "Interest and fees the user reports on top of the principal, in the case currency. A balance of 1,080 including " +
      "80 in fees is principal 1,000 and total 80. Send it once for the whole case, also with claimLines. Name a " +
      "category only when the user gave its amount. If the user does not know how much of a balance is interest and " +
      "fees, ask; do not estimate. Omit when nothing is reported.",
  );

export type ClaimAmountAndAge = {
  amountToRecover?: number;
  amountToRecoverOver6Months?: number;
  amountToRecoverOver12Months?: number;
  amountToRecoverOver24Months?: number;
  claimLines?: Array<{ dueDate: string; amount: number; reference?: string }>;
  dueDate?: string;
  declaredCharges?: z.infer<typeof declaredChargesSchema>;
};

/**
 * Keep MCP's three amount-and-aging modes mutually exclusive before a request reaches the API.
 * Creation may keep a case-level due date with claim lines; preview may not because it treats
 * dueDate as a competing pricing input. How the declared charges relate to each other and to the principal
 * is the API's rule, and its message reaches the assistant.
 */
export function validateClaimAmountAndAge(
  input: ClaimAmountAndAge,
  operation: "create" | "preview",
): string | undefined {
  const hasClaimLines = input.claimLines !== undefined;
  const buckets = [
    input.amountToRecoverOver6Months,
    input.amountToRecoverOver12Months,
    input.amountToRecoverOver24Months,
  ];
  const hasBuckets = buckets.some((value) => value !== undefined);

  if (!hasClaimLines && input.amountToRecover === undefined) {
    return "Provide amountToRecover, or provide claimLines so Debitura can derive the total.";
  }
  if (hasClaimLines && (input.amountToRecover !== undefined || hasBuckets)) {
    return "claimLines cannot be combined with amountToRecover or age bucket fields. Choose one amount-and-aging mode.";
  }
  if (operation === "preview" && hasClaimLines && input.dueDate !== undefined) {
    return "preview_case cannot combine claimLines with dueDate. Each claim line already carries its own pricing date.";
  }
  if (operation === "preview" && hasBuckets && input.dueDate !== undefined) {
    return "preview_case cannot combine age bucket fields with dueDate. Choose one aging mode.";
  }

  // Rule: with declaredCharges, the principal must be in exact cents. Without them it is passed on as before.
  // Why: principal and charges are stored together as the creditor's statement, and the API cannot see cents that
  //      JavaScript already lost. Requests without charges must keep working unchanged.
  // Breaks if: the check is removed because the API also checks cents, or is applied to requests without charges.
  if (
    input.declaredCharges &&
    input.amountToRecover !== undefined &&
    !isExactCents(input.amountToRecover)
  ) {
    return "amountToRecover must be in exact cents (at most 2 decimals) when declaredCharges is sent.";
  }

  return undefined;
}
