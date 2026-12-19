<!--
Record of the Tirion plan session that planned this repo's code.
Session: sess_9811d09ef7cfe3b8 · mode: plan · provider: claude_code · model: claude-opus-5-5 · 19 Dec 2026.
Tirion's plan is reproduced unchanged below. Review amendments are at the end, under "Amendments (review, 19 Dec)"; where an amendment disagrees with the plan, the amendment wins.
The brief it refers to (`.night/brief.md`) is a private planning file and is not committed.
-->

# Debt Collectors: milestone plan

## Objective
Build the overnight crew described in `.night/brief.md` (Scout → Fixer/Tirion → Gatekeeper → Skeptic → Clerk) in this repo, one milestone per build session. Each milestone leaves `npm run typecheck`, `npm test` (≥ 80% coverage) and the SonarQube gate green on `main`.

## What I checked
- `src/` and `test/` hold only `.gitkeep`. `prompts/rules/*.md` exist (5 templates, including the dropped `no-useless-assignment`). `runs/bakeoff*` exist. There is no `config/` or `scripts/` folder yet.
- Node v26.15.1 matches `.nvmrc`. `ci.yml` runs `npm ci`, `npm test`, then the Sonar scan; it has no typecheck step.
- Omega 1.5.0 exports every API the brief names, including `toolJournalSource`, `scriptedModel` and `liveOrScripted` (in `testing`).
- `WorkQueue` (`dist/harness-os/process-queue/`) also has `renewLease`, `defer`, `expireLeases({ now })` and `refresh`. Its comments say:
  - `maxAttempts` dead-letters when attempts **>** maxAttempts (strict).
  - A dead or failed item **releases its idempotency key**, so enqueuing it again starts a new lineage.
  - The default lease lasts 30 s, and a holder renews it or loses it.

## Problems in the brief (fix before building)
1. **A restart can't resume right away.** A job killed mid-`FIXING` keeps its lease until `leaseVisibilityMs` runs out: 30 minutes as written. The plug test would sit idle all that time. **Fix:** use a short lease (5 min) renewed by the heartbeat timer (`renewLease`), plus a single-instance lock (`.night/crew.lock` holding the PID). At boot, if the PID in the lock is dead, call `queue.expireLeases({ now: now + leaseVisibilityMs })` to reclaim our own stale leases at once.
2. **`maxAttempts: 2` mixes up crashes and fix attempts.** Every lease, including the one the plug test reclaims, uses up a queue attempt, so two crashes would dead-letter a job that never had a bad fix. **Fix:** set queue `maxAttempts` to something like 6, meaning "crash budget". Keep the fix-attempt counter (≤ 2) in our own job store.
3. **Rescans would retry abandoned issues.** Because a dead item frees its key, the next rescan would re-enqueue an ABANDONED issue. "Not already attempted" must be checked against our own job store, not left to queue dedup.
4. **The queue can't hold job state.** Its payload is fixed at enqueue time, but the job needs its state, attempt number, base SHA, PR number, reasons, flaky suites and timings. Add a small job store, `.night/jobs.sqlite`, on built-in `node:sqlite` (no new dependency). The workflow checkpoint stays as the record of how far the workflow got; the job store is what the report and Scout read.
5. **"One retry" happens in two places.** `runVerifiedTaskTree` retries only on a local `certify` failure. A failure in SonarQube or CI happens after the tree has finished. Use one durable counter for the whole job: a remote failure with attempt 1 used re-enters the fix stage with attempt 2, on the same branch and PR, pushed with `--force-with-lease`. The tree's `maxAttemptsPerNode` is 2 for a first try and 1 when re-entering. Write the attempt number to the job store **before** starting Tirion, so a restart resumes `aN`, not `a1`.
6. **Exit 75 must not count as an attempt.** `solve` has to loop on exit 75 itself (back off about 2 min, rerun the same session) so the tree never sees it as a failure. Exit 130 also resumes the same session.
7. **"Reset to the branch base" needs a stored SHA.** Record the `origin/master` SHA at `WORKTREE_READY`, and reset to it.
8. **Pipelining needs locks.** The Fixer and local checks run in one slot (a Fixer lock), the PR/Sonar wait runs in another, merges take a merge lock, and model calls take a model lock. At most 2 job workflows run at once.
9. **S7773 issues on `isNaN`/`isFinite` should be filtered by code.** Scout drops them on the message text, so the model never triages them.
10. **Local mode has no `MERGED` state.** Add a terminal state `LOCAL_DONE` (passed the local checks, stopped before push) so the plug test has a "finished work" state to check against.
11. **Runs that cross midnight.** `runs/<date>` uses the night's start date, stored in `.night/night.json`, not the current date.
12. **Coverage of the entry point.** `src/main.ts` must stay a few lines that call `startCrew(deps)`; all wiring is tested through injected fakes. `scripts/*.ps1` is not TypeScript, so it doesn't count toward coverage.
13. **Small gaps:**
    - Define the circuit breaker's "failure" as a job ending ABANDONED. SKIPs and exit 75 don't count.
    - After a rebase for a merge conflict, rerun the local checks before pushing.
    - Give the Skeptic a fixed rule for a deny: if its JSON is invalid or the call times out, block (the deny-only gate fails closed).
    - Say that `runs/<date>/` artefacts are committed by hand or by a final crew step. I suggest by hand.

## Changes to the suggested milestones, and why
The brief's M2 (three clients) and M3 (Scout + workflow + Gatekeeper + plug test) are each well over a few hundred lines. I split them, giving 9 milestones. The plug test still comes as early as possible (M5), before the real Fixer and before any GitHub work.

## Shared conventions (every milestone)
- Every external effect goes through an injected port:
  - `CommandRunner = (cmd, args, { cwd, env, timeoutMs }) => Promise<{ code, stdout, stderr }>`, built on `execFile`.
  - `fetch` for HTTP.
  - `Clock = { now(): number; sleep(ms): Promise<void> }`.
- Tests use fakes: `test/helpers/fakeRunner.ts`, `fakeFetch.ts`, `fakeClock.ts`, and temporary directories for SQLite and files.
- Types are `type` aliases or interfaces, and union string literals replace enums. Functions stay small, and every promise is awaited or handled.

## Milestones

### M1: Foundation
**Files**
- `config/night.config.json`
- `src/config.ts`: `NightConfig`, `loadConfig(path, overrides)`, `parseArgs(argv)`. Validation lists every bad field.
- `src/log.ts`: `createLogger({ dir, clock })` → `{ event(agent, job, step, msg, data?), heartbeat(), close() }`. Writes `run.log` (`time · agent · job · step · message`) and `run.jsonl`.
- `src/state.ts`:
  - `JobState` union (all states from §4 plus `LOCAL_DONE`); `Job`; `TERMINAL_STATES`; `canTransition(from, to)`.
  - `openJobStore(path)` → `{ upsert, get, setState, list, byFile, attemptedKeys }`.
- `src/ledger.ts`: `openLedger({ dir, clock, leaseMs })` wraps `createWorkQueue` plus the SQLite event store → `{ enqueue, lease, renew, complete, abandon, reclaimStale }`.
- `src/safety.ts`:
  - `stopRequested(nightDir)`.
  - `createBreaker({ threshold: 3, pauseMs, clock })` → `{ record(ok), pausedUntil() }`.
  - `acquireCrewLock(nightDir, pid, isAlive)` → `{ previousDied }`.
- `src/crew.ts`: a skeleton `startCrew(deps)`. Loop: STOP check, breaker, heartbeat every 5 min, the 30-min rescan timer (a no-op for now); start, stop and crash are logged.
- `src/main.ts`; `package.json` script `"night": "node src/main.ts"`; `ci.yml` gets `npm run typecheck` before `npm test`.

**Tests**
- `config.test.ts`: valid, missing and invalid fields; CLI `--mode` overrides.
- `log.test.ts`: line formats.
- `state.test.ts`: transitions; the store survives reopening.
- `ledger.test.ts`:
  - Dedup; reopen replays the log.
  - `reclaimStale` returns a dead worker's job at once.
  - A late `complete` is refused.
  - A crash doesn't use up a fix attempt.
- `safety.test.ts`: the STOP file; the breaker trips after 3 failures and resets after the pause; the lock.
- `crew.test.ts`: STOP parks the loop; the heartbeat fires.

**Done when:** `npm run typecheck`, `npm test` pass at ≥ 80%; `npm run night -- --mode local --once` logs start and stop lines into `runs/<date>/run.log` and exits 0; CI and the gate are green on `main`.

### M2: Process runner + git/worktree
**Files**
- `src/proc.ts`: `CommandRunner`, `execRunner()` (`execFile`, argument arrays, `cwd` always set, an env allowlist).
- `src/git.ts`:
  - `ensureWorktree({ targetDir, worktreeDir, jobNumber, branch, baseRef })` → `{ path, baseSha, reused }`.
  - `ensureJunction(path, targetNodeModules)`, built on `cmd /c mklink /J`.
  - `resetTo(path, sha)`; `diff(path, { ignoreWhitespace })`; `changedFiles(path)`; `changedLineCount(path)`.
  - `removeWorktree(...)`: `rmdir` the junction first, then `git worktree remove`; a no-op if already done.
  - `remoteBranchSha(...)` via `ls-remote`; `commitAll`.

**Tests** (`git.test.ts`, fake runner)
- Every function issues the exact argument arrays, with `cwd` set and never inside a worktree.
- The reuse and no-op paths.
- Cleanup removes the junction before the worktree.
- One opt-in integration test against a temporary git repo, using only local git with no remote. It is skipped on CI if git is missing.

**Done when:** the common done items, and `ensureWorktree` run twice on a temporary repo returns `reused: true`.

### M3: SonarQube + GitHub clients
**Files**
- `src/sonar.ts`: `createSonar({ fetch, host, org, project, token? })` → `{ openIssues(rules), issue(key), prGate(pr), prNewIssues(pr), measures(keys, branch?), ruleName(key) }`. It sends `issueStatuses=OPEN,CONFIRMED`, handles paging, adds `Bearer` only when a token is present, and uses no `facets` filter.
- `src/github.ts`: `createGitHub({ run, repo })` → `{ findOrCreatePr(branch, title, body), prChecks(pr), prState(pr), merge(pr), label(pr, name), masterRuns() }`.
  - Every call passes `--repo PranavAga/prl-citizen-frontend`.
  - `gh auth token` is read fresh for each call and goes only into that `gh` child's env.
  - `merge` refuses a PR whose base repo isn't the target.

**Tests**
- `sonar.test.ts`: query strings, paging, with and without a token, and the error paths.
- `github.test.ts`:
  - Find before create, so never a duplicate.
  - The token is read on every call, never cached.
  - `merge` refuses a foreign base repo.
  - Every argument list contains `--repo`.

**Done when:** the common done items, and the tests show no network access (fake `fetch` and runner only).

### M4: Scout
**Files**
- `src/models.ts`: `createLocalProvider(config)` (`chatCompletionsModel`, `id: "local"`, `reasoningEffort: "none"`, `timeoutMs` ≥ 900 000); `withModelLock`; `askJson(agentSpec, input, schema)` via `runAgent`, with `maxTurns: 1`.
- `src/scout.ts`:
  - `hardFilter(issue, ctx)` → `{ ok } | { skip: reason }`. The checks: the allowlist; a sibling test file; protected paths; already attempted (from the job store); an open job on the same file; S7773 with `isNaN`/`isFinite`.
  - `triage(issue, snippet)` → `{ verdict, reason, est_lines }`, with a forced schema.
  - `scan(deps)` enqueues SAFE issues (idempotency key = the issue key) and records SKIPs.
  - `snippet(file, line, radius)`.
- Wire the 30-min rescan into `crew.ts`.

**Tests** (`scout.test.ts`, `models.test.ts`)
- Each filter branch.
- Triage with `scriptedModel` (SAFE, SKIP, malformed output gives a SKIP).
- A rescan never duplicates a job or revives an abandoned one.
- S9383/S2699 are recorded as "refused".

**Done when:** the common done items, and `npm run night -- --mode local --scout-only` against live SonarQube (public, no token) and local Ollama lists queued and skipped issues in `run.log`. This is a manual check, not in CI.

### M5: Job workflow + Gatekeeper local checks + stub Fixer + plug test
**Files**
- `src/workflow.ts`: `buildJobWorkflow(mode)` with `defineWorkflow`. Tool steps: `claim` → `worktree` (idempotent) → `fix` (idempotent) → `check` (idempotent) → (later milestones: push, PR, sonar, skeptic, merge) → `cleanup`.
- `src/runner.ts`:
  - `createJobRunner({ runtime, journalStore, checkpoints })`.
  - `requireToolJournal()` runs at startup; the start log line records `toolJournalSource(runner)`.
  - Journal `runId: job-<key>`.
  - Checkpoints go to `.night/checkpoints.sqlite`, awaited in `onEvent`.
  - `runOrResume(job)` resumes from the saved checkpoint.
  - `isIndeterminate(result)` detects "is started; its external effect is indeterminate".
- `src/gatekeeper.ts`: `localChecks({ wt, file, rule, before, run })` → `Certificate`, cheapest first:
  1. Only the target file changed, ≤ 40 lines.
  2. The whitespace-insensitive diff after prettier equals Tirion's raw diff.
  3. eslint.
  4. tsc.
  5. jest related tests; failed suites are rerun once and recorded as flaky.
  6. Rule counts for the file are not higher than before (`sonar-eslint-report.js`; the S7773 bare-call count).
  7. The target line no longer matches its rule.

  Also exports `errorLines(cert)` for the retry prompt.
- `src/fixer-stub.ts`: `stubFixer({ delayMs, patch })`. It takes the same interface as the real Fixer (`Fixer = (job, attempt, feedback?) => Promise<FixOutcome>`).
- `crew.ts` gains the job loop: 2 slots, the Fixer lock, `LOCAL_DONE` in local mode, and the breaker fed by ABANDONED jobs.
- `scripts/plug-test.ps1`:
  1. Start `npm run night -- --mode local --fixer stub`.
  2. Poll `run.jsonl` for `FIXING`.
  3. `taskkill /T /F /PID`, then restart.
  4. Check that the same job logs `resume … FIXING`, that no `LOCAL_DONE`/`MERGED` job appears twice, that no duplicate PR exists, and that there is no `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`.
  5. Print `PLUG TEST: PASS` with the matching log lines, or `FAIL` with the reason and exit 1.

**Tests**
- `workflow.test.ts`: run, then a simulated kill (a new runner on the same SQLite files) and resume, which starts at `nextNodeIds`. An idempotent tool reruns; a finished tool is replayed.
- `gatekeeper.test.ts`: every check passes and fails in order (fake runner); a flaky rerun; the whitespace equivalence.
- `crew.test.ts`: the pipelined slots, and STOP mid-job.

**Done when:** the common done items, and `pwsh scripts/plug-test.ps1` prints `PLUG TEST: PASS` in local mode with the stub Fixer.

### M6: The real Fixer
**Files**
- `src/prompt.ts`: `fillTemplate(template, { file, line, message, snippet })` (fails on any unfilled `{{…}}`); `retryPrompt(template, errorLines)`; `writeJobPrompt(nightDir, key, n)`.
- `src/tirion.ts`:
  - `tirionArgs(job, n, paths)`: the exact argument list from §5, with absolute paths.
  - `resolveTirionExe(config, env)`.
  - `runTirion(...)` via `createShellSubagentProfile`, `LocalSandbox({ root: wt, inheritEnv: false })` and `CommandSubagentRunner`. Only the 3 env vars from config go in; tests assert no `GH_TOKEN`, `GITHUB_TOKEN` or `SONAR_TOKEN`.
  - `classifyExit(code)` → `done | failed | backoff | resume`.
- `src/fixer.ts`: `createFixer(deps)`, the real `Fixer`: Tirion, then capture the raw diff, then prettier on the one file. `fixWithRetry(job)` uses `runVerifiedTaskTree` (`solve` = the Fixer, `certify` = `localChecks`). The attempt number is saved before each attempt; the worktree is reset to `baseSha` before attempt 2.

**Tests**
- `prompt.test.ts`; `tirion.test.ts`: the argument list, env, exe lookup, exit classes.
- `fixer.test.ts`:
  - The 75 back-off loop doesn't count as an attempt.
  - Attempt 2 gets only the error lines, never the old diff.
  - After a resume, the attempt number comes from the store.

**Done when:** the common done items; `plug-test.ps1 -Fixer tirion` prints `PLUG TEST: PASS`, killed during a real `FIXING`; and the log shows the same `--session-id fix-<key>-a<N>` reused.

### M7: PR → SonarQube
**Files**
- `src/publish.ts`:
  - The `push` step: not idempotent, so it is journaled. Same commit = no-op; `--force-with-lease` only on `night/*`.
  - The `pr` step: idempotent find-or-create.
  - The `sonar` step: idempotent polling of CI plus the PR gate, with clock-based back-off.
  - `passCondition(...)` (§6).
  - `label-only` mode adds `ready-for-morning`.
  - `resolveIndeterminate("push")` compares `ls-remote` with the local HEAD, then marks the step done or reruns it.
- A remote failure re-enters `fixWithRetry` when attempt 1 is used, otherwise the job is ABANDONED with SonarQube's real complaint.

**Tests** (`publish.test.ts`)
- Each pass-condition branch.
- A refused resume of push, both remote-matches and remote-differs.
- A remote failure with one attempt left starts a retry, with no retry after that.
- The per-night PR cap.

**Done when:** the common done items, and one real issue in `label-only` mode ends at a labelled PR whose PR gate is OK.

### M8: Skeptic + merge + master watch
**Files**
- `src/skeptic.ts`: an organ (`mode: "gate"`, lineage `["skeptic"]`, so it differs from the Fixer's) that calls `askJson` with `{ changes_behaviour, reason }`. Invalid output or a timeout means deny. It runs inside one idempotent `skeptic` tool step and is also used as a hook on the task tree.
- `src/merge.ts`:
  - The `merge` step: journaled, under the merge lock. It checks the PR's merged state and base repo first.
  - On a conflict: rebase, rerun local checks, push, wait for SonarQube again.
  - `resolveIndeterminate("merge")` uses `gh pr view`.
  - A post-merge check that the issue is `CLOSED` on master gives `verified closed` / `pending`.
- `src/master-watch.ts`: `watchMaster({ github, store })`. Cancelled runs are ignored; a green run marks merges up to its SHA verified. A red run, or a red gate, switches the crew to `label-only` and records the failing run and every merge since the last green commit as suspects.

**Tests**
- `skeptic.test.ts`: allow, deny, malformed → deny; it can never approve.
- `merge.test.ts`: refuses a foreign base; already merged = no-op; indeterminate resume; the conflict path.
- `master-watch.test.ts`: green, cancelled, red → mode switch and suspects.

**Done when:** the common done items, and one real issue goes Scout → Tirion → Gatekeeper → SonarQube → Skeptic → merge unattended in `merge` mode. Then the first 6-hour run starts.

### M9: Clerk
**Files**
- `src/report-data.ts`: `buildReportData(jobs, logEvents, measuresBefore, measuresAfter)` computes every number: debt recovered, closed and merged counts, gate status, settled, in default (with the real complaint), refused (grouped by reason), incidents, suspects.
- `src/clerk.ts`: `writeMorningReport(data, model)`. The model writes only the prose; numbers and tables are rendered by code, and a test checks that every number in the output comes from `data`.
- `src/report-cli.ts` + `npm run report -- --date <d>`, runnable on its own against an earlier `runs/<date>`.

**Tests**
- `report-data.test.ts`: fixtures from a sample `run.jsonl`.
- `clerk.test.ts`: `scriptedModel`; the section order; the suspects section on top when present; the model's prose can't change a number.

**Done when:** the common done items, and `npm run report -- --date <first night>` writes `runs/<date>/MORNING_REPORT.md` with all six sections.

## Acceptance (whole project)
- `pwsh scripts/plug-test.ps1` passes with both the stub and the real Fixer.
- A 6-hour unattended run in `merge` mode leaves a morning report whose numbers match `jobs.sqlite` and SonarQube.
- `package.json` `version` is still `0.1.0`.
- Nothing imports `@omega/*`.

Carry out in: Build, because the milestones run in order and each depends on the one before.
---

## Amendments (review, 19 Dec)

Checked against the installed `@future-agi/omega-core` 1.5.0 and this machine. Where an amendment disagrees with the plan above, the amendment wins. The milestone each one first affects is in brackets.

1. **PowerShell 5.1, not `pwsh`** [M5]. PowerShell 7 isn't installed here, and a judge may not have it either. `scripts/plug-test.ps1` must run on Windows PowerShell 5.1: `powershell -ExecutionPolicy Bypass -File scripts\plug-test.ps1`. No `&&`/`||`, ternaries or `??`. Every "Done when" that says `pwsh` means this command.
2. **Lease renewal must not race the lease** [M1]. A 5-min lease renewed by the 5-min heartbeat can lapse between renewals. Renew held leases on their own timer every 60 s (config: `leaseRenewMs`), with `leaseVisibilityMs` = 5 min. The timer keeps running while a step awaits a child process such as Tirion.
3. **Each fix attempt is a fresh workflow run, never a resume of the previous attempt** [M5, M7]. The tool journal keys each step by run id, run lineage, workflow, node, superstep and attempt (`WorkflowToolNodeJournalSlot`, `workflow-tool-node-journal.d.ts`). A resume reuses the lineage stored in the checkpoint, so re-entering attempt 1's run for attempt 2 would **replay** attempt 1's journaled `push` and never push the new commit. So:
   - Journal `runId` and the checkpoint key are both `job-<key>-a<N>`.
   - Attempt 2 starts with `runner.run` (new lineage). Only a crash *within* an attempt uses `runner.resume`, from that attempt's checkpoint.
4. **The Skeptic runs in one place: the deny-only `gate` hook on `runVerifiedTaskTree`** [M8]. Not also as a separate `skeptic` tool step. It then judges the final diff before anything is pushed, which saves a CI and SonarQube round when it blocks. A deny abandons the job with the Skeptic's reason (no retry). Invalid JSON or a timeout still means deny.
5. **The stub Fixer is local-only** [M1]. Config validation refuses `--fixer stub` unless `--mode local`, so a stub patch can never be pushed.
6. **A restart continues the unfinished night** [M1]. `.night/night.json` holds `{ date, startedAt, endedAt? }`. At start: if a night exists with no `endedAt`, keep its date and `runs/<date>/` folder and log `resume`; otherwise start a new night. `endedAt` is written only on a clean stop (STOP file, `--once`, or an empty queue in a bounded run), never on a crash. So the plug test's restart writes to the same `run.log`, and the 6-hour log stays in one piece.
7. **Write order between the job store and the queue** [M1]. The job store is written first, then the queue is told (`complete` / `fail`). At boot, reconcile: a job that is terminal in the store but whose queue item is still leased or queued gets completed in the queue (or failed, for ABANDONED); never the other way round. Test it with a kill between the two writes.
8. **The crew lock survives PID reuse** [M1]. `.night/crew.lock` holds `{ pid, startedAt, token }`. The previous holder counts as dead if its PID isn't running *or* that process's start time differs from `startedAt`. Inject the process check (`isAlive(pid, startedAt)`) so the tests stay pure.
9. **An unfinished night expires** [M2, as an extra]. Amendment 6 continues any night without `endedAt`, however old, so a crashed Sunday run would make Monday's run log into Sunday's folder. Config `nightMaxMs` (default 16 h): a night without `endedAt` whose `startedAt` is older than that is not continued. A new night starts, and its first lines log `previous night <date> never stopped cleanly (started <time>)`. The old `night.json` is replaced.
10. **No push or merge without the Skeptic** [M8]. M1's transitions allow `TESTED → PUSHED` and `GATE_PASSED → MERGED`, so a bug could skip the review. Once the Skeptic exists, the only paths are `TESTED → REVIEWED | RETRY`, `REVIEWED → PUSHED | LOCAL_DONE | RETRY`, `GATE_PASSED → MERGED | LABELLED | RETRY` (plus `ABANDONED` from any live state). Until M8, local mode keeps `TESTED → LOCAL_DONE`.
11. **`LABELLED` is a terminal state** [M7]. In `label-only` mode a job whose PR passed the gate and got the `ready-for-morning` label ends `LABELLED`, so its queue item completes. It counts as a success for the circuit breaker and appears in the report next to `MERGED`.
12. **The plug test and the stop signal** [M5]. `run.log` and `run.jsonl` are UTF-8 without a BOM, and Windows PowerShell 5.1 misreads them unless told: `plug-test.ps1` reads them with `Get-Content -Encoding UTF8`. The crew's abort signal (Ctrl+C, SIGTERM, and the STOP file once a step ends) must reach the job loop through `CrewContext`, so a running Tirion can be cancelled (`SubagentSupervisor.cancel`).
13. **The Gatekeeper's scope check reads the diff against `baseSha`, not `git status`** [M5]. `changedFiles` (M2) reads `git status`, which is empty once the fix is committed, so a check rerun after a crash would pass "only the target file changed" trivially. Use `git diff --name-only <baseSha>` plus untracked files, and require the set to be **exactly** the target file: an empty set fails.
14. **A timeout kills the whole process tree** [M5]. `execFile`'s `timeout` kills only the direct child, so a timed-out jest leaves its workers running, and on Windows they hold files in the worktree and block its removal. On timeout the runner runs `taskkill /T /F /PID <pid>` (Windows) or kills the process group (elsewhere).
15. **`gh` uses its own stored login; the crew never handles a GitHub token** [M3]. Checked 19 Dec: `gh` run through M2's `execRunner` (stripped environment, fake `GH_TOKEN` in the parent) authenticates from its own store and the fake token doesn't reach it. So the GitHub client passes no token at all: `gh` reads its login fresh on every call, and no token ever enters the crew's memory or logs. This replaces "`gh auth token` read fresh and passed in the child's env".
16. **A SonarQube result counts only for the PR's current head commit** [M3, M7]. After a retry's force-push, the PR gate can still show the previous commit's analysis. `/api/project_pull_requests/list?project=…` gives each PR's analysed `commit.sha` and `analysisDate`; the gate is "pending" until that SHA equals the PR's `headRefOid`. A PR not yet analysed returns **404** ("… of pull request 'N' not found") from `/api/qualitygates/project_status`: that is pending, not a failure. The merge passes `--match-head-commit <sha>`, so GitHub merges exactly the commit that was checked.
17. **Fixes are capped at 19 added lines, because PR analyses have no coverage** [M4, M5, M7]. The target's PR CI runs jest without `--coverage`, so every PR's `new_coverage` is 0.0 (seen on PR #4, 19 Dec). The gate passes only because SonarQube skips the coverage condition on changes under 20 new lines. A 20–40-line fix would fail the PR gate on coverage, and "coverage 0%" is feedback Tirion can't act on. So:
   - Config `maxAddedLines: 19` replaces the 40-line cap everywhere.
   - **Scout [M4]:** a SAFE verdict whose `est_lines` is over `maxAddedLines` becomes a SKIP with reason `too-large`, so it's reported under "refused to touch".
   - **Gatekeeper [M5]:** count the added lines in `git diff --numstat <baseSha>` on the target file (a changed line counts once). That count is never smaller than SonarQube's new lines of code, so the cap is safe. Over the cap fails the local check, and the normal one retry applies.
   - **Remote gate [M7]:** a PR gate that fails on `new_coverage` and on no other condition is an **incident**, not fix feedback. The job ends ABANDONED with reason `gate-coverage-only`, with no retry, and it's logged and reported under "Incidents". It still counts as a failure for the circuit breaker, because three in a row means something is wrong with the setup. A gate that fails on `new_coverage` together with another condition is handled as usual, and only the other conditions go into the retry prompt.
