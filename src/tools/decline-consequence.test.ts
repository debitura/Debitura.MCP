import { it } from "node:test";
import assert from "node:assert/strict";
import { declineConsequence } from "./write.js";

// BUG (DEB-9710 test-all, 2026-12-16): declining the last open marketplace quote closed the case while the review said
// "the case continues as it is". The consequence follows the Customer API's decision block, and an API without
// declineClosesCase never gets "continues" for a marketplace quote.
it("tells the person when a decline closes or pauses the case", () => {
  const continues = "The quote is declined; the case continues as it is.";
  assert.match(
    declineConsequence({ kind: "marketplace", declineClosesCase: true }),
    /closes the quote request and the case/,
  );
  assert.equal(declineConsequence({ kind: "marketplace", declineClosesCase: false }), continues);
  assert.match(
    declineConsequence({ kind: "marketplace" }),
    /^If no other quote .* closes the quote request and the case\.$/,
  );
  assert.match(declineConsequence({ kind: "legal", declinePausesCase: true }), /pauses the case/);
  assert.equal(declineConsequence({ kind: "legal", declinePausesCase: false }), continues);
});
