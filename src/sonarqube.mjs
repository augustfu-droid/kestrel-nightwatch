const DEFAULT_PROJECT_KEY = "augustfu-droid_kestrel-nightwatch";
const SONAR_API_BASE = "https://sonarcloud.io/api";
const LIVE_TIMEOUT_MS = 15000;

function resolveProjectKey(options) {
  return options.projectKey ?? process.env.SONAR_PROJECT_KEY ?? DEFAULT_PROJECT_KEY;
}

function isLiveMode(options) {
  return options.live === true || process.env.NIGHTWATCH_SONAR_LIVE === "1";
}

function isMockError(options) {
  return options.mockState === "error" || process.env.NIGHTWATCH_SONAR_MOCK_STATE === "error";
}

function buildHeaders() {
  const headers = { Accept: "application/json" };
  if (process.env.SONAR_TOKEN) {
    headers.Authorization = `Bearer ${process.env.SONAR_TOKEN}`;
  }
  return headers;
}

async function fetchJson(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: buildHeaders(),
    signal: AbortSignal.timeout(LIVE_TIMEOUT_MS)
  });
  if (!response.ok) {
    throw new Error(`SonarQube Cloud request failed with HTTP status ${response.status}`);
  }
  return response.json();
}

function mapIssue(issue) {
  return {
    key: String(issue?.key ?? ""),
    rule: String(issue?.rule ?? ""),
    severity: String(issue?.severity ?? ""),
    component: String(issue?.component ?? ""),
    message: String(issue?.message ?? "")
  };
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

async function fetchLiveStatus(projectKey, fetchImpl) {
  const encodedKey = encodeURIComponent(projectKey);
  const gateUrl = `${SONAR_API_BASE}/qualitygates/project_status?projectKey=${encodedKey}`;
  const issuesUrl = `${SONAR_API_BASE}/issues/search?componentKeys=${encodedKey}&resolved=false&ps=50`;
  const [gatePayload, issuesPayload] = await Promise.all([
    fetchJson(fetchImpl, gateUrl),
    fetchJson(fetchImpl, issuesUrl)
  ]);
  const projectStatus = gatePayload?.projectStatus ?? {};
  return {
    mode: "live",
    projectKey,
    qualityGate: projectStatus.status ?? "UNKNOWN",
    openIssues: asArray(issuesPayload?.issues).map(mapIssue),
    conditions: asArray(projectStatus.conditions),
    checkedAt: new Date().toISOString()
  };
}

function offlineErrorStatus(projectKey) {
  return {
    mode: "offline-mock",
    projectKey,
    qualityGate: "ERROR",
    openIssues: [
      {
        key: "MOCK-S8564",
        rule: "text:S8564",
        severity: "MAJOR",
        component: "package.json",
        message: "Missing lock file makes dependency versions unpredictable."
      }
    ],
    conditions: [{ metricKey: "new_security_rating", status: "ERROR", actualValue: "3" }],
    checkedAt: new Date().toISOString()
  };
}

function offlineOkStatus(projectKey) {
  return {
    mode: "offline-mock",
    projectKey,
    qualityGate: "OK",
    openIssues: [],
    conditions: [],
    checkedAt: new Date().toISOString()
  };
}

export async function fetchSonarStatus(options = {}) {
  const projectKey = resolveProjectKey(options);
  if (isLiveMode(options)) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    return fetchLiveStatus(projectKey, fetchImpl);
  }
  return isMockError(options) ? offlineErrorStatus(projectKey) : offlineOkStatus(projectKey);
}
