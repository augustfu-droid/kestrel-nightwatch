import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

export function writeJsonAtomic(filePath, value) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(value, null, 2), "utf8");
  renameSync(tmpPath, filePath);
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
