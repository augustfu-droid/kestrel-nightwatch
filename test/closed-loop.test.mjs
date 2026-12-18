import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readEffects, readJsonLines } from "../src/checkpoint.mjs";
import { runClosedLoopDemo } from "../src/closed-loop.mjs";
import { evaluateMergeGate } from "../src/merge-gate.mjs";
import { fetchSonarStatus } from "../src/sonarqube.mjs";
import { DRY_RUN_NOTE, runTirionHandoff, shouldHandoff } from "../src/tirion-handoff.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(ROOT, "src", "cli.mjs");
const PROJECT_KEY = "augustfu-droid_kestrel-nightwatch";

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nightwatch-closed-loop-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function jsonResponse(payload, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => payload
  };
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function errorSonar() {
  return {
    mode: "offline-mock",
    projectKey: PROJECT_KEY,
    qualityGate: "ERROR",
    openIssues: [{ key: "MOCK-S8564", rule: "text:S8564", severity: "MAJOR", component: "package.json", message: "Missing lock file." }],
    conditions: [{ metricKey: "new_security_rating", status: "ERROR", actualValue: "3" }],
    checkedAt: new Date().toISOString()
  };
}

function okSonar() {
  return {
    mode: "offline-mock",
    projectKey: PROJECT_KEY,
    qualityGate: "OK",
    openIssues: [],
    conditions: [],
    checkedAt: new Date().toISOString()
  };
}

test("fetchSonarStatus returns offline OK by default without calling fetch", async () => {
  const fetchImpl = async () => {
    throw new Error("offline mode must not call fetch");
  };
  const sonar = await fetchSonarStatus({ fetchImpl });
  assert.equal(sonar.mode, "offline-mock");
  assert.equal(sonar.projectKey, PROJECT_KEY);
  assert.equal(sonar.qualityGate, "OK");
  assert.deepEqual(sonar.openIssues, []);
  assert.deepEqual(sonar.conditions, []);
  assert.ok(typeof sonar.checkedAt === "string");
});

test("fetchSonarStatus honors projectKey option and mockState error", async () => {
  const sonar = await fetchSonarStatus({ projectKey: "custom_project", mockState: "error" });
  assert.equal(sonar.mode, "offline-mock");
  assert.equal(sonar.projectKey, "custom_project");
  assert.equal(sonar.qualityGate, "ERROR");
  assert.equal(sonar.openIssues.length, 1);
  assert.deepEqual(Object.keys(sonar.openIssues[0]).sort(), ["component", "key", "message", "rule", "severity"]);
  assert.equal(sonar.openIssues[0].key, "MOCK-S8564");
  assert.equal(sonar.conditions[0].metricKey, "new_security_rating");
});

test("fetchSonarStatus live mode queries both endpoints and trims issues", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/qualitygates/project_status")) {
      return jsonResponse({
        projectStatus: {
          status: "ERROR",
          conditions: [{ metricKey: "new_bugs", status: "ERROR", actualValue: "2" }]
        }
      });
    }
    return jsonResponse({
      issues: [
        {
          key: "AX123",
          rule: "javascript:S1234",
          severity: "MAJOR",
          component: "src/workflow.mjs",
          message: "Fix this issue",
          line: 42,
          debt: "5min"
        }
      ]
    });
  };
  const sonar = await fetchSonarStatus({ live: true, projectKey: "demo_key", fetchImpl });
  assert.equal(sonar.mode, "live");
  assert.equal(sonar.projectKey, "demo_key");
  assert.equal(sonar.qualityGate, "ERROR");
  assert.equal(sonar.openIssues.length, 1);
  assert.deepEqual(sonar.openIssues[0], {
    key: "AX123",
    rule: "javascript:S1234",
    severity: "MAJOR",
    component: "src/workflow.mjs",
    message: "Fix this issue"
  });
  assert.equal(sonar.conditions.length, 1);
  assert.equal(calls.length, 2);
  const gateUrl = calls.find((call) => call.url.includes("/qualitygates/project_status")).url;
  const issuesUrl = calls.find((call) => call.url.includes("/issues/search")).url;
  assert.ok(gateUrl.includes(`projectKey=${encodeURIComponent("demo_key")}`));
  assert.ok(issuesUrl.includes(`componentKeys=${encodeURIComponent("demo_key")}`));
  assert.ok(issuesUrl.includes("resolved=false"));
  assert.ok(issuesUrl.includes("ps=50"));
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("fetchSonarStatus live mode sends SONAR_TOKEN header without leaking it", async () => {
  const previousToken = process.env.SONAR_TOKEN;
  const token = "test-token-not-real";
  process.env.SONAR_TOKEN = token;
  try {
    const headers = [];
    const fetchImpl = async (url, init) => {
      headers.push(init.headers);
      if (url.includes("/qualitygates/project_status")) return jsonResponse({ projectStatus: { status: "OK", conditions: [] } });
      return jsonResponse({ issues: [] });
    };
    const sonar = await fetchSonarStatus({ live: true, projectKey: "demo_key", fetchImpl });
    assert.equal(sonar.qualityGate, "OK");
    assert.equal(headers[0].Authorization, `Bearer ${token}`);
    assert.equal(headers[1].Authorization, `Bearer ${token}`);
    assert.ok(!JSON.stringify(sonar).includes(token));
  } finally {
    if (previousToken === undefined) delete process.env.SONAR_TOKEN;
    else process.env.SONAR_TOKEN = previousToken;
  }
});

test("fetchSonarStatus live mode rejects non-200 responses", async () => {
  const fetchImpl = async () => jsonResponse({}, false, 500);
  await assert.rejects(() => fetchSonarStatus({ live: true, projectKey: "demo_key", fetchImpl }), /HTTP status 500/);
});

test("shouldHandoff triggers on regression, failing gate, or open issues", () => {
  assert.equal(shouldHandoff({ triage: { classification: "healthy" }, sonar: okSonar() }), false);
  assert.equal(shouldHandoff({ triage: { classification: "flaky" }, sonar: okSonar() }), false);
  assert.equal(shouldHandoff({ triage: { classification: "regression" }, sonar: okSonar() }), true);
  assert.equal(shouldHandoff({ triage: { classification: "healthy" }, sonar: errorSonar() }), true);
  assert.equal(shouldHandoff({ triage: { classification: "healthy" }, sonar: { ...okSonar(), openIssues: [{ key: "X" }] } }), true);
});

test("runTirionHandoff writes dry-run brief and receipt atomically", (t) => {
  const baseDir = makeTempDir(t);
  const runDir = path.join(baseDir, "handoff-run");
  const result = runTirionHandoff({
    runDir,
    triage: { classification: "regression", rootCause: "Persistent failure", recommendedAction: "Fix it", confidence: 0.9 },
    sonar: errorSonar()
  });
  assert.equal(result.executed, true);
  assert.equal(result.mode, "dry-run");
  assert.equal(result.exitCode, 0);
  assert.equal(result.note, DRY_RUN_NOTE);
  assert.ok(result.handoffId.startsWith("handoff-"));
  const briefPath = path.join(runDir, "handoff-brief.json");
  assert.equal(result.briefPath, briefPath);
  const brief = readJson(briefPath);
  assert.equal(brief.handoffId, result.handoffId);
  assert.equal(brief.sonar.qualityGate, "ERROR");
  assert.equal(brief.sonar.openIssueCount, 1);
  assert.equal(brief.triage.classification, "regression");
  assert.ok(brief.reasons.length >= 2);
  assert.ok(brief.prompt.includes("Kestrel NightWatch merge gate requires remediation."));
  assert.ok(!JSON.stringify(brief).includes(runDir));
  const log = readJsonLines(path.join(runDir, "handoff-log.jsonl"));
  assert.equal(log.length, 1);
  assert.equal(log[0].mode, "dry-run");
  assert.equal(log[0].executed, true);
  assert.equal(log[0].exitCode, 0);
  assert.equal(log[0].handoffId, result.handoffId);
});

test("runTirionHandoff live mode uses injectable spawnImpl", (t) => {
  const baseDir = makeTempDir(t);
  const runDir = path.join(baseDir, "live-handoff-run");
  const calls = [];
  const spawnImpl = (bin, args, options) => {
    calls.push({ bin, args, options });
    return { status: 0 };
  };
  const result = runTirionHandoff({
    runDir,
    triage: { classification: "regression" },
    sonar: errorSonar(),
    live: true,
    tirionBin: "tirion-test-bin",
    spawnImpl
  });
  assert.equal(result.executed, true);
  assert.equal(result.mode, "live");
  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "tirion-test-bin");
  assert.equal(calls[0].args[0], "--prompt");
  assert.ok(calls[0].args[1].includes(result.handoffId));
  assert.deepEqual(calls[0].args.slice(2), ["--mode", "build", "--format", "jsonl"]);
  assert.equal(calls[0].options.encoding, "utf8");
  assert.equal(calls[0].options.timeout, 120000);
  const log = readJsonLines(path.join(runDir, "handoff-log.jsonl"));
  assert.equal(log.length, 1);
  assert.equal(log[0].mode, "live");
  assert.equal(log[0].exitCode, 0);
});

test("runTirionHandoff live mode treats missing spawn status as failure exit code", (t) => {
  const baseDir = makeTempDir(t);
  const runDir = path.join(baseDir, "live-handoff-missing-status");
  const result = runTirionHandoff({
    runDir,
    triage: { classification: "regression" },
    sonar: errorSonar(),
    live: true,
    tirionBin: "tirion-test-bin",
    spawnImpl: () => ({ status: null })
  });
  assert.equal(result.mode, "live");
  assert.equal(result.exitCode, 1);
});

test("evaluateMergeGate allows merge only with passing tests and clean OK sonar", () => {
  const allowed = evaluateMergeGate({ testsPassed: true, sonar: okSonar() });
  assert.equal(allowed.decision, "ALLOW_MERGE");
  assert.equal(allowed.passed, true);
  assert.deepEqual(allowed.reasons, []);
  assert.ok(typeof allowed.evaluatedAt === "string");

  const failingTests = evaluateMergeGate({ testsPassed: false, sonar: okSonar() });
  assert.equal(failingTests.decision, "BLOCK_MERGE");
  assert.equal(failingTests.passed, false);
  assert.equal(failingTests.reasons.length, 1);
  assert.match(failingTests.reasons[0], /Test suite did not pass/);

  const errorGate = evaluateMergeGate({ testsPassed: true, sonar: errorSonar() });
  assert.equal(errorGate.decision, "BLOCK_MERGE");
  assert.equal(errorGate.passed, false);
  assert.ok(errorGate.reasons.some((reason) => reason.includes("quality gate is ERROR")));
  assert.ok(errorGate.reasons.some((reason) => reason.includes("1 open issue")));

  const openIssues = evaluateMergeGate({
    testsPassed: true,
    sonar: { ...okSonar(), openIssues: [{ key: "A" }, { key: "B" }] }
  });
  assert.equal(openIssues.decision, "BLOCK_MERGE");
  assert.ok(openIssues.reasons.some((reason) => reason.includes("2 open issue")));

  const missingSonar = evaluateMergeGate({ testsPassed: true });
  assert.equal(missingSonar.decision, "BLOCK_MERGE");
});

test("runClosedLoopDemo runs BLOCK_MERGE -> Tirion handoff -> ALLOW_MERGE with checkpoints", async (t) => {
  const baseDir = makeTempDir(t);
  const result = await runClosedLoopDemo({ baseDir });
  assert.equal(result.status, "succeeded");
  assert.equal(result.runId, path.basename(result.runDir));
  assert.equal(result.initialSonar.mode, "offline-mock");
  assert.equal(result.initialSonar.qualityGate, "ERROR");
  assert.equal(result.initialSonar.openIssues.length, 1);
  assert.equal(result.initialGate.decision, "BLOCK_MERGE");
  assert.equal(result.initialGate.passed, false);
  assert.equal(result.handoff.executed, true);
  assert.equal(result.handoff.mode, "dry-run");
  assert.equal(result.handoff.exitCode, 0);
  assert.ok(result.handoff.handoffId);
  assert.equal(result.finalSonar.qualityGate, "OK");
  assert.equal(result.finalSonar.openIssues.length, 0);
  assert.equal(result.finalGate.decision, "ALLOW_MERGE");
  assert.equal(result.finalGate.passed, true);

  const reportPath = path.join(result.runDir, "closed-loop-report.json");
  assert.ok(existsSync(reportPath));
  const report = readJson(reportPath);
  assert.equal(report.runId, result.runId);
  assert.equal(report.status, "succeeded");
  assert.equal(report.initialGate.decision, "BLOCK_MERGE");
  assert.equal(report.finalGate.decision, "ALLOW_MERGE");
  assert.equal(report.handoff.mode, "dry-run");

  assert.ok(existsSync(path.join(result.runDir, "handoff-brief.json")));
  assert.ok(existsSync(path.join(result.runDir, "handoff-log.jsonl")));
  assert.ok(existsSync(path.join(result.runDir, "checkpoint.json")));
  assert.ok(existsSync(path.join(result.runDir, "checkpoints.jsonl")));
  assert.ok(existsSync(path.join(result.runDir, "effects.jsonl")));
  const checkpoint = readJson(path.join(result.runDir, "checkpoint.json"));
  assert.ok(checkpoint.checkpoint.completedNodeIds.includes("final_merge_gate"));
  const effects = readEffects(result.runDir);
  const steps = effects.map((effect) => effect.step);
  for (const step of ["initial_sonar_check", "initial_merge_gate", "handoff_to_tirion", "recheck_sonar", "final_merge_gate"]) {
    assert.equal(steps.filter((name) => name === step).length, 1);
  }
});

test("runClosedLoopDemo live sonar skips handoff when quality is already clean", async (t) => {
  const baseDir = makeTempDir(t);
  const fetchImpl = async (url) => {
    if (url.includes("/qualitygates/project_status")) {
      return jsonResponse({ projectStatus: { status: "OK", conditions: [] } });
    }
    return jsonResponse({ issues: [] });
  };
  const result = await runClosedLoopDemo({ baseDir, sonarLive: true, fetchImpl });
  assert.equal(result.status, "succeeded");
  assert.equal(result.initialSonar.mode, "live");
  assert.equal(result.initialGate.decision, "ALLOW_MERGE");
  assert.equal(result.handoff.skipped, true);
  assert.equal(result.handoff.mode, "skipped");
  assert.equal(result.finalGate.decision, "ALLOW_MERGE");
  assert.ok(!existsSync(path.join(result.runDir, "handoff-log.jsonl")));
});

test("CLI closed-loop subcommand prints JSON summary", (t) => {
  const baseDir = makeTempDir(t);
  const runDir = path.join(baseDir, "cli-closed-loop");
  const result = spawnSync(
    process.execPath,
    [CLI_PATH, "closed-loop", "--run-dir", runDir],
    { cwd: ROOT, encoding: "utf8", timeout: 60000 }
  );
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.command, "closed-loop");
  assert.equal(parsed.status, "succeeded");
  assert.equal(parsed.initialGate.decision, "BLOCK_MERGE");
  assert.equal(parsed.handoff.mode, "dry-run");
  assert.equal(parsed.finalGate.decision, "ALLOW_MERGE");
  assert.ok(existsSync(path.join(runDir, "closed-loop-report.json")));
});
