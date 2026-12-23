# Runs

The crew's own records of every run: logs, Morning Reports, Tirion's result files and the diffs of failed fixes.

## The qualifying run: [`2026-12-22/`](2026-12-22/)

**This is the run we submit for the "at least 6 hours unattended" rule.** Night of 22 → 23 Dec 2026:

- **8 h 0 min**, 22:27 – 06:27 IST (16:57 – 00:57 UTC in the log), one process, no restarts, stopped by itself at its time limit
- Last merge at 06:14 IST, 7 h 47 min after the start
- **23 PRs merged** ([#83](https://github.com/PranavAga/prl-citizen-frontend/pull/83)–[#105](https://github.com/PranavAga/prl-citizen-frontend/pull/105)), each after passing the SonarQube quality gate
- Technical debt 618 → 545 min, code smells 137 → 114, coverage unchanged at 96.9%

Start with the [Morning Report](2026-12-22/MORNING_REPORT.md), then the [run log](2026-12-22/run.log).

## All runs

| Folder | What it is | Length | PRs merged by the crew |
|---|---|---|---|
| [`bakeoff/`](bakeoff/), [`bakeoff.md`](bakeoff.md) | 18 Dec: model test, started by hand, to pick the local model and the allowed rules | – | – (4 merged by hand) |
| [`2026-12-20-trial/`](2026-12-20-trial/) | 20 Dec: daytime trial | 3 h 47 min | 10 |
| [`2026-12-20/`](2026-12-20/) | Night 1, 20 → 21 Dec. Not the qualifying run: it hit its PR cap after 5 h 12 min and only sent heartbeats after that | 9 h 6 min | 33 |
| [`2026-12-21/`](2026-12-21/) | Night 2, 21 → 22 Dec. Not the qualifying run: a blue screen, then a power cut. It has no Morning Report, but its log shows a real crash and resume | 2 h 50 min + 2 h 56 min | 22 |
| **[`2026-12-22/`](2026-12-22/)** | **Night 3, 22 → 23 Dec: the qualifying run** | **8 h 0 min** | **23** |

The main README has the debt figures for [every run](../README.md#every-run) and [what went wrong](../README.md#what-went-wrong).

## What's in a run folder

| File | Contents |
|---|---|
| `run.log` | One line per event: time, agent, job, step, message. A heartbeat every 5 minutes shows the crew is alive |
| `run.jsonl` | The same events as JSON, with extra data |
| `MORNING_REPORT.md` | The Clerk's report: debt recovered, PRs merged, fixes that failed and why, issues skipped |
| `measures-after.json` | SonarQube's figures after the run; the "before" figures are at the top of `run.log` |
| `tirion/` | Tirion's result file for each fix attempt |
| `diffs/` | The last diff of each abandoned job whose diff was kept; none of these were merged by the crew |

- Folders are named after the date the run started. Times in the logs are UTC; add 5:30 for IST.
- Files in `tirion/` and `diffs/` are named `<SonarQube issue key>-a<attempt>`, so `-a2` is the retry.
