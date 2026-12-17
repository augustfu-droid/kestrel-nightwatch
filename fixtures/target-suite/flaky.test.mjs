import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const markerPath = process.env.NIGHTWATCH_FLAKY_MARKER || path.join(os.tmpdir(), "kestrel-nightwatch-flaky.marker");

test("flaky suite fails on the first attempt and recovers on retry", () => {
  if (existsSync(markerPath)) return;
  mkdirSync(path.dirname(markerPath), { recursive: true });
  writeFileSync(markerPath, "attempt-1", "utf8");
  assert.fail("flaky: transient first-attempt failure before marker exists");
});
