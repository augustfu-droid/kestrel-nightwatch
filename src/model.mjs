const DEFAULT_MODEL = "deepseek-v4-flash";
const DEEPSEEK_URL = "https://api.deepseek.com/v1/chat/completions";
const SUMMARY_MARKER = "NIGHTWATCH_SUITE_SUMMARY";
const LIVE_TIMEOUT_MS = 30000;

function isLiveMode() {
  return process.env.NIGHTWATCH_LIVE === "1" && Boolean(process.env.DEEPSEEK_API_KEY);
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("\n");
  }
  return "";
}

export function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => contentToText(message?.content)).join("\n");
}

function extractJsonObject(text, fromIndex = 0) {
  const start = text.indexOf("{", Math.max(0, fromIndex));
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

export function parseSuiteSummary(rawText) {
  const raw = String(rawText ?? "");
  const markerIndex = raw.lastIndexOf(SUMMARY_MARKER);
  if (markerIndex >= 0) {
    const direct = extractJsonObject(raw, markerIndex + SUMMARY_MARKER.length);
    if (direct && Array.isArray(direct.suites)) return direct;
  }
  const normalized = raw.replace(/\\"/g, '"').replace(/\\n/g, "\n");
  const normalizedMarker = normalized.lastIndexOf(SUMMARY_MARKER);
  if (normalizedMarker >= 0) {
    const unescaped = extractJsonObject(normalized, normalizedMarker + SUMMARY_MARKER.length);
    if (unescaped && Array.isArray(unescaped.suites)) return unescaped;
  }
  return undefined;
}

function countFromText(text, key) {
  const normalized = String(text ?? "").replace(/\\"/g, '"');
  const pattern = new RegExp(`"${key}"\\s*:\\s*(\\d+)`);
  const match = normalized.match(pattern);
  return match ? Number(match[1]) : 0;
}

export function assessSuiteSummary(summary, fallbackText = "") {
  if (summary && Array.isArray(summary.suites)) {
    const failed = summary.suites.filter((suite) => suite.status === "failed");
    const flaky = summary.suites.filter((suite) => suite.status === "flaky");
    if (failed.length > 0) {
      const names = failed.map((suite) => suite.name).join(", ");
      return {
        classification: "regression",
        rootCause: `Persistent failure after retry in ${names}`,
        recommendedAction: `Block release and inspect the failing assertions in ${names}`,
        confidence: 0.93
      };
    }
    if (flaky.length > 0) {
      const names = flaky.map((suite) => suite.name).join(", ");
      return {
        classification: "flaky",
        rootCause: `${names} failed on the first attempt and passed on retry`,
        recommendedAction: `Quarantine and stabilize ${names} before the next overnight shift`,
        confidence: 0.88
      };
    }
    return {
      classification: "healthy",
      rootCause: "All discovered suites passed on the first attempt",
      recommendedAction: "No action required; continue monitoring the next overnight shift",
      confidence: 0.99
    };
  }
  const failedCount = countFromText(fallbackText, "failed");
  const flakyCount = countFromText(fallbackText, "flaky");
  if (failedCount > 0) {
    return {
      classification: "regression",
      rootCause: `${failedCount} suite(s) failed persistently after retry`,
      recommendedAction: "Block release and inspect the failing suite output",
      confidence: 0.75
    };
  }
  if (flakyCount > 0) {
    return {
      classification: "flaky",
      rootCause: `${flakyCount} suite(s) failed on the first attempt and recovered on retry`,
      recommendedAction: "Quarantine the flaky suite and stabilize its setup",
      confidence: 0.75
    };
  }
  return {
    classification: "healthy",
    rootCause: "Suites executed without persistent failures",
    recommendedAction: "No action required; continue monitoring",
    confidence: 0.7
  };
}

export function normalizeAssessment(raw) {
  const confidence = Number(raw?.confidence);
  return {
    classification: String(raw?.classification ?? "unknown"),
    rootCause: String(raw?.rootCause ?? ""),
    recommendedAction: String(raw?.recommendedAction ?? ""),
    confidence: Number.isFinite(confidence) ? confidence : 0.5
  };
}

export function parseAssessment(rawText) {
  const text = String(rawText ?? "");
  const parsed = extractJsonObject(text, 0);
  if (parsed && typeof parsed.classification === "string") return normalizeAssessment(parsed);
  return undefined;
}

async function liveGenerate(promptText) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  const model = process.env.NIGHTWATCH_MODEL || DEFAULT_MODEL;
  const response = await fetch(DEEPSEEK_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content: "You are the Kestrel NightWatch triage agent. Reply with ONLY a JSON object with keys classification (healthy, flaky, or regression), rootCause, recommendedAction, and confidence (0 to 1)."
        },
        { role: "user", content: promptText }
      ],
      max_tokens: 400,
      temperature: 0.1
    }),
    signal: AbortSignal.timeout(LIVE_TIMEOUT_MS)
  });
  if (!response.ok) {
    throw new Error(`DeepSeek request failed with HTTP status ${response.status}`);
  }
  const payload = await response.json();
  return String(payload?.choices?.[0]?.message?.content ?? "");
}

function buildModelResponse(content) {
  return {
    content,
    finishReason: "stop",
    model: process.env.NIGHTWATCH_MODEL || DEFAULT_MODEL,
    usage: { inputTokens: 64, outputTokens: 64, totalTokens: 128 }
  };
}

export function createModelProvider(options = {}) {
  return {
    id: options.id ?? "nightwatch-triage",
    name: options.name ?? "Kestrel NightWatch Triage",
    supports: ["text"],
    billingSource: "caller",
    async generate(request) {
      const promptText = requestText(request);
      if (isLiveMode()) {
        return buildModelResponse(await liveGenerate(promptText));
      }
      const summary = parseSuiteSummary(promptText);
      const assessment = assessSuiteSummary(summary, promptText);
      return buildModelResponse(JSON.stringify(assessment));
    }
  };
}
