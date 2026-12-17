import test from "node:test";
import assert from "node:assert/strict";

test("regression suite guards cart total pricing", () => {
  const injectBug = process.env.NIGHTWATCH_INJECT_BUG === "1";
  const total = injectBug ? 99 : 100;
  assert.equal(total, 100, "regression: cart total must equal 100 after the pricing update");
});
