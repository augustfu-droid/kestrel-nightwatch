# Kestrel NightWatch

**Autonomous overnight regression-testing, flaky-test triage, and crash-safe recovery agent** built for the WeMakeDevs Night Shift hackathon with **Future AGI Omega 1.5.0**, **Sonar Tirion**, and **SonarQube Cloud**.

Kestrel NightWatch runs your Node test suites while you sleep, retries flaky failures to tell transient flakes apart from real regressions, triages the result with a deterministic-or-live model provider, and writes a morning report. Every workflow checkpoint and side effect is persisted atomically, so a hard process kill (`SIGKILL`) mid-run resumes from the last checkpoint with **zero duplicate execution** of already-completed steps.

## Architecture

```
                +-----------------------------------------------+
                |                src/cli.mjs                    |
                |  run-once | resume | daemon | status          |
                +-----------------------+-----------------------+
                                        |
              +-------------------------+--------------------------+
              |                         |                          |
      +-------v--------+      +---------v---------+      +---------v---------+
      | src/scheduler  |      | src/workflow.mjs  |      | src/pull-the-plug |
      | idempotent     |----->| Omega defineWorkflow pipeline   | real SIGKILL      |
      | epoch ticks    |      |                   |      | crash + resume    |
      +-------+--------+      | input             |      +---------+---------+
              |               |   -> discover_suites (tool) |            |
              |               |   -> run_suite_batch (tool, retry, flaky)   |
              |               |   -> triage_failures (agent) |            |
              |               |   -> write_report (tool)      |            |
              |               |   -> final (output)           |            |
              |               +----+---------+----+  +------+            |
              |                    |         |    |  |                   |
              |          +---------v---+ +---v-----+  v                   |
              |          | src/model   | |src/     |  +-------------------+
              |          | deterministic| |memory  |  | runs/<runId>/     |
              |          | or DeepSeek | |json +  |  |  checkpoint.json  |
              |          | (live opt)  | |Omega   |  |  checkpoints.jsonl|
              |          +-------------+ |Memory  |  |  effects.jsonl    |
              |                          +--------+  |  morning-report.md|
              |                                      +-------------------+
              +------------- runs/daemon.jsonl, nightwatch.schedule.json,
                             nightwatch.jsonl, memory.json -----------------+
```

## How it works

1. **`discover_suites`** (Omega `toolStep`) lists `*.test.mjs` files in the target suite directory and checks persistent triage memory for prior failures.
2. **`run_suite_batch`** (Omega `toolStep` with `retry: { maxAttempts: 2, backoffMs: 50 }`) runs each suite with `node --test`, retrying a failed suite once. A suite that fails then passes is recorded as **flaky**; a suite that fails twice is a persistent **regression**. Effects are recorded in `runs/<runId>/effects.jsonl`.
3. **`triage_failures`** (Omega `agentStep`) calls the model provider from `src/model.mjs` and produces `{ classification, rootCause, recommendedAction, confidence }`. The default deterministic provider is keyless and makes **zero network calls**.
4. **`write_report`** (Omega `toolStep`) updates triage memory (`runs/memory.json` + `@future-agi/omega-memory`), appends a cycle record to `runs/nightwatch.jsonl`, and writes `runs/<runId>/morning-report.md`.
5. **Crash-safe checkpointing**: the `AgentWorkflowRunner` `onEvent` handler atomically persists every `workflow.checkpointed` event (`writeFileSync` `.tmp` + `renameSync`) to `runs/<runId>/checkpoint.json` and appends summaries to `checkpoints.jsonl`. `resume` continues with `runner.resume(workflow, { input }, { checkpoint })`.
6. **Scheduler**: `src/scheduler.mjs` persists `runs/nightwatch.schedule.json` and skips duplicate ticks inside the same epoch so restarts are idempotent.

## Quickstart

```bash
npm install
npm test              # keyless end-to-end, regression triage, SIGKILL recovery, scheduler, CLI status
npm run demo:crash    # spawn a child, kill it mid write_report, resume with zero duplicate effects
npm run run:once      # single overnight cycle
npm run start:shift   # daemon every 600s for 6 hours
```

Command-line usage:

```bash
node src/cli.mjs run-once [--run-dir <dir>] [--suite-dir <dir>] [--inject-bug]
node src/cli.mjs resume <runId> [--run-dir <dir>] [--suite-dir <dir>]
node src/cli.mjs daemon [--interval-sec 600] [--hours 6] [--max-cycles 3]
node src/cli.mjs status [--run-dir <dir>]
node src/cli.mjs closed-loop [--sonar-live] [--run-dir <dir>]
```

## Closed-Loop Governance (Omega -> SonarQube -> Tirion -> Merge Gate)

`npm run demo:closed-loop` runs a keyless Omega `defineWorkflow` pipeline (`inputStep` -> `toolStep`s -> `outputStep`) with atomic checkpointing that demonstrates the full governance loop:

1. `initial_sonar_check` queries SonarQube Cloud (deterministic offline mock by default).
2. `initial_merge_gate` blocks the merge when the quality gate is `ERROR` or open issues exist.
3. `handoff_to_tirion` records a zero-PII brief and receipt in `runs/<runId>/handoff-brief.json` and `handoff-log.jsonl` (dry-run by default, never auto-merges or pushes).
4. `recheck_sonar` re-scans after remediation.
5. `final_merge_gate` returns `ALLOW_MERGE` only when the quality gate is `OK` with `0` open issues.

The pipeline report is written atomically to `runs/<runId>/closed-loop-report.json` alongside `checkpoint.json`, `checkpoints.jsonl`, and `effects.jsonl`.

Live opt-in (offline and dry-run by default; no network call or process spawn without these):

```bash
export NIGHTWATCH_SONAR_LIVE=1   # query SonarQube Cloud (optional SONAR_TOKEN, never logged)
export NIGHTWATCH_TIRION_LIVE=1  # invoke Sonar Tirion CLI when TIRION_BIN is set
npm run demo:closed-loop
```

`src/workflow.mjs` also records `check_sonarqube`, `tirion_handoff`, and a `## Quality Gate & Merge Decision` section in `morning-report.md` for every overnight cycle.

## Live triage (opt-in)

The agent is deterministic and offline by default. To use DeepSeek for triage:

```bash
export NIGHTWATCH_LIVE=1
export DEEPSEEK_API_KEY=...            # never logged or persisted
export NIGHTWATCH_MODEL=deepseek-v4-flash   # optional, this is the default
npm run run:once
```

Live mode sends one request to `https://api.deepseek.com/v1/chat/completions` (`max_tokens: 400`, `temperature: 0.1`, 30s timeout). Without both env vars, no network call is made.

## Fixtures

`fixtures/target-suite/` contains three deterministic Node test suites:

- `stable.test.mjs` — always passes.
- `flaky.test.mjs` — fails on attempt 1 and passes on attempt 2 using the marker file in `NIGHTWATCH_FLAKY_MARKER`.
- `regression.test.mjs` — passes by default and fails when `NIGHTWATCH_INJECT_BUG=1`.

## Hackathon integration

- **Future AGI Omega**: workflow orchestration (`defineWorkflow`, `inputStep`, `toolStep`, `agentStep`, `outputStep`, `tool`), `AgentWorkflowRunner` checkpoint streaming and resume.
- **@future-agi/omega-memory**: triage memory is mirrored into Omega's `FileMemoryStore` alongside `runs/memory.json`.
- **Sonar Tirion + SonarQube Cloud**: built with SonarQube-friendly modular ESM (`src/*.mjs`), connected to public SonarQube Cloud project [`augustfu-droid_kestrel-nightwatch`](https://sonarcloud.io/project/overview?id=augustfu-droid_kestrel-nightwatch) — default Quality Gate **Passed (`OK`)**, **`A / A / A`** ratings (Reliability `A`, Security `A`, Maintainability `A`), `0` bugs, `0` vulnerabilities, `0` code smells, `0` security hotspots, `0.0%` duplications across `1,325` LOC (`text:S8564` missing lockfile was caught on initial scan and fixed in commit `3bbc1ef`).

## Verified 6.5h Autonomous Shift Log

An unattended overnight run (`kestrel-nightwatch-shift`, `600s` interval, live `deepseek-v4-flash` root-cause triage) completed **`40` consecutive cycles across `6.528` hours** (`2026-12-17T15:05:19.004Z` → `2026-12-17T21:37:00.324Z`) with **`0` retries/errors**, monotonic timestamps, and `0` PII hits. Only local absolute directory prefixes were redacted to `<WORKSPACE>`:

- [`runs/shift-summary.md`](./runs/shift-summary.md) — shift verification summary & SHA-256 checksums
- [`runs/nightwatch-redacted.jsonl`](./runs/nightwatch-redacted.jsonl) — 40/40 matched cycle triage records (SHA-256: `0762ba0631b56baf2bb95eca4c3753c2b3e5a80df0322d77e45e4866138396b3`)
- [`runs/daemon-redacted.jsonl`](./runs/daemon-redacted.jsonl) — 40 cycles + 40 heartbeats scheduler log (SHA-256: `fe07c945bc0b6d806c5b9bbea2f0d588c0a6195cc59f897e83a66e75c2f3416e`)

## AI Coding Tools Disclosure

- **Primary coding agent**: **Sonar Tirion CLI (`0.5.0.983+a793bae22837`)** authored all application, workflow, test, fixture, and initial configuration/documentation files (`src/`, `test/`, `fixtures/`, `package.json`, `sonar-project.properties`, initial `README.md`) in commit `ebcdf18`, saving `1,199,225` input tokens (`-21.33%`) for `$0.061` total build spend on `deepseek-v4-flash`.
- **Supplementary tooling**: `package-lock.json` was generated via `npm install --package-lock-only` (commit `3bbc1ef`) to resolve SonarCloud `text:S8564`; an external Node helper script redacted local path prefixes and computed SHA-256 checksums for the `runs/` shift logs; AI orchestration assistance (Antigravity) was used only for read-only verification, submission packaging, and documentation updates — no `.mjs` application code was authored outside Sonar Tirion.

## Zero-PII

Authored by **Kestrel DevTools** only. No personal paths, credentials, or API keys are stored in the repository; `NIGHTWATCH_LIVE` and `DEEPSEEK_API_KEY` are read from the environment at runtime and never logged.

## License

Apache-2.0 — Copyright 2026 Kestrel DevTools. See [LICENSE](./LICENSE).
