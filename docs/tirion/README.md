# Built with Tirion

All the crew's code in `src/` and `test/` came out of Tirion sessions, with one exception, listed below. Each session ran in this folder on [Tirion](https://www.tirioncode.com/) 0.5.0 through its `claude_code` provider (Claude Pro plan):

```powershell
$env:TIRION_BUILD_PROVIDER_PROFILE = "claude_code"
$env:TIRION_BUILD_BASE_MODEL = "claude-sonnet-5-5"
tirion --mode build --prompt "@.night\m<N>.md"
```

The plan session came first: [`plan.md`](plan.md) is Tirion's milestone plan, unchanged, with the review amendments added at the end. It found 13 problems in the brief before any code was written, among them that a 30-minute lease would leave a restarted crew idle, and that the queue's attempt counter would treat two crashes as two failed fixes. The brief and the per-session prompts live in the gitignored `.night/` folder and aren't committed.

## Sessions

From `tirion sessions list` and `tirion sessions show`. Cost is Tirion's API-price estimate; on the Pro plan it counts against the usage limit, not a bill.

| Session | Work | Model | Events | Result | Commit |
|---|---|---|---|---|---|
| `sess_9811d09ef7cfe3b8` | Plan: 9 milestones | Opus 5.5 | 97 | completed, $0.75 | [`14f565a`](https://github.com/PranavAga/debt-collectors/commit/14f565a) |
| `sess_a08f47da656dfdd9` | M1 Foundation: config, job store and queue, log, crew loop, crew lock, kill switch | Sonnet 5.5 | 552 | completed, $2.15 | [`6e16ff9`](https://github.com/PranavAga/debt-collectors/commit/6e16ff9) |
| `sess_c2ef743a3027c308` | M2 Process runner, git and worktrees | Sonnet 5.5 | 448 | completed, $1.22 | [`2a3c2b9`](https://github.com/PranavAga/debt-collectors/commit/2a3c2b9) |
| `sess_0640f32ec8c51324` | M3 SonarQube and GitHub clients | Sonnet 5.5 | 372 | provider error, resumed, completed, $1.65 | [`100ca0f`](https://github.com/PranavAga/debt-collectors/commit/100ca0f) |
| `sess_8bcbaa4b5591266f` | M4 Scout | Sonnet 5.5 | 750 | completed, $2.91 | [`6831463`](https://github.com/PranavAga/debt-collectors/commit/6831463) |
| `sess_ad83cbd1eaf3f6bc` | M5 Job workflow, Gatekeeper, stub Fixer, plug test | Sonnet 5.5 | 1,220 | failed (provider errors, then a too-large history), $8.80 | – |
| `sess_8072b4e0d40d5cae` | M5, finish: verify and commit | Sonnet 5.5 | 117 | completed, $0.12 | [`8fa2d6a`](https://github.com/PranavAga/debt-collectors/commit/8fa2d6a) |
| `sess_7776a49d5df65532` | M6 Real Fixer (Tirion, prettier, one retry) | Sonnet 5.5 | 449 | failed (usage limit), $1.87 | – |
| `sess_7ffdcc02c829a32c` | M6, finish | Sonnet 5.5 | 838 | completed, $2.57 | [`b0112d2`](https://github.com/PranavAga/debt-collectors/commit/b0112d2) |
| `sess_8547560fb95c75fb` | M7 PR → SonarQube, `label-only`, pipelining | Sonnet 5.5 | 677 | completed, $3.83 | [`01d8321`](https://github.com/PranavAga/debt-collectors/commit/01d8321) |
| `sess_d87e82c3effbec23` | M8 Skeptic, merge, `master` watch | Sonnet 5.5 | 1,078 | completed, $4.14 | [`e85b716`](https://github.com/PranavAga/debt-collectors/commit/e85b716) |
| `sess_9b457bf4b2d0d485` | M9 Clerk: the Morning Report | Sonnet 5.5 | 1,043 | completed, $3.30 | [`e19425d`](https://github.com/PranavAga/debt-collectors/commit/e19425d) |
| `sess_454d84dd0bab0fb8` | Fix 1: Tirion prompt on stdin, delete local branches | Haiku 5.5 | 391 | stopped half-done (context compaction dropped the prompt), $0.08 | – |
| `sess_65612dfeba679e99` | Fix 1, finish | Haiku 5.5 | 138 | completed, $0.01 | [`3cc4828`](https://github.com/PranavAga/debt-collectors/commit/3cc4828) |
| `sess_5fd9f7c15f5fcbb3` | Fix 2: report prose uses placeholders; grouping | Sonnet 5.5 | 360 | completed, $1.13 | [`3c1ae6e`](https://github.com/PranavAga/debt-collectors/commit/3c1ae6e) |
| `sess_b49d1848e474f267` | Fix 3: a report shows only its own night's jobs; PRs left open | Sonnet 5.5 | 326 | completed, $0.47 | [`61862f5`](https://github.com/PranavAga/debt-collectors/commit/61862f5) |
| `sess_39f513db125d3846` | Fix 4: a carried-over job doesn't count as closed | Sonnet 5.5 | 235 | completed, $0.26 | [`b325565`](https://github.com/PranavAga/debt-collectors/commit/b325565) |

17 sessions, about $35 at API prices. A failed session was finished in a fresh session with a short "here's what's done, here's what's left" prompt, not resumed: every request resends the whole history, and resuming M5 sent about 330k input tokens per request.

**Not written by Tirion:** [`e84b9d9`](https://github.com/PranavAga/debt-collectors/commit/e84b9d9), the `--max-hours` option and a shorter rescan interval, was written by hand (140 lines, with tests) the morning after night 2's crash, so the restart and night 3 could stop by themselves. The scaffold, the bake-off write-up, the run logs and the plan amendments are also by hand; the Morning Reports are rendered by the crew.

## SonarQube on this repo

Before each session the repo's open SonarQube issues went at the top of its prompt, and Tirion fixed them first:

| Found after | Issue | Fixed in |
|---|---|---|
| M1 | `typescript:S8786` regex backtracking, `typescript:S2699` test without an assertion | M2 |
| M2 | `typescript:S2871` `.sort()` without a compare function (`git.ts`): a bug, **gate red** | M3: gate green again |
| M3 | `typescript:S8786` regex backtracking (`sonar.ts`) | M4 |

From M4 on, every analysis we checked showed the gate green and 0 open issues. Now: 0 bugs, 0 code smells, 96.5% coverage ([SonarQube Cloud](https://sonarcloud.io/project/overview?id=PranavAga_debt-collectors)).

## At night

Tirion is also the crew's Fixer: one headless session per fix attempt, on the local `qwen3.5:9b-q4_K_M` through Ollama. Each attempt's result file (model requests, tokens, tool calls) is in `runs/<date>/tirion/`.
