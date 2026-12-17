import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEffects, readJsonLines } from "../src/checkpoint.mjs";
import { loadMemory } from "../src/memory.mjs";
import { runPullThePlugDemo } from "../src/pull-the-plug.mjs";
import { loadSchedule, runSchedulerTick } from "../src/scheduler.mjs";
import { runNightWatchCycle } from "../src/workflow.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUITE_DIR = path.join(ROOT, "fixtures", "target-suite");
const CLI_PATH = path.join(ROOT, "src", "cli.mjs");

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nightwatch-test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("end-to-end cycle discovers suites, retries the flaky suite, and writes reports", async (t) => {
  const baseDir = makeTempDir(t);
  const result = await runNightWatchCycle({ baseDir, suiteDir: SUITE_DIR });
  assert.equal(result.status, "succeeded");
  const metrics = JSON.parse(readFileSync(path.join(result.runDir, "metrics.json"), "utf8")).summary;
  assert.equal(metrics.total, 3);
  const byName = Object.fromEntries(metrics.suites.map((suite) => [suite.name, suite]));
  assert.equal(byName["stable.test.mjs"].status, "passed");
  assert.equal(byName["flaky.test.mjs"].status, "flaky");
  assert.equal(byName["flaky.test.mjs"].attempts, 2);
  assert.equal(byName["regression.test.mjs"].status, "passed");
  assert.equal(result.triage.classification, "flaky");
  assert.ok(existsSync(path.join(result.runDir, "morning-report.md")));
  const cycles = readJsonLines(path.join(baseDir, "nightwatch.jsonl"));
  assert.equal(cycles.length, 1);
  assert.equal(cycles[0].runId, result.runId);
});

test("regression triage classifies persistent failures and persists memory", async (t) => {
  const baseDir = makeTempDir(t);
  const result = await runNightWatchCycle({ baseDir, suiteDir: SUITE_DIR, injectBug: true });
  assert.equal(result.status, "succeeded");
  assert.equal(result.triage.classification, "regression");
  const metrics = JSON.parse(readFileSync(path.join(result.runDir, "metrics.json"), "utf8")).summary;
  const regression = metrics.suites.find((suite) => suite.name === "regression.test.mjs");
  assert.equal(regression.status, "failed");
  assert.equal(regression.attempts, 2);
  const memory = loadMemory(baseDir);
  assert.ok(memory.entries.some((entry) => entry.suiteName === "regression.test.mjs" && entry.classification === "regression"));
  assert.ok(existsSync(path.join(baseDir, "memory.json")));
});

test("pull the plug crash-and-resume keeps zero duplicate side effects", async (t) => {
  const baseDir = makeTempDir(t);
  const summary = await runPullThePlugDemo({ baseDir, suiteDir: SUITE_DIR });
  assert.equal(summary.discoverSuitesRuns, 1);
  assert.equal(summary.runSuiteBatchRuns, 1);
  assert.equal(summary.resumedStatus, "succeeded");
  assert.ok(summary.reportExists);
  const effects = readEffects(summary.runDir);
  assert.equal(effects.filter((effect) => effect.step === "discover_suites").length, 1);
  assert.equal(effects.filter((effect) => effect.step === "run_suite_batch").length, 1);
  assert.ok(existsSync(path.join(summary.runDir, "checkpoint.json")));
  assert.ok(existsSync(path.join(summary.runDir, "morning-report.md")));
});

test("idempotent scheduler skips duplicate epoch ticks and runs again after the interval", async (t) => {
  const baseDir = makeTempDir(t);
  const intervalSec = 60;
  const startMs = 1_000_000_000;
  const first = await runSchedulerTick({ baseDir, suiteDir: SUITE_DIR, intervalSec, now: startMs });
  assert.equal(first.due, true);
  assert.equal(first.schedule.totalCycles, 1);
  const second = await runSchedulerTick({ baseDir, suiteDir: SUITE_DIR, intervalSec, now: startMs + 1000 });
  assert.equal(second.due, false);
  assert.equal(second.schedule.totalCycles, 1);
  const third = await runSchedulerTick({ baseDir, suiteDir: SUITE_DIR, intervalSec, now: startMs + intervalSec * 1000 });
  assert.equal(third.due, true);
  assert.equal(third.schedule.totalCycles, 2);
  const persisted = loadSchedule(baseDir, { intervalSec });
  assert.equal(persisted.totalCycles, 2);
  assert.equal(persisted.lastRunId, third.cycle.runId);
  assert.ok(existsSync(path.join(baseDir, "nightwatch.schedule.json")));
});

test("CLI run-once and status smoke check", (t) => {
  const baseDir = makeTempDir(t);
  const runDir = path.join(baseDir, "cli-run");
  const cycle = spawnSync(
    process.execPath,
    [CLI_PATH, "run-once", "--run-dir", runDir, "--suite-dir", SUITE_DIR],
    { cwd: ROOT, encoding: "utf8", timeout: 60000 }
  );
  assert.equal(cycle.status, 0, cycle.stderr);
  const status = spawnSync(
    process.execPath,
    [CLI_PATH, "status", "--run-dir", runDir],
    { cwd: ROOT, encoding: "utf8", timeout: 60000 }
  );
  assert.equal(status.status, 0, status.stderr);
  const parsed = JSON.parse(status.stdout);
  assert.equal(parsed.latestRun.hasCheckpoint, true);
  assert.equal(parsed.latestRun.reportExists, true);
  assert.ok(Array.isArray(parsed.latestRun.checkpoint.completedNodeIds));
  assert.ok(parsed.latestRun.checkpoint.completedNodeIds.includes("write_report"));
});
