import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as omegaMemory from "@future-agi/omega-memory";
import { writeJsonAtomic } from "./checkpoint.mjs";

const MEMORY_VERSION = 1;
const MAX_ENTRIES = 500;

export function memoryFilePath(baseDir) {
  return path.join(baseDir, "memory.json");
}

function emptyMemory() {
  return { version: MEMORY_VERSION, entries: [] };
}

export function loadMemory(baseDir) {
  const file = memoryFilePath(baseDir);
  if (!existsSync(file)) return emptyMemory();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(parsed)) return { version: MEMORY_VERSION, entries: parsed };
    return {
      version: parsed?.version ?? MEMORY_VERSION,
      entries: Array.isArray(parsed?.entries) ? parsed.entries : []
    };
  } catch {
    return emptyMemory();
  }
}

function pickStoreMethod(store, names) {
  for (const name of names) {
    if (store && typeof store[name] === "function") return store[name].bind(store);
  }
  return undefined;
}

function mirrorToOmegaMemory(baseDir, record) {
  const StoreCtor = omegaMemory.FileMemoryStore;
  if (typeof StoreCtor !== "function") return false;
  try {
    const store = new StoreCtor(path.join(baseDir, "omega-memory.json"));
    const write = pickStoreMethod(store, ["remember", "put", "add", "upsert", "ingest", "writeRecord", "saveRecord"]);
    if (!write) return false;
    const createRecord = omegaMemory.createMemoryRecord;
    const payload = typeof createRecord === "function"
      ? createRecord({
          content: JSON.stringify(record),
          scope: "workspace:kestrel-nightwatch",
          tags: ["nightwatch", record.classification],
          importance: 0.5
        })
      : record;
    write(payload);
    return true;
  } catch {
    return false;
  }
}

export function recordTriageEntry(baseDir, entry) {
  const store = loadMemory(baseDir);
  const record = {
    id: `${Date.now()}-${store.entries.length + 1}`,
    suiteName: String(entry.suiteName ?? "unknown"),
    classification: String(entry.classification ?? "unknown"),
    rootCause: String(entry.rootCause ?? ""),
    recommendedAction: String(entry.recommendedAction ?? ""),
    confidence: Number.isFinite(Number(entry.confidence)) ? Number(entry.confidence) : 0.5,
    runId: entry.runId ?? null,
    timestamp: entry.timestamp ?? new Date().toISOString()
  };
  store.entries.push(record);
  if (store.entries.length > MAX_ENTRIES) {
    store.entries = store.entries.slice(-MAX_ENTRIES);
  }
  writeJsonAtomic(memoryFilePath(baseDir), store);
  mirrorToOmegaMemory(baseDir, record);
  return record;
}

export function findSimilarFailures(baseDir, suiteName) {
  const needle = String(suiteName ?? "").toLowerCase();
  if (needle.length === 0) return [];
  return loadMemory(baseDir).entries.filter((entry) => {
    const name = String(entry?.suiteName ?? "").toLowerCase();
    if (name.length === 0) return false;
    if (name === needle || name.includes(needle) || needle.includes(name)) return true;
    return entry?.classification !== "healthy" && needle.includes("failure");
  });
}
