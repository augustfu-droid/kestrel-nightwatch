import path from "node:path";
import { appendJsonLine, readJsonFile, writeJsonAtomic } from "./checkpoint.mjs";
import { runNightWatchCycle } from "./workflow.mjs";

const DEFAULT_INTERVAL_SEC = 600;
const DEFAULT_SCHEDULE_ID = "kestrel-nightwatch-shift";

export function scheduleFilePath(baseDir) {
  return path.join(baseDir, "nightwatch.schedule.json");
}

export function daemonLogPath(baseDir) {
  return path.join(baseDir, "daemon.jsonl");
}

function defaultSchedule(intervalSec) {
  return {
    scheduleId: DEFAULT_SCHEDULE_ID,
    intervalSec,
    lastRunAt: null,
    lastEpoch: null,
    totalCycles: 0,
    lastRunId: null
  };
}

export function loadSchedule(baseDir, defaults = {}) {
  const intervalSec = Number(defaults.intervalSec ?? DEFAULT_INTERVAL_SEC);
  const stored = readJsonFile(scheduleFilePath(baseDir));
  if (!stored || typeof stored !== "object") {
    return defaultSchedule(intervalSec);
  }
  return {
    scheduleId: stored.scheduleId ?? DEFAULT_SCHEDULE_ID,
    intervalSec: Number(stored.intervalSec ?? intervalSec),
    lastRunAt: stored.lastRunAt ?? null,
    lastEpoch: stored.lastEpoch ?? null,
    totalCycles: Number(stored.totalCycles ?? 0),
    lastRunId: stored.lastRunId ?? null
  };
}

export function saveSchedule(baseDir, schedule) {
  writeJsonAtomic(scheduleFilePath(baseDir), schedule);
  return schedule;
}

export function evaluateSchedule(schedule, nowMs = Date.now(), intervalSec = schedule.intervalSec) {
  const intervalMs = Math.max(1, Math.floor(Number(intervalSec) * 1000));
  const epoch = Math.floor(nowMs / intervalMs);
  const lastRunMs = schedule.lastRunAt ? Date.parse(schedule.lastRunAt) : Number.NaN;
  if (Number.isNaN(lastRunMs)) {
    return { due: true, epoch, reason: "no-prior-run" };
  }
  if (schedule.lastEpoch !== null && schedule.lastEpoch !== undefined && epoch > schedule.lastEpoch) {
    return { due: true, epoch, reason: "new-epoch" };
  }
  if (nowMs - lastRunMs >= intervalMs) {
    return { due: true, epoch, reason: "interval-elapsed" };
  }
  return { due: false, epoch, reason: "duplicate-epoch-tick" };
}

function resolveNow(now) {
  if (typeof now === "function") return now();
  if (typeof now === "number") return now;
  return Date.now();
}

export async function runSchedulerTick(options) {
  const baseDir = path.resolve(options.baseDir);
  const intervalSec = Number(options.intervalSec ?? DEFAULT_INTERVAL_SEC);
  const nowMs = resolveNow(options.now);
  const timestamp = new Date(nowMs).toISOString();
  const schedule = loadSchedule(baseDir, { intervalSec });
  schedule.intervalSec = intervalSec;
  const decision = evaluateSchedule(schedule, nowMs, intervalSec);
  if (!decision.due) {
    appendJsonLine(daemonLogPath(baseDir), {
      type: "tick",
      timestamp,
      due: false,
      reason: decision.reason,
      totalCycles: schedule.totalCycles,
      lastRunId: schedule.lastRunId
    });
    return { due: false, reason: decision.reason, schedule, cycle: null };
  }
  const cycle = await runNightWatchCycle({
    baseDir,
    suiteDir: options.suiteDir,
    injectBug: Boolean(options.injectBug)
  });
  schedule.lastRunAt = timestamp;
  schedule.lastEpoch = decision.epoch;
  schedule.totalCycles += 1;
  schedule.lastRunId = cycle.runId;
  saveSchedule(baseDir, schedule);
  appendJsonLine(daemonLogPath(baseDir), {
    type: "cycle",
    timestamp,
    due: true,
    reason: decision.reason,
    runId: cycle.runId,
    runDir: cycle.runDir,
    classification: cycle.triage?.classification ?? null,
    totalCycles: schedule.totalCycles
  });
  return { due: true, reason: decision.reason, schedule, cycle };
}

export async function runDaemon(options) {
  const baseDir = path.resolve(options.baseDir ?? "runs");
  const intervalSec = Number(options.intervalSec ?? DEFAULT_INTERVAL_SEC);
  const hours = Number(options.hours ?? 6);
  const maxCycles = options.maxCycles === undefined ? undefined : Number(options.maxCycles);
  const deadlineMs = Date.now() + hours * 3600 * 1000;
  let cyclesRun = 0;
  while (Date.now() < deadlineMs && (maxCycles === undefined || cyclesRun < maxCycles)) {
    const result = await runSchedulerTick({
      baseDir,
      suiteDir: options.suiteDir,
      intervalSec,
      injectBug: Boolean(options.injectBug)
    });
    appendJsonLine(daemonLogPath(baseDir), {
      type: "heartbeat",
      timestamp: new Date().toISOString(),
      due: result.due,
      reason: result.reason,
      totalCycles: result.schedule.totalCycles,
      lastRunId: result.schedule.lastRunId
    });
    if (result.due) cyclesRun += 1;
    if (maxCycles !== undefined && cyclesRun >= maxCycles) break;
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) break;
    const waitMs = Math.min(Math.max(50, intervalSec * 1000), remainingMs);
    await new Promise((resolve) => {
      setTimeout(resolve, waitMs);
    });
  }
  return loadSchedule(baseDir, { intervalSec });
}
