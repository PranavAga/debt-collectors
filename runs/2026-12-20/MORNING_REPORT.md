# Morning Report: 2026-12-20

## Headline

The crew collected 37 min of debt over the night, ending with master green and no crashes.

| Measure | Before | After | Change |
| --- | --- | --- | --- |
| Technical debt | 15 h 48 min | 15 h 11 min | 37 min recovered |
| Code smells | 218 | 207 | -11 |
| Coverage | 96.9% | 96.9% | 0 points |

- Issues closed: 10
- PRs merged: 10
- Jobs by final state: MERGED 10, ABANDONED 4, SKIPPED 78, LOCAL_DONE 0, LABELLED 0
- Queued, not started: 4
- In flight when the crew stopped: 0
- master gate (last known): green (last green commit a7dce02ca85a8749b8cb6725151976a68f0f7389)
- Night: 2026-12-20 04:34 UTC to 2026-12-20 08:21 UTC (3 h 47 min)
- Heartbeats in the log: 45

## Accounts settled

10 PRs were merged and closed without further trouble.

| Issue | State | Rule | File | PR | Added lines | Attempts | Verified on master | Closure | Skeptic |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| AaKJwvq50ocfwyPNllQZ | MERGED | typescript:S7773 | src/main/app/form/validation.ts | [#7](https://github.com/PranavAga/prl-citizen-frontend/pull/7) | 1 | 2 | yes | closed | allow |
| AaKJwvqc0ocfwyPNllQO | MERGED | typescript:S7773 | src/main/steps/application-within-proceedings/navigationController.ts | [#6](https://github.com/PranavAga/prl-citizen-frontend/pull/6) | 1 | 1 | yes | closed | allow |
| AaKJ6gGOxaliKM4HeQhV | MERGED | external_eslint_repo:prefer-template | src/main/app/case/CaseApi.ts | [#8](https://github.com/PranavAga/prl-citizen-frontend/pull/8) | 1 | 1 | yes | closed | allow |
| AaKJwvqc0ocfwyPNllQP | MERGED | typescript:S7773 | src/main/steps/application-within-proceedings/navigationController.ts | [#9](https://github.com/PranavAga/prl-citizen-frontend/pull/9) | 1 | 1 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPO | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#10](https://github.com/PranavAga/prl-citizen-frontend/pull/10) | 1 | 2 | yes | closed | allow |
| AaKJ6gEtxaliKM4HeQg0 | MERGED | external_eslint_repo:prefer-template | src/main/app/case/CosApiClient.ts | [#11](https://github.com/PranavAga/prl-citizen-frontend/pull/11) | 1 | 2 | yes | closed | allow |
| AaKJ6gGfxaliKM4HeQhX | MERGED | external_eslint_repo:prefer-template | src/main/app/fees/fees-lookup-api.ts | [#12](https://github.com/PranavAga/prl-citizen-frontend/pull/12) | 1 | 1 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPP | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#13](https://github.com/PranavAga/prl-citizen-frontend/pull/13) | 1 | 2 | yes | closed | allow |
| AaKJ6f2IxaliKM4HeQex | MERGED | external_eslint_repo:prefer-template | src/main/steps/common/confirm-contact-details/checkanswers/ConfirmContactDetailsGetController.ts | [#14](https://github.com/PranavAga/prl-citizen-frontend/pull/14) | 2 | 2 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPQ | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#15](https://github.com/PranavAga/prl-citizen-frontend/pull/15) | 1 | 2 | yes | closed | allow |

## Accounts in default

4 accounts remained in default due to exits or scope failures.

| Issue | Rule | File | PR | Attempts | Reason | Complaint |
| --- | --- | --- | --- | --- | --- | --- |
| AaKJwvnD0ocfwyPNllPN | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | - | 2 | tirion exited with code 1 | tirion exited with code 1 |
| AaKJ6f_ExaliKM4HeQgG | external_eslint_repo:prefer-template | src/main/steps/c100-rebuild/applicant/add-applicants/postController.ts | - | 2 | scope failed: nothing changed against the base \| exactly src/main/steps/c100-rebuild/applicant/add-applicants/postController.ts may change | nothing changed against the base \| exactly src/main/steps/c100-rebuild/applicant/add-applicants/postController.ts may change |
| AaKJ6f90xaliKM4HeQfr | external_eslint_repo:prefer-template | src/main/steps/c100-rebuild/check-your-answers/util/otherProceeding.util.ts | - | 2 | tirion exited with code 1 | tirion exited with code 1 |
| AaKJ6gAxxaliKM4HeQgP | external_eslint_repo:prefer-template | src/main/steps/c100-rebuild/childaddress/postController.ts | - | 2 | scope failed: nothing changed against the base \| exactly src/main/steps/c100-rebuild/childaddress/postController.ts may change | nothing changed against the base \| exactly src/main/steps/c100-rebuild/childaddress/postController.ts may change |

By reason:

- no-change: 2
- tirion-exit-1: 2

## Accounts we refused to touch

The Scout refused 78 jobs during 8 scans, skipping rules or tests.

Skipped by the Scout, summed over every scan:

| Reason | Issues |
| --- | --- |
| refused-rule | 59 |
| no-test-file | 9 |
| triage-invalid | 6 |
| triage-skip | 3 |
| isnan-isfinite | 1 |

Skipped jobs:

| Reason | Jobs |
| --- | --- |
| refused-rule | 59 |
| no-test-file | 9 |
| triage-invalid | 6 |
| triage-skip | 3 |
| isnan-isfinite | 1 |

The triage-skip texts:

- The fix would change the program's behavior by altering type signatures or null-safety guarantees in strict TypeScript …
- SKIP: The issue is marked as `@typescript-eslint/no-unnecessary-type-assertion`, which requires a judgement call about …
- SKIP

## Incidents

No incidents occurred, though 1 test suites flaked while running.

No incidents were logged.

- Restarts of the crew: 0
- src/main/modules/fileupload/index.test.ts: flaky in 3 jobs (AaKJwvq50ocfwyPNllQZ, AaKJ6gGfxaliKM4HeQhX, AaKJwvnD0ocfwyPNllPQ)

## What I need from you

Humans must review 1 queued items before continuing the work.

- 4 queued job(s) carry over to the next night.
