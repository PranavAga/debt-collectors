# Model bake-off (18 Dec 2026)

Can a local `qwen3.5:9b-q4_K_M` (Ollama, thinking off, 24k context, on a laptop with a 4 GB GPU) fix real SonarQube issues through Tirion well enough to run unattended?

**Setup.** One open issue per allowlisted rule on [PranavAga/prl-citizen-frontend](https://github.com/PranavAga/prl-citizen-frontend), each in a file with its own test file. Each fix ran in its own git worktree:

```
tirion -C <worktree> --prompt @<job prompt> --mode build --access workspace --in-process --no-subagents
  --allow-tool read_slice --allow-tool apply_patch --reasoning-effort off
  --max-model-requests 15 --timeout 900 --session-id fix-<key>-a<N> --resume-existing
  --format jsonl --result-file runs/bakeoff/tirion/<key>-a<N>.json --prompt-permission-mode allow-and-record
```

The prompt is the rule's template from [`prompts/rules/`](../prompts/rules/), filled with the file, line, message and the code around it. Tirion's exit code was ignored. A fix passed only if all of these held:
- Only the target file changed, in at most 40 lines.
- The target rule's count for the file went down, and no rule's count went up.
- `eslint <file>`, `tsc --noEmit` and `jest --findRelatedTests <file>` all passed.

Every attempt is in [`bakeoff/results.jsonl`](bakeoff/results.jsonl), and Tirion's own record of each attempt is in [`bakeoff/tirion/`](bakeoff/tirion/).

## Results

| Job | Rule | Attempt | Tirion | Model requests | Diff | Checks | Result |
|---|---|---|---|---|---|---|---|
| 1 | `typescript:S7773` | 1 | exit 0, 89 s | 3 | 2 lines | all pass (605 test suites, 179 s) | ✅ [PR #2](https://github.com/PranavAga/prl-citizen-frontend/pull/2), merged |
| 2 | `prefer-template` | 1 | exit 0, 152 s | 6 | 2 lines | all pass | ✅ [PR #1](https://github.com/PranavAga/prl-citizen-frontend/pull/1), merged |
| 3 | `no-else-return` | 1 | exit 0, 130 s | 4 | 17 lines | pass after one rerun of an unrelated flaky test ¹ | ✅ [PR #3](https://github.com/PranavAga/prl-citizen-frontend/pull/3), merged |
| 4 | `no-unnecessary-type-assertion` | 1 | exit 0, 117 s | 4 | 2 lines | `tsc`: import left unused ² | ❌ |
| | | 2 | **exit 143** (timeout), 906 s | 13 | 14 lines | duplicated the function, turned an `import` into an `export` | ❌ |
| | | 3 | exit 0, 127 s | 5 | 4 lines | correct, but prettier: leftover blank line | ✅ after prettier ³: [PR #4](https://github.com/PranavAga/prl-citizen-frontend/pull/4), merged |
| 5 | `no-useless-assignment` | 1 | exit 0, 341 s | 14 | 3 lines | correct, but prettier: stray blank line | ❌ |
| | | 2 | exit 1, 542 s | 15 | 2 lines | correct, but lost the line's indentation | ❌ |
| | | 3 | exit 0, 112 s | 3 | 3 lines | **deleted a live assignment** (`redirectUrl = RESPONDENT_CHECK_ANSWERS`), a behaviour change caught by `tsc` | ❌ |

¹ `src/main/modules/fileupload/index.test.ts` hit its 5 s per-test timeout while 605 suites ran. It passed 2 of 2 alone, in the worktree and on `master`.
² The template said an unused import could stay. That was wrong for this repo; the template is fixed.
³ Running the repo's prettier on the file removed only the blank line. A whitespace-insensitive diff matched Tirion's change exactly, and ESLint, `tsc` and the tests then passed.

**After the merges,** all three issues are `CLOSED` / `FIXED` on `master`. `sqale_index` went from 967 to 955 min, and code smells from 223 to 220. The quality gate stayed OK and coverage stayed at 96.9%.

## On GitHub

| | PR #1 | PR #2 | PR #3 | PR #4 |
|---|---|---|---|---|
| Changed file | leaf | `form/validation.ts` (imported almost everywhere) | `common/dateformatter.ts` | leaf (`routeGuard.ts`) |
| Test suites run (`--changedSince`) | 1 | 605 | 605 | 2 |
| CI | 1 min 52 s | 3 min 37 s | 3 min 2 s | 1 min 49 s |
| SonarQube PR gate | OK, 0 new issues | OK, 0 new issues | OK, 0 new issues | OK, 0 new issues |

Branch protection on `master` requires `ci` and `SonarCloud Code Analysis`, including for admins. The three merges landed within a minute of each other. `master` CI cancelled the two older runs, and the last one verified all three (full suite with coverage).

## What we learned

1. **Exit 0 means nothing.** 7 of 9 attempts exited 0, and only 3 of those were correct. One looked plausible but deleted a line the code needs. The Gatekeeper's checks caught every bad fix.
2. **The 9b gets the fix right more often than the formatting.** It made the right logical change in 7 of 9 attempts. Of the 6 failed attempts, 3 failed on whitespace alone.
3. **Long feedback makes retries worse.** Attempt 2 got the whole previous diff plus raw error output: one run timed out and mangled the file, the other lost indentation. Attempt 3 got only the error lines and a fresh start, and was faster (112–127 s) and closer.
4. **The target has a test that's flaky under load.** Rerun only the failed suites once before blaming a fix.
5. **The 3.5-minute worst case is CI, not tests.** A file imported everywhere runs 605 suites, but without coverage that still fits in a 3.5-minute PR run.

## Decisions for the crew

- **Formatting:** after each Tirion run, the crew runs the target's own prettier on the one changed file. The Gatekeeper then checks that the diff, ignoring whitespace, is exactly Tirion's, so every non-whitespace change in a PR is still Tirion's.
- **Allowlist:** keep `S7773`, `prefer-template`, `no-else-return` (all passed on the first attempt) and `no-unnecessary-type-assertion` (passes with the formatting step): 216 of the 222 open issues. **Drop `no-useless-assignment`** (6 issues): the one time the 9b changed the logic, it changed behaviour. Its template stays in `prompts/rules/` as a record of what was tried.
- **Retries:** at most one, with a fresh start and only the error lines.
- **Flaky tests:** rerun the failed suites once; if they pass, record the test as flaky and carry on.
- **Throughput:** about 1.5–2.5 min of Tirion per first attempt, plus up to 3 min of local tests, so about 4–5 min per job. That's about 12 jobs an hour at best, with PR CI (2–4 min) overlapping the next fix.
