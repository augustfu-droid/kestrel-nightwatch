import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readCheckpoint, readEffects } from "./checkpoint.mjs";
import { DEFAULT_SUITE_DIR, resumeNightWatchCycle, runNightWatchCycle } from "./workflow.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REQUIRED_COMPLETED_NODES = ["discover_suites", "run_suite_batch", "triage_failures"];

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function countEffects(effects) {
  return {
    discover_suites: effects.filter((effect) => effect.step === "discover_suites").length,
    run_suite_batch: effects.filter((effect) => effect.step === "run_suite_batch").length,
    write_report_started: effects.filter((effect) => effect.step === "write_report" && effect.phase === "started").length,
    write_report_completed: effects.filter((effect) => effect.step === "write_report" && effect.phase === "completed").length
  };
}

function writeReportStarted(runDir) {
  if (!existsSync(runDir)) return false;
  return readEffects(runDir).some((effect) => effect.step === "write_report" && effect.phase === "started");
}

export async function runPullThePlugDemo(options = {}) {
  const baseDir = path.resolve(options.baseDir ?? "runs");
  const suiteDir = path.resolve(options.suiteDir ?? DEFAULT_SUITE_DIR);
  const runId = options.runId ?? `crash-demo-${Date.now()}`;
  const runDir = path.join(baseDir, runId);
  const timeoutMs = Number(options.timeoutMs ?? 20000);

  const child = spawn(process.execPath, [SCRIPT_PATH, "--child", runDir, suiteDir], {
    cwd: process.cwd(),
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  let exited = false;
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const exitPromise = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });

  const deadline = Date.now() + timeoutMs;
  let reachedWriteReport = false;
  while (Date.now() < deadline && !exited) {
    if (writeReportStarted(runDir)) {
      reachedWriteReport = true;
      break;
    }
    await sleep(50);
  }

  if (!reachedWriteReport) {
    if (!exited) child.kill("SIGKILL");
    await exitPromise;
    throw new Error(`Child did not reach write_report in time. stdout=${stdout.slice(-400)} stderr=${stderr.slice(-400)}`);
  }

  const killed = child.kill("SIGKILL");
  const exitInfo = await exitPromise;

  const saved = readCheckpoint(runDir);
  if (!saved?.checkpoint) {
    throw new Error(`checkpoint.json missing after SIGKILL in ${runDir}`);
  }
  const completed = saved.checkpoint.completedNodeIds ?? [];
  const missing = REQUIRED_COMPLETED_NODES.filter((nodeId) => !completed.includes(nodeId));
  if (missing.length > 0) {
    throw new Error(`checkpoint.json is missing completed nodes: ${missing.join(", ")}`);
  }

  const resumed = await resumeNightWatchCycle({ baseDir, suiteDir, runId, runDir });
  const effects = readEffects(runDir);
  const counts = countEffects(effects);
  const reportPath = path.join(runDir, "morning-report.md");
  const summary = {
    runId,
    runDir,
    killed,
    exitInfo,
    checkpointSuperstep: saved.checkpoint.superstep,
    completedNodes: completed,
    resumedStatus: resumed.status,
    classification: resumed.triage?.classification ?? null,
    discoverSuitesRuns: counts.discover_suites,
    runSuiteBatchRuns: counts.run_suite_batch,
    writeReportStartedEvents: counts.write_report_started,
    writeReportCompletedEvents: counts.write_report_completed,
    reportPath,
    reportExists: existsSync(reportPath),
    effects
  };

  if (counts.discover_suites !== 1 || counts.run_suite_batch !== 1) {
    throw new Error(`Duplicate side effects detected: discover_suites=${counts.discover_suites}, run_suite_batch=${counts.run_suite_batch}`);
  }
  if (!summary.reportExists) {
    throw new Error(`morning-report.md was not written in ${runDir}`);
  }

  console.log("Kestrel NightWatch pull-the-plug demo");
  console.log(`  run: ${runId}`);
  console.log(`  checkpoint completed through: ${completed.join(", ")} (superstep ${saved.checkpoint.superstep})`);
  console.log(`  SIGKILL delivered during write_report: kill=${killed} exit=${JSON.stringify(exitInfo)}`);
  console.log(`  resumed status: ${resumed.status}; classification: ${summary.classification ?? "unknown"}`);
  console.log(`  effect counts: discover_suites=${counts.discover_suites}, run_suite_batch=${counts.run_suite_batch}, write_report started=${counts.write_report_started}`);
  console.log(`  morning report: ${reportPath}`);
  return summary;
}

async function runChild(runDirArg, suiteDirArg) {
  if (!runDirArg || !suiteDirArg) {
    throw new Error("Usage: node src/pull-the-plug.mjs --child <runDir> <suiteDir>");
  }
  const runDir = path.resolve(runDirArg);
  const suiteDir = path.resolve(suiteDirArg);
  const baseDir = path.dirname(runDir);
  const runId = path.basename(runDir);
  await runNightWatchCycle({ baseDir, suiteDir, runId, runDir, hangAt: "write_report" });
}

function isEntryPoint() {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === SCRIPT_PATH;
}

if (isEntryPoint()) {
  const args = process.argv.slice(2);
  const task = args[0] === "--child"
    ? runChild(args[1], args[2])
    : runPullThePlugDemo();
  task.catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
