import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const RETRYABLE_RENAME_CODES = new Set(["EBUSY", "EACCES", "EPERM"]);
const RENAME_ATTEMPTS = 6;
const RENAME_BACKOFF_MS = 10;

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetry(from, to) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const retryable = RETRYABLE_RENAME_CODES.has(error?.code);
      if (!retryable || attempt >= RENAME_ATTEMPTS) throw error;
      sleepSync(RENAME_BACKOFF_MS * attempt);
    }
  }
}

function removeQuietly(filePath) {
  try {
    unlinkSync(filePath);
  } catch {
    // Best-effort cleanup of the temp file after a failed atomic write.
  }
}

export function writeJsonAtomic(filePath, value) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(value, null, 2), "utf8");
  try {
    renameWithRetry(tmpPath, filePath);
  } catch (error) {
    removeQuietly(tmpPath);
    throw error;
  }
}

export function readJsonFile(filePath) {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

export function appendJsonLine(filePath, record) {
  ensureDir(path.dirname(filePath));
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

function tryParseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function readJsonLines(filePath) {
  if (!existsSync(filePath)) return [];
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.map(tryParseLine).filter((entry) => entry !== undefined);
}

export function checkpointPath(runDir) {
  return path.join(runDir, "checkpoint.json");
}

export function saveCheckpoint(runDir, event) {
  ensureDir(runDir);
  const savedAt = new Date().toISOString();
  const record = {
    workflowRunId: event.workflowRunId,
    checkpoint: event.checkpoint,
    savedAt
  };
  writeJsonAtomic(checkpointPath(runDir), record);
  appendJsonLine(path.join(runDir, "checkpoints.jsonl"), {
    workflowRunId: event.workflowRunId,
    checkpointId: event.checkpoint?.id ?? null,
    phase: event.checkpoint?.phase ?? null,
    superstep: event.checkpoint?.superstep ?? null,
    completedNodeIds: event.checkpoint?.completedNodeIds ?? [],
    nextNodeIds: event.checkpoint?.nextNodeIds ?? [],
    savedAt
  });
  return record;
}

export function readCheckpoint(runDir) {
  return readJsonFile(checkpointPath(runDir));
}

export function effectsPath(runDir) {
  return path.join(runDir, "effects.jsonl");
}

export function recordEffect(runDir, effect) {
  appendJsonLine(effectsPath(runDir), { ...effect, timestamp: new Date().toISOString() });
}

export function readEffects(runDir) {
  return readJsonLines(effectsPath(runDir));
}
