# Debt Collectors

[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=PranavAga_debt-collectors&metric=alert_status)](https://sonarcloud.io/project/overview?id=PranavAga_debt-collectors)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=PranavAga_debt-collectors&metric=coverage)](https://sonarcloud.io/project/overview?id=PranavAga_debt-collectors)

An [Omega](https://github.com/future-agi/omega) crew that pays down [SonarQube](https://sonarcloud.io) tech debt overnight. It picks safe SonarQube issues, has [Tirion](https://www.tirioncode.com/) fix each one in its own worktree, checks the fix locally, opens a PR, and merges only when the SonarQube quality gate passes on that PR. In the morning it writes a "collection notice": the debt it recovered, the fixes that failed and why, and the issues it chose not to touch.

Built for the [WeMakeDevs Night Shift](https://www.wemakedevs.org/hackathons/nightshift) hackathon. The crew works on [PranavAga/prl-citizen-frontend](https://github.com/PranavAga/prl-citizen-frontend), a plain copy of [hmcts/prl-citizen-frontend](https://github.com/hmcts/prl-citizen-frontend) (MIT, 32k lines of TypeScript, 626 jest suites), and its [SonarQube project](https://sonarcloud.io/project/overview?id=PranavAga_prl-citizen-frontend).

## The qualifying night (22 → 23 Dec)

| | |
|---|---|
| Run | 22:27 – 06:27 IST, **8 h 0 min**, one process, 0 restarts, stopped by itself (`--max-hours 8`) |
| Work | last merge at 06:14 IST, **7 h 47 min** after `crew started` |
| PRs merged | **23** ([#83](https://github.com/PranavAga/prl-citizen-frontend/pull/83)–[#105](https://github.com/PranavAga/prl-citizen-frontend/pull/105)): 11 on the first attempt, 12 on the retry |
| Debt recovered | **1 h 13 min** (`sqale_index` 618 → 545 min), code smells 137 → 114, coverage 96.9% unchanged, gate OK |
| Didn't merge | 6 abandoned, 9 skipped by triage, 1 circuit-breaker pause (23:32–00:02) |

Log: [`runs/2026-12-22/run.log`](runs/2026-12-22/run.log) (also as [`run.jsonl`](runs/2026-12-22/run.jsonl)). Report: [`runs/2026-12-22/MORNING_REPORT.md`](runs/2026-12-22/MORNING_REPORT.md). Log times are UTC; add 5:30 for IST.

## How it works

```mermaid
flowchart LR
  SQ[(SonarQube<br/>open issues)] --> Scout
  Scout -- safe job --> Fixer["Fixer<br/>(Tirion)"]
  Fixer -- diff --> Gatekeeper
  Gatekeeper -- "error lines<br/>(1 retry)" --> Fixer
  Gatekeeper -- checks pass --> Skeptic
  Skeptic -- allow --> PR["PR: CI +<br/>SonarQube gate"]
  PR -- gate OK --> Merge --> Watch["master watch"]
  Merge --> Clerk["Clerk<br/>Morning Report"]
```

| Agent | Brain | Job |
|---|---|---|
| **Scout** | rules, then the local model | Every 15 min, reads open issues from SonarQube. Keeps only [allowlisted rules](config/night.config.json) in files with a sibling `*.test.ts`, never tried before, and with no other open job on the same file. The model triages each with schema-forced JSON (`SAFE`/`SKIP`, estimated lines). Plain `parseInt` fixes are SAFE by rule, with no model call. |
| **Fixer** | **Tirion** | Runs `tirion --mode build` headless in the job's worktree, with a [rule-specific prompt](prompts/rules/), two tools (`read_slice`, `apply_patch`), a 15-request cap and a 900 s timeout. Then runs the target's prettier on that one file. Tirion's environment has no GitHub or SonarQube token. |
| **Gatekeeper** | plain code | Ignores Tirion's exit code and reads the diff. Checks, cheapest first: only the target file changed, ≤ 19 added lines, the diff matches Tirion's own beyond whitespace, ESLint, `tsc`, the related jest suites (failed suites rerun once to spot flaky ones), per-rule counts for the file didn't go up, and the issue's line no longer reports the rule. Then pushes, opens the PR and waits for CI and the SonarQube PR gate: OK with 0 new issues. A failure goes back to the Fixer once, as a fresh Tirion session given only the error lines. |
| **Skeptic** | local model | Reads the diff and answers one question: does this change behaviour beyond fixing the issue? It can block a merge, never approve one. Invalid answer or timeout = block. |
| **Clerk** | code + local model | Writes the Morning Report. Code computes every number; the model writes prose with placeholders only, and any paragraph that contains a digit or number word is replaced by a code-written sentence. |

Alongside, a **`master` watch** runs: merges don't wait for the 13-minute full suite, but every green `master` run marks the merges it covers as verified. A red `master` stops merging for the rest of the night and switches the crew to `label-only`.

**Nothing merges without SonarQube.** Branch protection on the target's `master` requires `ci` and `SonarCloud Code Analysis`, admins included, so the crew can't skip the gate even if it wanted to.

### Omega pieces

| What | Omega API | Cookbook |
|---|---|---|
| Job queue with leases, retries, dead letters | `createWorkQueue` on SQLite | [43](https://github.com/future-agi/omega/tree/main/examples/cookbook/43-fair-work-queue) |
| Job steps with checkpoints and a durable tool journal | `AgentWorkflowRunner`, `defineWorkflow` | [39](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow) |
| Fix → certify → one retry, with the Skeptic as a deny-only gate | `runVerifiedTaskTree` | [50](https://github.com/future-agi/omega/tree/main/examples/cookbook/50-verified-task-tree-with-reviewer) |
| Tirion as a supervised worker | `CommandSubagentRunner`, `LocalSandbox({ inheritEnv: false })` | [52](https://github.com/future-agi/omega/tree/main/examples/cookbook/52-supervise-cli-subagents) |
| Scout, Skeptic and Clerk calls | `chatCompletionsModel` (any OpenAI-compatible `/v1`) | |

Packages: `@future-agi/omega-core` and `@future-agi/omega-sdk`, pinned to 1.5.0.

## Durable state and the pull-the-plug test

Each SonarQube issue is one job, and every step is a checkpoint:

```
TRIAGED → WORKTREE_READY → FIXING → FIXED → TESTED → REVIEWED → PUSHED → PR_OPEN → SONAR_PENDING → GATE_PASSED → MERGED
   ↘ SKIPPED(reason)       ↘ ABANDONED(reason)       ↘ LOCAL_DONE (local mode)       ↘ LABELLED (label-only mode)
```

Every step checks whether its work is already done before acting:

- **Claim:** a 5-minute Omega lease, renewed every minute. A crew lock (PID and start time) lets a restart reclaim a dead crew's leases at once instead of waiting.
- **Worktree:** fixed path and branch per job, reused if present; a stale `index.lock` left by a kill is removed.
- **Fix:** `--session-id fix-<issue>-a<N> --resume-existing`, so a restart reopens the same Tirion session. A job killed at `FIXED` re-runs the checks, not Tirion.
- **Push / PR / merge:** the push compares remote SHAs, the PR is looked up by head branch before one is created, and a merge checks the PR's state first. No duplicate PRs, no double merges.
- **Night:** a restart continues the unfinished night in the same `runs/<date>/` folder and logs the crash.

`.night/` (gitignored) holds the Omega stores: `queue.sqlite`, `checkpoints.sqlite`, `journal.sqlite` and the job store `jobs.sqlite`.

[`scripts/plug-test.ps1`](scripts/plug-test.ps1) runs the test end to end: it starts the crew in `local` mode, waits until a job is in `FIXING` (with `-Fixer tirion`, until Tirion has made a model request), kills the whole process tree with `taskkill /T /F`, starts it again, and checks that:

- the log shows the crash and `resume <job> at FIXING`
- the job reaches `LOCAL_DONE` exactly once and no finished job runs again
- there's no `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` warning, and nothing was pushed
- with `-Fixer tirion`, the restart reopened the same Tirion session id

It prints `PLUG TEST: PASS` or `PLUG TEST: FAIL <reason>`. It uses its own scratch state (`.night/plug-test`, `../wt-plug`, `plug/*` branches), so it never touches a real night's state.

## Run it

Developed and run on Windows 10 (worktrees share `node_modules` through a `mklink /J` junction; the plug test is Windows PowerShell 5.1).

### Prerequisites

- Node ≥ 22.18 (we use 26, see [`.nvmrc`](.nvmrc)); it runs the `.ts` files directly, no build step
- [Tirion](https://www.tirioncode.com/) 0.5.0 on `PATH`
- [Ollama](https://ollama.com) with `qwen3.5:9b-q4_K_M`, or any OpenAI-compatible endpoint set under `model` in [`config/night.config.json`](config/night.config.json)

```powershell
ollama pull qwen3.5:9b-q4_K_M
setx OLLAMA_CONTEXT_LENGTH 24576   # must equal tirion.numCtx in the config, or Ollama reloads the model between Omega and Tirion
setx OLLAMA_NUM_PARALLEL 1
setx OLLAMA_MAX_LOADED_MODELS 1
# quit Ollama from the tray and start it again so it picks these up
```

The crew sets Tirion's provider, model and context on each Tirion process itself, so no Tirion settings are needed.

### Local mode (for judges, no tokens)

`local` is the default mode. It reads issues from the target's public SonarQube project (no token needed), makes the worktree, runs Tirion and every local check, and stops at `LOCAL_DONE` before pushing. Nothing is written to GitHub.

```powershell
mkdir night-shift; cd night-shift
git clone https://github.com/PranavAga/debt-collectors
git clone -c core.autocrlf=false https://github.com/PranavAga/prl-citizen-frontend target   # LF, or prettier fails on every file

cd target
$env:HUSKY = "0"; node .yarn/releases/yarn-4.6.0.cjs install --immutable   # the repo ships Yarn 4.6
cd ..\debt-collectors
npm ci

npm run night -- --once                                                  # one pass in local mode
powershell -ExecutionPolicy Bypass -File scripts\plug-test.ps1            # plug test with the stub Fixer (no model)
powershell -ExecutionPolicy Bypass -File scripts\plug-test.ps1 -Fixer tirion   # plug test with real Tirion (Ollama warm)
```

On a fresh clone (checked 23 Dec): the target clone takes about 10 s, its install about 2 min and `npm ci` about 20 s. `--once` runs two jobs and stops after about 17 min. The first job's jest step takes up to 8 min because jest's cache is cold; later jobs take 1–3 min. A heartbeat line every 5 minutes shows it's still alive. Each plug test takes 5–6 min. Each job leaves its worktree (`../wt/<n>`) and its local `night/<issue>` branch for you to inspect.

The paths to `target` and the worktree folder (`../wt`) come from the config, so other layouts work.

To pull the plug by hand instead: start `npm run night`, watch the log in a second window, close the crew's window while a job is in `FIXING`, start it again.

```powershell
Get-Content runs\<date>\run.log -Wait -Tail 20 -Encoding UTF8
```

### Merge mode (how the nights ran)

Needs `gh auth login` with push rights to the target and a `SONAR_TOKEN` in the environment.

```powershell
npm run night -- --mode merge --max-prs 100 --max-hours 8
```

| Option | |
|---|---|
| `--mode local \| label-only \| merge` | stop before pushing / open PRs labelled `ready-for-morning` / merge when the gate passes |
| `--max-prs <n>`, `--max-hours <h>` | caps for this start; at the time limit it takes no new job, lets the jobs in flight finish and stops |
| `--fixer stub` | a fake Fixer for `local` mode, no model needed |
| `--once`, `--scout-only`, `--config <path>` | one pass / triage only / another config |
| `New-Item .night\STOP` | kill switch: finish the current step, then park |

Morning Report: `npm run report -- --date 2026-12-22` (`--no-model` for code-written sentences only, `--refresh` to re-read SonarQube's measures).

### Tests

```powershell
npm run typecheck
npm test            # vitest with v8 coverage → coverage/lcov.info
```

746 tests in 36 files, about 20 s; no test touches the network, git, GitHub, SonarQube, Tirion or a model. Run them from a path that starts with an upper-case drive letter (`C:\…`): from a lower-case `c:\…` path Vitest loads twice and every file fails with "failed to find the current suite". CI runs typecheck, tests and the SonarQube scan on every push ([workflow](.github/workflows/ci.yml)); the gate is green on `main` with 0 open issues and 96.5% coverage on [SonarQube Cloud](https://sonarcloud.io/project/overview?id=PranavAga_debt-collectors). About 8,100 lines in `src/` and 11,000 in `test/`.

## Every run

| Run | Length | Merged | Debt | Log | Notes |
|---|---|---|---|---|---|
| Bake-off, 18 Dec | by hand | 4 (#1–#4) | 967 → 950 min | [`bakeoff.md`](runs/bakeoff.md) | picked the model and the allowlist; 4 of 5 rules kept |
| Trial, 20 Dec (day) | 3 h 47 min | 10 (#6–#15) | 948 → 911 | [`2026-12-20-trial/`](runs/2026-12-20-trial/) | found the Tirion prompt-path bug and made-up report prose |
| Night 1, 20 → 21 Dec | 9 h 6 min | 33 | 911 → 758 (2 h 33 min) | [`2026-12-20/`](runs/2026-12-20/) | PR cap of 35 reached after 5 h 12 min; heartbeats only after that |
| Night 2, 21 → 22 Dec | 2 h 50 + 2 h 56 min | 22 (#51–#72) | – | [`2026-12-21/`](runs/2026-12-21/) | blue screen, then a power cut; see below |
| **Night 3, 22 → 23 Dec** | **8 h 0 min** | **23** | **618 → 545 (1 h 13 min)** | [`2026-12-22/`](runs/2026-12-22/) | the qualifying run |

PRs merged by hand after a night (#40, #41, #73–#82) aren't counted in these figures.

## What went wrong

### An unplanned pull-the-plug (night 2)

At 01:22 IST Windows crashed with bugcheck `0x116` (`VIDEO_TDR_FAILURE`, the NVIDIA driver) while Ollama had the GPU. Two jobs were in flight. When the crew was started again at 07:31, with no clean-up in between, [the log](runs/2026-12-21/run.log) shows:

```
02:01:10Z crew   crash    previous crew (pid 24488) died without a clean stop
02:01:10Z crew   resume   continuing the unfinished night 2026-12-21
02:01:10Z ledger reclaim  2 stale lease(s) returned to the queue
02:01:12Z crew   resume   resume AaKJwvnD0ocfwyPNllPg at FIXED
02:01:12Z job    recertify  attempt 1 was fixed before the restart; running its checks again
02:01:12Z crew   resume   resume AaKJ6gEQxaliKM4HeQgu at WORKTREE_READY
02:04:50Z job    PR_OPEN  opened PR #72
02:08:28Z job    MERGED   PR #72 merged (squash)
```

The job killed at `FIXED` was not sent back to Tirion: its checks ran again, it passed, and it merged as [#72](https://github.com/PranavAga/prl-citizen-frontend/pull/72). The other picked up at its fix step; both of its attempts failed (Tirion exit 1) and it was abandoned, as it should be.

The rest of that night didn't qualify either. #72's `master` run failed in the SonarQube scan step on a dropped connection (every test passed). The crew read that as a red `master` and, by design, stopped merging and labelled 9 PRs for the morning. Then the mains power went; the laptop ran on battery for 1 h 40 min and slept. On waking it saw its 8 hours were up, finished its last job and stopped itself. The labelled PRs were merged by hand after checking.

### Two fixes aimed at the wrong target (#61, #104)

Twice Tirion fixed a neighbouring violation of the same rule instead of the issue's own, and the crew merged it:

- [#61](https://github.com/PranavAga/prl-citizen-frontend/pull/61) (`no-else-return`, `src/main/steps/c100-rebuild/utils.ts`): the issue is the outer `else` (now line 51); Tirion removed the inner one.
- [#104](https://github.com/PranavAga/prl-citizen-frontend/pull/104) (`prefer-template`, `check-your-answers/mainUtil.ts`): the issue is the outer `'<ul>' + … + '</ul>'` from line 980; Tirion converted the inner `'<li …>' + … + '</li>'` on line 982.

Both are correct changes: the debt went down and the gate passed. But the issues stay open on `master`, and the Gatekeeper's line check passed both. The `master` watch caught it after the merge, and the Morning Report lists #104 under "What I need from you" ("verified on master, but SonarQube still shows the issue open"). The fix we'd make next: match the issue by its SonarQube text range, not just its line, and re-queue an issue that stays open after a verified merge.

### Smaller things, from the qualifying night

- **Closures:** the report says 21 issues closed. #105 merged 13 minutes before the stop, so no green `master` run covered it while the crew ran; checked by hand since (green at `fdce166`, issue closed). With #104 open, that's 22 of 23.
- **Breaker trip:** 3 abandoned jobs in a row paused the crew for 30 minutes, so nothing merged 22:55–00:25.
- **Abandoned:** 2 changed nothing, 2 Tirion exit 1, 1 left a bare `parseInt` on the issue's line, 1 differed from Tirion's own diff beyond whitespace. Every one was caught before a PR.
- **Triage:** 8 of 9 skips were model answers that didn't match the JSON schema (the ones in the log put `SKIP` inside the reason text). A bad answer becomes a skip, never a fix.
- **Flaky suite:** `AddressLookupPostController.test.ts` failed and then passed on the rerun in 3 jobs.

Earlier nights found and fixed bigger problems: Tirion changing nothing because the `@file` prompt showed it a host path (fixed by sending the prompt on stdin), report prose that invented facts (fixed with placeholders), and a report that counted another night's jobs (fixed by reading each night's own log).

## Models

| | Model | Where |
|---|---|---|
| **Built the crew** (Tirion plan session) | Claude Opus 5.5 | Tirion's `claude_code` provider (Claude Pro) |
| **Built the crew** (Tirion build sessions M1–M9, most fixes) | Claude Sonnet 5.5 | same |
| **Built the crew** (two small fix sessions) | Claude Haiku 5.5 | same |
| **Runs the crew**: Scout, Skeptic, Clerk and Tirion as the Fixer | `qwen3.5:9b-q4_K_M`, thinking off | Ollama on the laptop (RTX 3050, 4 GB), 24k context, $0 a night |

One local model for every role means no model swaps all night. The 9b was picked in the [bake-off](runs/bakeoff.md); `qwen2.5-coder` failed tool calling through Ollama, and thinking mode was ~30× slower for the same triage answer. Every Tirion session, with its model, events and commit, is in [`docs/tirion/`](docs/tirion/README.md).

**Other AI tools:** Claude Code (Claude Opus/Sonnet) as a coding assistant and for reviewing Tirion's sessions; it wrote no crew code.

## Repo layout

```
src/              the crew: crew.ts (loop), scout.ts, fixer.ts + tirion.ts, gatekeeper.ts, skeptic.ts,
                  publish.ts + merge.ts + master-watch.ts, clerk.ts + report-*.ts, jobs.ts, ledger.ts
test/             vitest; no test touches the network, git, GitHub, SonarQube, Tirion or a model
prompts/rules/    one Tirion prompt per allowlisted rule
config/           night.config.json
scripts/          plug-test.ps1, live-check.ts (read-only check against live SonarQube and GitHub)
runs/             run logs, Tirion result files, failed diffs and Morning Reports, one folder per night
docs/tirion/      Tirion's plan and the build-session record
```
