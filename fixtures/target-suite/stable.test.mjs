import test from "node:test";
import assert from "node:assert/strict";

test("stable suite passes deterministically", () => {
  const total = [1, 2, 3].reduce((sum, value) => sum + value, 0);
  assert.equal(total, 6, "stable: expected the deterministic sum of 1, 2, 3 to equal 6");
});
