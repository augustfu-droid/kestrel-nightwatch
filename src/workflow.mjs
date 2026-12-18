import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";
import {
  appendJsonLine,
  ensureDir,
  readCheckpoint,
  readJsonFile,
  recordEffect,
  saveCheckpoint,
  writeJsonAtomic
} from "./checkpoint.mjs";
import { assessSuiteSummary, createModelProvider, parseAssessment, parseSuiteSummary } from "./model.mjs";
import { findSimilarFailures, recordTriageEntry } from "./memory.mjs";
import { evaluateMergeGate } from "./merge-gate.mjs";
import { fetchSonarStatus } from "./sonarqube.mjs";
import { runTirionHandoff, shouldHandoff } from "./tirion-handoff.mjs";

export const DEFAULT_SUITE_DIR = path.resolve("fixtures", "target-suite");
const DEFAULT_BASE_DIR = path.resolve("runs");
const SUMMARY_MARKER = "NIGHTWATCH_SUITE_SUMMARY";
const TRIAGE_INSTRUCTIONS =
  "You are the Kestrel NightWatch triage agent. Read the suite run summary, then reply with ONLY a JSON object with keys classification (healthy, flaky, or regression), rootCause, recommendedAction, and confidence (0 to 1).";

export function normalizeOptions(options = {}) {
  const baseDir = path.resolve(options.baseDir ?? DEFAULT_BASE_DIR);
  const suiteDir = path.resolve(options.suiteDir ?? DEFAULT_SUITE_DIR);
  const runId = options.runId ?? `run-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const runDir = options.runDir ? path.resolve(options.runDir) : path.join(baseDir, runId);
  return {
    baseDir,
    suiteDir,
    runId,
    runDir,
    injectBug: Boolean(options.injectBug),
    hangAt: options.hangAt ?? null,
    sonarLive: options.sonarLive === true,
    sonarMockState: options.sonarMockState,
    sonarProjectKey: options.sonarProjectKey,
    fetchImpl: options.fetchImpl,
    tirionLive: options.tirionLive === true,
    tirionBin: options.tirionBin,
    spawnImpl: options.spawnImpl
  };
}

function tail(text, length) {
  const value = String(text ?? "");
  return value.length <= length ? value : value.slice(-length);
}

function discoverSuites(opts) {
  ensureDir(opts.runDir);
  if (!existsSync(opts.suiteDir)) {
    throw new Error(`Suite directory not found: ${opts.suiteDir}`);
  }
  const suiteFiles = readdirSync(opts.suiteDir)
    .filter((entry) => entry.endsWith(".test.mjs"))
    .sort();
  const suites = suiteFiles.map((name) => ({
    name,
    file: path.join(opts.suiteDir, name),
    priorFailures: findSimilarFailures(opts.baseDir, name).length
  }));
  const record = { discoveredAt: new Date().toISOString(), suiteDir: opts.suiteDir, suites };
  writeJsonAtomic(path.join(opts.runDir, "discovered.json"), record);
  recordEffect(opts.runDir, { step: "discover_suites", suiteCount: suites.length, suites: suiteFiles });
  return {
    content: `Discovered ${suites.length} suite(s): ${suiteFiles.join(", ")}`,
    suiteDir: opts.suiteDir,
    suites,
    discoveredAt: record.discoveredAt
  };
}

function suiteChildEnv(opts) {
  const env = {
    ...process.env,
    NIGHTWATCH_FLAKY_MARKER: path.join(opts.runDir, "flaky.marker"),
    NIGHTWATCH_INJECT_BUG: opts.injectBug ? "1" : "0"
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_CHANNEL_FD;
  return env;
}

function runSuiteCommand(file, opts) {
  const startedAt = Date.now();
  const outcome = spawnSync(process.execPath, ["--test", file], {
    cwd: opts.suiteDir,
    encoding: "utf8",
    timeout: 60000,
    env: suiteChildEnv(opts)
  });
  const output = `${outcome.stdout ?? ""}\n${outcome.stderr ?? ""}`.trim();
  return { ok: outcome.status === 0, exitCode: outcome.status, durationMs: Date.now() - startedAt, output };
}

function runSingleSuite(suite, opts) {
  const attempts = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const run = runSuiteCommand(suite.file, opts);
    attempts.push({
      attempt,
      ok: run.ok,
      exitCode: run.exitCode,
      durationMs: run.durationMs,
      failure: run.ok ? undefined : tail(run.output, 800)
    });
    if (run.ok) break;
  }
  const finalAttempt = attempts[attempts.length - 1];
  let status = "failed";
  if (finalAttempt.ok) status = attempts.length === 1 ? "passed" : "flaky";
  const firstFailure = attempts.find((item) => !item.ok)?.failure;
  return {
    name: suite.name,
    file: suite.file,
    status,
    flaky: status === "flaky",
    passed: finalAttempt.ok,
    attempts: attempts.length,
    durationMs: attempts.reduce((sum, item) => sum + item.durationMs, 0),
    firstFailure,
    lastFailure: finalAttempt.ok ? undefined : finalAttempt.failure,
    priorFailures: suite.priorFailures ?? 0
  };
}

function compactSuite(suite) {
  return {
    name: suite.name,
    status: suite.status,
    flaky: suite.flaky,
    attempts: suite.attempts,
    priorFailures: suite.priorFailures,
    firstFailure: suite.firstFailure
  };
}

function runSuiteBatch(opts) {
  const discovered = readJsonFile(path.join(opts.runDir, "discovered.json"));
  const discoveredSuites = Array.isArray(discovered?.suites) ? discovered.suites : [];
  const suites = discoveredSuites.map((suite) => runSingleSuite(suite, opts));
  const passed = suites.filter((item) => item.status === "passed").length;
  const flaky = suites.filter((item) => item.status === "flaky").length;
  const failed = suites.filter((item) => item.status === "failed").length;
  const summary = { total: suites.length, passed, flaky, failed, suites };
  const recordedAt = new Date().toISOString();
  writeJsonAtomic(path.join(opts.runDir, "metrics.json"), { recordedAt, summary });
  recordEffect(opts.runDir, { step: "run_suite_batch", total: summary.total, passed, flaky, failed });
  const content = `${SUMMARY_MARKER} ${JSON.stringify({
    total: summary.total,
    passed,
    flaky,
    failed,
    suites: suites.map(compactSuite)
  })}`;
  return { content, summary, recordedAt };
}

function hangForever() {
  return new Promise(() => {
    setInterval(() => {}, 1000);
  });
}

function markdownCell(value) {
  return String(value ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").slice(0, 240);
}

function renderQualityGateSection(quality) {
  const sonar = quality?.sonar ?? {};
  const handoff = quality?.handoff ?? { status: "skipped" };
  const gate = quality?.gate ?? { decision: "BLOCK_MERGE", reasons: ["Merge gate was not evaluated."] };
  const lines = [
    "",
    "## Quality Gate & Merge Decision",
    "",
    `- SonarQube quality gate: **${sonar.qualityGate ?? "UNKNOWN"}**`,
    `- Open issues: ${sonar.openIssues?.length ?? 0}`,
    `- Tirion handoff: ${handoff.status ?? "skipped"}`,
    `- Merge decision: **${gate.decision}**`
  ];
  if (Array.isArray(gate.reasons) && gate.reasons.length > 0) {
    lines.push(`- Gate reasons: ${gate.reasons.join(" ")}`);
  }
  lines.push("");
  return lines;
}

function renderReport(context) {
  const { timestamp, runId, assessment, summary, memoryEntries } = context;
  const lines = [
    `# Kestrel NightWatch Morning Report`,
    "",
    `- Generated: ${timestamp}`,
    `- Run: ${runId}`,
    `- Classification: **${assessment.classification}** (confidence ${assessment.confidence})`,
    `- Root cause: ${assessment.rootCause}`,
    `- Recommended action: ${assessment.recommendedAction}`,
    "",
    `## Suite results`,
    "",
    `Total: ${summary.total} | Passed: ${summary.passed} | Flaky: ${summary.flaky} | Failed: ${summary.failed}`,
    "",
    `| Suite | Status | Attempts | Prior failures |`,
    `| --- | --- | --- | --- |`
  ];
  for (const suite of summary.suites) {
    lines.push(`| ${markdownCell(suite.name)} | ${suite.status} | ${suite.attempts} | ${suite.priorFailures ?? 0} |`);
  }
  const failedSuites = summary.suites.filter((suite) => suite.lastFailure);
  if (failedSuites.length > 0) {
    lines.push("", "## Failure details", "");
    for (const suite of failedSuites) {
      lines.push(`### ${suite.name}`, "", "```", markdownCell(suite.lastFailure), "```", "");
    }
  }
  lines.push(...renderQualityGateSection(context.quality));
  lines.push(
    "## Memory updates",
    "",
    memoryEntries.length > 0
      ? memoryEntries.map((entry) => `- ${entry.suiteName}: ${entry.classification} (${entry.rootCause})`).join("\n")
      : "- No failures or flaky recoveries recorded this cycle.",
    ""
  );
  return lines.join("\n");
}

function readQualityContext(runDir, summary) {
  const sonar = readJsonFile(path.join(runDir, "sonar-status.json")) ?? {
    mode: "unknown",
    qualityGate: "UNKNOWN",
    openIssues: [],
    conditions: []
  };
  const handoff = readJsonFile(path.join(runDir, "handoff-summary.json")) ?? { status: "skipped", skipped: true };
  const gate = evaluateMergeGate({ testsPassed: summary.failed === 0, sonar, handoff });
  return { sonar, handoff, gate };
}

function writeMergeGateRecord(runDir, summary, quality) {
  writeJsonAtomic(path.join(runDir, "merge-gate.json"), {
    decision: quality.gate.decision,
    passed: quality.gate.passed,
    reasons: quality.gate.reasons,
    evaluatedAt: quality.gate.evaluatedAt,
    testsPassed: summary.failed === 0,
    qualityGate: quality.sonar.qualityGate,
    openIssues: quality.sonar.openIssues?.length ?? 0,
    tirionHandoff: quality.handoff.status ?? "skipped"
  });
}

async function writeReport(opts) {
  if (opts.hangAt === "write_report") {
    recordEffect(opts.runDir, { step: "write_report", phase: "started" });
    await hangForever();
  }
  const metrics = readJsonFile(path.join(opts.runDir, "metrics.json"));
  const triageRecord = readJsonFile(path.join(opts.runDir, "triage.json"));
  const summary = metrics?.summary ?? { total: 0, passed: 0, flaky: 0, failed: 0, suites: [] };
  const rawTriage = triageRecord?.raw ?? "";
  const assessment = parseAssessment(rawTriage) ?? assessSuiteSummary(parseSuiteSummary(rawTriage), rawTriage);
  const timestamp = new Date().toISOString();
  const memoryEntries = [];
  for (const suite of summary.suites) {
    if (suite.status === "passed") continue;
    memoryEntries.push(recordTriageEntry(opts.baseDir, {
      suiteName: suite.name,
      classification: suite.status === "flaky" ? "flaky" : assessment.classification,
      rootCause: assessment.rootCause,
      recommendedAction: assessment.recommendedAction,
      confidence: assessment.confidence,
      runId: opts.runId,
      timestamp
    }));
  }
  const quality = readQualityContext(opts.runDir, summary);
  writeMergeGateRecord(opts.runDir, summary, quality);
  const cycleRecord = {
    timestamp,
    runId: opts.runId,
    runDir: opts.runDir,
    triage: assessment,
    qualityGate: quality.sonar.qualityGate,
    openIssues: quality.sonar.openIssues?.length ?? 0,
    tirionHandoff: quality.handoff.status ?? "skipped",
    mergeDecision: quality.gate.decision,
    totals: { total: summary.total, passed: summary.passed, flaky: summary.flaky, failed: summary.failed },
    suites: summary.suites.map((suite) => ({
      name: suite.name,
      status: suite.status,
      attempts: suite.attempts,
      flaky: suite.flaky
    })),
    memoryEntries: memoryEntries.length
  };
  appendJsonLine(path.join(opts.baseDir, "nightwatch.jsonl"), cycleRecord);
  const reportPath = path.join(opts.runDir, "morning-report.md");
  writeFileSync(reportPath, renderReport({ timestamp, runId: opts.runId, assessment, summary, memoryEntries, quality }), "utf8");
  recordEffect(opts.runDir, { step: "write_report", phase: "completed", classification: assessment.classification });
  return {
    content: `Morning report written to ${reportPath} (classification: ${assessment.classification})`,
    reportPath,
    classification: assessment.classification,
    rootCause: assessment.rootCause,
    recommendedAction: assessment.recommendedAction,
    confidence: assessment.confidence,
    totals: cycleRecord.totals
  };
}

async function checkSonarqube(opts) {
  const sonar = await fetchSonarStatus({
    live: opts.sonarLive === true,
    mockState: opts.sonarMockState,
    projectKey: opts.sonarProjectKey,
    fetchImpl: opts.fetchImpl
  });
  const openIssues = sonar.openIssues?.length ?? 0;
  writeJsonAtomic(path.join(opts.runDir, "sonar-status.json"), sonar);
  recordEffect(opts.runDir, { step: "check_sonarqube", mode: sonar.mode, qualityGate: sonar.qualityGate, openIssues });
  return {
    content: `SonarQube quality gate: ${sonar.qualityGate} (${openIssues} open issues)`,
    sonar
  };
}

function loadAssessment(runDir) {
  const record = readJsonFile(path.join(runDir, "triage.json"));
  return record?.assessment ?? { classification: "unknown", rootCause: "", recommendedAction: "", confidence: 0.5 };
}

function recordSkippedHandoff(opts) {
  const record = { status: "skipped", skipped: true, executed: false, recordedAt: new Date().toISOString() };
  writeJsonAtomic(path.join(opts.runDir, "handoff-summary.json"), record);
  recordEffect(opts.runDir, { step: "tirion_handoff", status: "skipped" });
  return { content: "Tirion handoff skipped: quality gate passed with zero open issues.", ...record };
}

function performHandoff(opts) {
  const sonar = readJsonFile(path.join(opts.runDir, "sonar-status.json")) ?? { qualityGate: "UNKNOWN", openIssues: [] };
  const triage = loadAssessment(opts.runDir);
  if (!shouldHandoff({ triage, sonar })) {
    return recordSkippedHandoff(opts);
  }
  const handoff = runTirionHandoff({
    runDir: opts.runDir,
    triage,
    sonar,
    live: opts.tirionLive === true,
    tirionBin: opts.tirionBin,
    spawnImpl: opts.spawnImpl
  });
  const record = {
    status: handoff.mode,
    skipped: false,
    executed: handoff.executed,
    exitCode: handoff.exitCode,
    handoffId: handoff.handoffId,
    note: handoff.note ?? null,
    recordedAt: new Date().toISOString()
  };
  writeJsonAtomic(path.join(opts.runDir, "handoff-summary.json"), record);
  recordEffect(opts.runDir, { step: "tirion_handoff", status: handoff.mode, handoffId: handoff.handoffId, exitCode: handoff.exitCode });
  return { content: `Tirion handoff ${handoff.mode} (exitCode ${handoff.exitCode})`, ...record };
}

function buildTriageAgent(modelId) {
  return {
    id: "triage_agent",
    name: "NightWatch Triage Agent",
    instructions: TRIAGE_INSTRUCTIONS,
    model: modelId,
    tools: []
  };
}

function extractOutputText(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("");
  }
  if (output && typeof output === "object") {
    if (typeof output.content === "string") return output.content;
    if (Array.isArray(output.content)) return extractOutputText(output.content);
    return JSON.stringify(output);
  }
  return "";
}

function handleWorkflowEvent(event, opts) {
  if (event.kind === "workflow.checkpointed" && event.checkpoint) {
    saveCheckpoint(opts.runDir, event);
    return;
  }
  if (event.kind === "workflow.step.finished" && event.nodeId === "triage_failures") {
    const raw = extractOutputText(event.step?.output);
    writeJsonAtomic(path.join(opts.runDir, "triage.json"), {
      capturedAt: new Date().toISOString(),
      raw,
      assessment: parseAssessment(raw) ?? null
    });
  }
}

export function buildNightWatchWorkflow(options = {}) {
  const opts = normalizeOptions(options);
  const modelId = options.modelId ?? "nightwatch-triage";
  const discoverTool = tool({
    name: "discover_suites",
    description: "Discover .test.mjs suites under suiteDir and check triage memory for prior failures.",
    execute: () => discoverSuites(opts)
  });
  const runSuiteTool = tool({
    name: "run_suite_batch",
    description: "Run each discovered Node test suite with one retry and classify pass, fail, or flaky recovery.",
    execute: () => runSuiteBatch(opts)
  });
  const checkSonarTool = tool({
    name: "check_sonarqube",
    description: "Query SonarQube Cloud (or the deterministic offline mock) for quality gate status and open issues.",
    execute: () => checkSonarqube(opts)
  });
  const handoffTool = tool({
    name: "tirion_handoff",
    description: "Record a zero-PII handoff brief for Sonar Tirion when triage or SonarQube requires remediation.",
    execute: () => performHandoff(opts)
  });
  const writeReportTool = tool({
    name: "write_report",
    description: "Persist triage memory, append a cycle record, and write the morning report.",
    execute: () => writeReport(opts)
  });
  const triageAgent = buildTriageAgent(modelId);
  const defined = defineWorkflow({
    id: "kestrel-nightwatch",
    name: "Kestrel NightWatch Overnight Cycle",
    description: "Discover regression suites, run them with flaky retry, triage failures, and write a morning report.",
    steps: [
      inputStep(),
      toolStep("discover_suites", discoverTool, { arguments: {} }),
      toolStep("run_suite_batch", runSuiteTool, { arguments: {}, retry: { maxAttempts: 2, backoffMs: 50 } }),
      agentStep("triage_failures", triageAgent, { inputFrom: "nodes.run_suite_batch.content" }),
      toolStep("check_sonarqube", checkSonarTool, { arguments: {} }),
      toolStep("tirion_handoff", handoffTool, { arguments: {} }),
      toolStep("write_report", writeReportTool, { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.write_report.content" })
    ]
  });
  return {
    defined,
    workflow: defined.workflow,
    tools: [discoverTool, runSuiteTool, checkSonarTool, handoffTool, writeReportTool],
    agent: triageAgent,
    options: opts
  };
}

export const nightWatchWorkflow = buildNightWatchWorkflow().workflow;

export function createNightWatchRunner(options = {}) {
  const model = options.model ?? createModelProvider();
  const built = buildNightWatchWorkflow({ ...options, modelId: model.id });
  const providers = new ProviderRegistry();
  providers.register(model);
  const tools = new ToolRegistry();
  for (const definition of built.tools) tools.register(definition);
  const runtime = new OmegaRuntime({ providers, tools });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [built.agent],
    journal: false,
    onEvent: (event) => handleWorkflowEvent(event, built.options)
  });
  return {
    runner,
    workflow: built.workflow,
    defined: built,
    model,
    options: built.options,
    runId: built.options.runId,
    runDir: built.options.runDir,
    baseDir: built.options.baseDir,
    suiteDir: built.options.suiteDir
  };
}

function buildCycleSummary(context, result, resumedFromCheckpoint) {
  const metrics = readJsonFile(path.join(context.runDir, "metrics.json"));
  const triageRecord = readJsonFile(path.join(context.runDir, "triage.json"));
  const reportPath = path.join(context.runDir, "morning-report.md");
  return {
    runId: context.runId,
    runDir: context.runDir,
    baseDir: context.baseDir,
    suiteDir: context.suiteDir,
    status: result.status,
    workflowRunId: result.id,
    output: result.output,
    metrics: metrics?.summary ?? null,
    triage: triageRecord?.assessment ?? null,
    reportPath,
    reportExists: existsSync(reportPath),
    resumedFromCheckpoint: Boolean(resumedFromCheckpoint)
  };
}

function workflowInput(context) {
  return {
    baseDir: context.baseDir,
    suiteDir: context.suiteDir,
    runId: context.runId,
    runDir: context.runDir,
    injectBug: context.options.injectBug,
    hangAt: context.options.hangAt
  };
}

export async function runNightWatchCycle(options = {}) {
  const context = createNightWatchRunner(options);
  ensureDir(context.runDir);
  const result = await context.runner.run(context.workflow, { input: workflowInput(context) });
  if (result.status !== "succeeded") {
    throw new Error(`NightWatch cycle ended with status ${result.status}`);
  }
  return buildCycleSummary(context, result, false);
}

export async function resumeNightWatchCycle(options = {}) {
  const normalized = normalizeOptions(options);
  const saved = readCheckpoint(normalized.runDir);
  if (!saved?.checkpoint) {
    throw new Error(`No saved checkpoint found in ${normalized.runDir}`);
  }
  const context = createNightWatchRunner({ ...options, ...normalized });
  ensureDir(context.runDir);
  const input = saved.checkpoint.state?.input ?? workflowInput(context);
  const result = await context.runner.resume(
    context.workflow,
    { input },
    { checkpoint: saved.checkpoint, runId: saved.workflowRunId }
  );
  if (result.status !== "succeeded") {
    throw new Error(`NightWatch resume ended with status ${result.status}`);
  }
  return buildCycleSummary(context, result, saved);
}
