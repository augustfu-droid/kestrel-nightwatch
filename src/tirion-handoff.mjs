import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { appendJsonLine, ensureDir, writeJsonAtomic } from "./checkpoint.mjs";

export const DRY_RUN_NOTE =
  "Dry-run handoff recorded; set NIGHTWATCH_TIRION_LIVE=1 and TIRION_BIN for live invocation.";

export function shouldHandoff({ triage, sonar } = {}) {
  if (triage?.classification === "regression") return true;
  if (sonar?.qualityGate !== "OK") return true;
  return (sonar?.openIssues?.length ?? 0) > 0;
}

function normalizeTriage(triage) {
  const confidence = Number(triage?.confidence);
  return {
    classification: String(triage?.classification ?? "unknown"),
    rootCause: String(triage?.rootCause ?? ""),
    recommendedAction: String(triage?.recommendedAction ?? ""),
    confidence: Number.isFinite(confidence) ? confidence : 0.5
  };
}

function normalizeIssue(issue) {
  return {
    key: String(issue?.key ?? ""),
    rule: String(issue?.rule ?? ""),
    severity: String(issue?.severity ?? ""),
    component: String(issue?.component ?? ""),
    message: String(issue?.message ?? "")
  };
}

function normalizeSonar(sonar) {
  const issues = Array.isArray(sonar?.openIssues) ? sonar.openIssues : [];
  return {
    mode: String(sonar?.mode ?? "unknown"),
    qualityGate: String(sonar?.qualityGate ?? "UNKNOWN"),
    openIssueCount: issues.length,
    openIssues: issues.map(normalizeIssue),
    conditions: Array.isArray(sonar?.conditions) ? sonar.conditions : []
  };
}

function handoffReasons(triage, sonar) {
  const reasons = [];
  if (triage?.classification === "regression") {
    reasons.push("Triage classified a regression.");
  }
  if (sonar?.qualityGate !== "OK") {
    reasons.push(`SonarQube quality gate is ${sonar?.qualityGate ?? "UNKNOWN"}, expected OK.`);
  }
  const openIssues = sonar?.openIssues?.length ?? 0;
  if (openIssues > 0) {
    reasons.push(`SonarQube reports ${openIssues} open issue(s).`);
  }
  return reasons;
}

function buildBriefPrompt(brief) {
  const lines = [
    "Kestrel NightWatch merge gate requires remediation.",
    `Handoff: ${brief.handoffId}`,
    `Triage classification: ${brief.triage.classification}`,
    `Triage root cause: ${brief.triage.rootCause || "n/a"}`,
    `Recommended action: ${brief.triage.recommendedAction || "n/a"}`,
    `SonarQube quality gate: ${brief.sonar.qualityGate}`,
    `SonarQube open issues: ${brief.sonar.openIssueCount}`,
    "Fix the blocking conditions and open issues, then re-run the merge gate."
  ];
  for (const issue of brief.sonar.openIssues) {
    lines.push(`- [${issue.severity}] ${issue.rule} in ${issue.component}: ${issue.message}`);
  }
  return lines.join("\n");
}

function appendReceipt(runDir, brief, outcome) {
  appendJsonLine(path.join(runDir, "handoff-log.jsonl"), {
    handoffId: brief.handoffId,
    runId: brief.runId,
    mode: outcome.mode,
    executed: outcome.executed,
    exitCode: outcome.exitCode,
    qualityGate: brief.sonar.qualityGate,
    openIssueCount: brief.sonar.openIssueCount,
    triageClassification: brief.triage.classification,
    recordedAt: new Date().toISOString()
  });
}

function liveInvocationReady(live, tirionBin) {
  const bin = tirionBin || process.env.TIRION_BIN;
  const requested = live === true || process.env.NIGHTWATCH_TIRION_LIVE === "1";
  return requested && Boolean(bin) ? bin : undefined;
}

function invokeTirion(bin, briefPrompt, spawnImpl) {
  const spawn = spawnImpl ?? spawnSync;
  const result = spawn(bin, ["--prompt", briefPrompt, "--mode", "build", "--format", "jsonl"], {
    encoding: "utf8",
    timeout: 120000
  });
  return result?.status ?? 1;
}

export function runTirionHandoff({ runDir, triage, sonar, live, tirionBin, spawnImpl } = {}) {
  ensureDir(runDir);
  const handoffId = `handoff-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const createdAt = new Date().toISOString();
  const brief = {
    handoffId,
    createdAt,
    runId: path.basename(runDir),
    triage: normalizeTriage(triage),
    sonar: normalizeSonar(sonar),
    reasons: handoffReasons(triage, sonar)
  };
  const briefPrompt = buildBriefPrompt(brief);
  const briefPath = path.join(runDir, "handoff-brief.json");
  writeJsonAtomic(briefPath, { ...brief, prompt: briefPrompt });
  const bin = liveInvocationReady(live, tirionBin);
  if (bin) {
    const exitCode = invokeTirion(bin, briefPrompt, spawnImpl);
    appendReceipt(runDir, brief, { mode: "live", executed: true, exitCode });
    return { executed: true, mode: "live", exitCode, briefPath, handoffId };
  }
  appendReceipt(runDir, brief, { mode: "dry-run", executed: true, exitCode: 0 });
  return { executed: true, mode: "dry-run", exitCode: 0, briefPath, handoffId, note: DRY_RUN_NOTE };
}
