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
```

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
- **Sonar Tirion + SonarQube Cloud**: built with SonarQube-friendly modular ESM (`src/*.mjs`), configured by `sonar-project.properties` for `sonar.projectKey=kestrel-nightwatch`, and intended to be scanned through Sonar Tirion / SonarQube Cloud during the hackathon.

## Zero-PII

Authored by **Kestrel DevTools** only. No personal paths, credentials, or API keys are stored in the repository; `NIGHTWATCH_LIVE` and `DEEPSEEK_API_KEY` are read from the environment at runtime and never logged.

## License

Apache-2.0 — Copyright 2026 Kestrel DevTools. See [LICENSE](./LICENSE).
