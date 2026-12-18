import crypto from "node:crypto";
import path from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";
import { ensureDir, recordEffect, saveCheckpoint, writeJsonAtomic } from "./checkpoint.mjs";
import { evaluateMergeGate } from "./merge-gate.mjs";
import { fetchSonarStatus } from "./sonarqube.mjs";
import { runTirionHandoff, shouldHandoff } from "./tirion-handoff.mjs";

const DEFAULT_BASE_DIR = path.resolve("runs");

function normalizeDemoOptions(options = {}) {
  const baseDir = path.resolve(options.baseDir ?? DEFAULT_BASE_DIR);
  const runDir = options.runDir ? path.resolve(options.runDir) : undefined;
  const runId = options.runId ?? (runDir ? path.basename(runDir) : `closed-loop-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
  return {
    baseDir,
    runId,
    runDir: runDir ?? path.join(baseDir, runId),
    sonarLive: options.sonarLive === true,
    projectKey: options.projectKey,
    fetchImpl: options.fetchImpl,
    tirionLive: options.tirionLive === true,
    tirionBin: options.tirionBin,
    spawnImpl: options.spawnImpl,
    testsPassed: options.testsPassed !== false
  };
}

function createState() {
  return { initialSonar: null, initialGate: null, handoff: null, finalSonar: null, finalGate: null };
}

function demoTriage(initialGate) {
  if (initialGate?.passed) {
    return {
      classification: "healthy",
      rootCause: "Quality gate passed with zero open issues",
      recommendedAction: "No action required",
      confidence: 0.99
    };
  }
  return {
    classification: "regression",
    rootCause: "Merge gate blocked before release",
    recommendedAction: "Remediate quality gate findings and re-run the merge gate",
    confidence: 0.9
  };
}

function writeSonarSnapshot(opts, fileName, sonar) {
  writeJsonAtomic(path.join(opts.runDir, fileName), sonar);
}

function buildInitialSonarTool(opts, state) {
  return tool({
    name: "initial_sonar_check",
    description: "Query SonarQube Cloud (or the deterministic offline mock) for the initial quality gate status.",
    execute: async () => {
      const sonar = await fetchSonarStatus({
        live: opts.sonarLive,
        mockState: "error",
        projectKey: opts.projectKey,
        fetchImpl: opts.fetchImpl
      });
      state.initialSonar = sonar;
      writeSonarSnapshot(opts, "initial-sonar.json", sonar);
      recordEffect(opts.runDir, {
        step: "initial_sonar_check",
        mode: sonar.mode,
        qualityGate: sonar.qualityGate,
        openIssues: sonar.openIssues.length
      });
      return { content: `Initial SonarQube quality gate: ${sonar.qualityGate} (${sonar.openIssues.length} open issues)` };
    }
  });
}

function buildInitialGateTool(opts, state) {
  return tool({
    name: "initial_merge_gate",
    description: "Evaluate the initial merge gate decision before any remediation.",
    execute: () => {
      const gate = evaluateMergeGate({ testsPassed: opts.testsPassed, sonar: state.initialSonar });
      state.initialGate = gate;
      recordEffect(opts.runDir, { step: "initial_merge_gate", decision: gate.decision, passed: gate.passed });
      return { content: `Initial merge gate: ${gate.decision}` };
    }
  });
}

function skippedHandoff() {
  return {
    skipped: true,
    executed: false,
    mode: "skipped",
    exitCode: 0,
    handoffId: null,
    briefPath: null,
    note: "No handoff required; merge gate allowed."
  };
}

function buildHandoffTool(opts, state) {
  return tool({
    name: "handoff_to_tirion",
    description: "Send a zero-PII handoff brief to Sonar Tirion when the merge gate blocks, otherwise record skipped.",
    execute: () => {
      const triage = demoTriage(state.initialGate);
      const blocked = state.initialGate?.decision === "BLOCK_MERGE";
      if (!blocked && !shouldHandoff({ triage, sonar: state.initialSonar })) {
        state.handoff = skippedHandoff();
        recordEffect(opts.runDir, { step: "handoff_to_tirion", mode: "skipped", skipped: true });
        return { content: "Tirion handoff skipped: merge gate allowed." };
      }
      const handoff = runTirionHandoff({
        runDir: opts.runDir,
        triage,
        sonar: state.initialSonar,
        live: opts.tirionLive,
        tirionBin: opts.tirionBin,
        spawnImpl: opts.spawnImpl
      });
      state.handoff = handoff;
      recordEffect(opts.runDir, {
        step: "handoff_to_tirion",
        mode: handoff.mode,
        exitCode: handoff.exitCode,
        handoffId: handoff.handoffId
      });
      return { content: `Tirion handoff ${handoff.mode} (exitCode ${handoff.exitCode})` };
    }
  });
}

function buildRecheckSonarTool(opts, state) {
  return tool({
    name: "recheck_sonar",
    description: "Re-query SonarQube Cloud (or the offline mock) to confirm remediation after the handoff.",
    execute: async () => {
      const sonar = await fetchSonarStatus({
        live: opts.sonarLive,
        mockState: "ok",
        projectKey: opts.projectKey,
        fetchImpl: opts.fetchImpl
      });
      state.finalSonar = sonar;
      writeSonarSnapshot(opts, "recheck-sonar.json", sonar);
      recordEffect(opts.runDir, {
        step: "recheck_sonar",
        mode: sonar.mode,
        qualityGate: sonar.qualityGate,
        openIssues: sonar.openIssues.length
      });
      return { content: `Recheck SonarQube quality gate: ${sonar.qualityGate} (${sonar.openIssues.length} open issues)` };
    }
  });
}

function buildFinalGateTool(opts, state) {
  return tool({
    name: "final_merge_gate",
    description: "Evaluate the final merge gate decision after remediation and re-scan.",
    execute: () => {
      const gate = evaluateMergeGate({ testsPassed: opts.testsPassed, sonar: state.finalSonar });
      state.finalGate = gate;
      recordEffect(opts.runDir, { step: "final_merge_gate", decision: gate.decision, passed: gate.passed });
      return { content: `Final merge gate: ${gate.decision}` };
    }
  });
}

function registerTools(tools) {
  const registry = new ToolRegistry();
  for (const definition of tools) registry.register(definition);
  return registry;
}

function buildClosedLoopWorkflow(opts, state) {
  const tools = [
    buildInitialSonarTool(opts, state),
    buildInitialGateTool(opts, state),
    buildHandoffTool(opts, state),
    buildRecheckSonarTool(opts, state),
    buildFinalGateTool(opts, state)
  ];
  const defined = defineWorkflow({
    id: "kestrel-closed-loop",
    name: "Kestrel NightWatch Closed-Loop Governance",
    description: "Run SonarQube quality gate, merge gate, Tirion handoff, and post-fix re-scan to a final merge decision.",
    steps: [
      inputStep(),
      toolStep("initial_sonar_check", tools[0], { arguments: {} }),
      toolStep("initial_merge_gate", tools[1], { arguments: {} }),
      toolStep("handoff_to_tirion", tools[2], { arguments: {} }),
      toolStep("recheck_sonar", tools[3], { arguments: {} }),
      toolStep("final_merge_gate", tools[4], { arguments: {} }),
      outputStep("final", { inputFrom: "nodes.final_merge_gate.content" })
    ]
  });
  return { workflow: defined.workflow, tools };
}

function createRunner(opts, tools) {
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), tools: registerTools(tools) });
  return new AgentWorkflowRunner({
    runtime,
    agents: [],
    journal: false,
    onEvent: (event) => {
      if (event.kind === "workflow.checkpointed" && event.checkpoint) {
        saveCheckpoint(opts.runDir, event);
      }
    }
  });
}

function persistedHandoff(handoff) {
  if (!handoff || !handoff.briefPath) return handoff;
  return { ...handoff, briefPath: path.basename(handoff.briefPath) };
}

function buildReport(opts, state) {
  return {
    runId: opts.runId,
    status: "succeeded",
    initialSonar: state.initialSonar,
    initialGate: state.initialGate,
    handoff: persistedHandoff(state.handoff),
    finalSonar: state.finalSonar,
    finalGate: state.finalGate,
    recordedAt: new Date().toISOString()
  };
}

export async function runClosedLoopDemo(options = {}) {
  const opts = normalizeDemoOptions(options);
  const state = createState();
  const built = buildClosedLoopWorkflow(opts, state);
  const runner = createRunner(opts, built.tools);
  ensureDir(opts.runDir);
  const result = await runner.run(built.workflow, { input: { runId: opts.runId, sonarLive: opts.sonarLive } });
  if (result.status !== "succeeded") {
    throw new Error(`Closed-loop workflow ended with status ${result.status}`);
  }
  const report = buildReport(opts, state);
  writeJsonAtomic(path.join(opts.runDir, "closed-loop-report.json"), report);
  return {
    runId: opts.runId,
    runDir: opts.runDir,
    initialSonar: state.initialSonar,
    initialGate: state.initialGate,
    handoff: state.handoff,
    finalSonar: state.finalSonar,
    finalGate: state.finalGate,
    status: "succeeded"
  };
}
