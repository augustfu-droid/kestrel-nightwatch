function collectGateReasons(testsPassed, sonar) {
  const reasons = [];
  if (testsPassed !== true) {
    reasons.push("Test suite did not pass.");
  }
  if (sonar?.qualityGate !== "OK") {
    reasons.push(`SonarQube quality gate is ${sonar?.qualityGate ?? "UNKNOWN"}, expected OK.`);
  }
  const openIssues = sonar?.openIssues?.length ?? 0;
  if (openIssues > 0) {
    reasons.push(`SonarQube reports ${openIssues} open issue(s); expected 0.`);
  }
  return reasons;
}

export function evaluateMergeGate({ testsPassed, sonar } = {}) {
  const reasons = collectGateReasons(testsPassed, sonar);
  const passed = reasons.length === 0;
  return {
    decision: passed ? "ALLOW_MERGE" : "BLOCK_MERGE",
    passed,
    reasons,
    evaluatedAt: new Date().toISOString()
  };
}
