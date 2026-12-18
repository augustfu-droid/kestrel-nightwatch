import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { readCheckpoint, readEffects } from "./checkpoint.mjs";
import { runClosedLoopDemo } from "./closed-loop.mjs";
import { loadMemory } from "./memory.mjs";
import { loadSchedule, runDaemon } from "./scheduler.mjs";
import { resumeNightWatchCycle, runNightWatchCycle } from "./workflow.mjs";

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    if (key === "inject-bug") {
      flags.injectBug = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      flags[key] = true;
      continue;
    }
    flags[key] = value;
    index += 1;
  }
  return { flags, positionals };
}

function resolveRunPaths(flags) {
  const runDirFlag = typeof flags["run-dir"] === "string" ? path.resolve(flags["run-dir"]) : undefined;
  const baseDir = runDirFlag ? path.dirname(runDirFlag) : path.resolve("runs");
  const suiteDir = typeof flags["suite-dir"] === "string" ? path.resolve(flags["suite-dir"]) : undefined;
  return { baseDir, runDir: runDirFlag, suiteDir };
}

async function commandRunOnce(flags) {
  const paths = resolveRunPaths(flags);
  const result = await runNightWatchCycle({
    baseDir: paths.baseDir,
    runDir: paths.runDir,
    suiteDir: paths.suiteDir,
    injectBug: Boolean(flags.injectBug)
  });
  console.log(JSON.stringify({
    command: "run-once",
    runId: result.runId,
    runDir: result.runDir,
    status: result.status,
    classification: result.triage?.classification ?? null,
    totals: result.metrics
      ? { total: result.metrics.total, passed: result.metrics.passed, flaky: result.metrics.flaky, failed: result.metrics.failed }
      : null,
    reportPath: result.reportPath
  }, null, 2));
}

async function commandResume(flags, positionals) {
  const paths = resolveRunPaths(flags);
  const runId = positionals[0] ?? (paths.runDir ? path.basename(paths.runDir) : undefined);
  const runDir = paths.runDir ?? (runId ? path.join(paths.baseDir, runId) : undefined);
  if (!runDir) {
    throw new Error("resume requires a runId or --run-dir <dir>");
  }
  const result = await resumeNightWatchCycle({
    baseDir: paths.baseDir,
    suiteDir: paths.suiteDir,
    runId,
    runDir
  });
  console.log(JSON.stringify({
    command: "resume",
    runId: result.runId,
    runDir: result.runDir,
    status: result.status,
    classification: result.triage?.classification ?? null,
    reportPath: result.reportPath
  }, null, 2));
}

async function commandClosedLoop(flags) {
  const paths = resolveRunPaths(flags);
  const result = await runClosedLoopDemo({
    baseDir: paths.baseDir,
    runDir: paths.runDir,
    sonarLive: flags["sonar-live"] === true || flags.sonarLive === true
  });
  console.log(JSON.stringify({ command: "closed-loop", ...result }, null, 2));
}

async function commandDaemon(flags) {
  const paths = resolveRunPaths(flags);
  const intervalSec = Number(flags["interval-sec"] ?? 600);
  const hours = Number(flags.hours ?? 6);
  const maxCycles = flags["max-cycles"] === undefined ? undefined : Number(flags["max-cycles"]);
  const schedule = await runDaemon({
    baseDir: paths.baseDir,
    suiteDir: paths.suiteDir,
    intervalSec,
    hours,
    maxCycles,
    injectBug: Boolean(flags.injectBug)
  });
  console.log(JSON.stringify({ command: "daemon", schedule }, null, 2));
}

function latestRunDir(baseDir) {
  if (!existsSync(baseDir)) return undefined;
  const candidates = readdirSync(baseDir)
    .map((name) => path.join(baseDir, name))
    .filter((fullPath) => {
      try {
        return statSync(fullPath).isDirectory() && existsSync(path.join(fullPath, "checkpoint.json"));
      } catch {
        return false;
      }
    })
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
  return candidates[0];
}

function countByStep(effects) {
  const counts = {};
  for (const effect of effects) {
    const step = String(effect.step ?? "unknown");
    counts[step] = (counts[step] ?? 0) + 1;
  }
  return counts;
}

function commandStatus(flags) {
  const paths = resolveRunPaths(flags);
  const runDir = paths.runDir ?? latestRunDir(paths.baseDir);
  const schedule = loadSchedule(paths.baseDir, { intervalSec: 600 });
  const memory = loadMemory(paths.baseDir);
  const status = {
    timestamp: new Date().toISOString(),
    baseDir: paths.baseDir,
    schedule,
    memoryEntries: memory.entries.length,
    latestRun: null
  };
  if (runDir) {
    const checkpoint = readCheckpoint(runDir);
    const effects = readEffects(runDir);
    status.latestRun = {
      runId: path.basename(runDir),
      runDir,
      hasCheckpoint: Boolean(checkpoint),
      checkpoint: checkpoint
        ? {
            workflowRunId: checkpoint.workflowRunId,
            checkpointId: checkpoint.checkpoint?.id ?? null,
            phase: checkpoint.checkpoint?.phase ?? null,
            superstep: checkpoint.checkpoint?.superstep ?? null,
            completedNodeIds: checkpoint.checkpoint?.completedNodeIds ?? [],
            nextNodeIds: checkpoint.checkpoint?.nextNodeIds ?? []
          }
        : null,
      effectCounts: countByStep(effects),
      reportExists: existsSync(path.join(runDir, "morning-report.md"))
    };
  }
  console.log(JSON.stringify(status, null, 2));
}

const COMMANDS = {
  "run-once": commandRunOnce,
  resume: commandResume,
  daemon: commandDaemon,
  status: commandStatus,
  "closed-loop": commandClosedLoop
};

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const handler = COMMANDS[command];
  if (!handler) {
    console.error(`Unknown command: ${command ?? "(none)"}. Use run-once, resume, daemon, status, or closed-loop.`);
    process.exitCode = 1;
    return;
  }
  const { flags, positionals } = parseArgs(rest);
  await handler(flags, positionals);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
