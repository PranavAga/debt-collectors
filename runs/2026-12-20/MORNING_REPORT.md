# Morning Report: 2026-12-20

## Headline

The night was a long haul that ended cleanly, recovering debt in the process while settling accounts with care.

| Measure | Before | After | Change |
| --- | --- | --- | --- |
| Technical debt | 15 h 11 min | 12 h 38 min | 2 h 33 min recovered |
| Code smells | 207 | 171 | -36 |
| Coverage | 96.9% | 96.9% | 0 points |

- Issues closed: 33
- PRs merged: 33
- Jobs by final state: MERGED 33, ABANDONED 15, SKIPPED 19, LOCAL_DONE 0, LABELLED 0
- Queued, not started: 4
- In flight when the crew stopped: 0
- master gate (last known): green (last green commit 3790ea04d3a309d664e70ea88cf55e14954d5611)
- Night: 2026-12-20 15:57 UTC to 2026-12-21 01:03 UTC (9 h 6 min)
- Heartbeats in the log: 109

## Accounts settled

33 account(s) settled.

| Issue | State | Rule | File | PR | Added lines | Attempts | Verified on master | Closure | Skeptic |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| AaKJ6gEtxaliKM4HeQg3 | MERGED | external_eslint_repo:prefer-template | src/main/app/case/CosApiClient.ts | [#17](https://github.com/PranavAga/prl-citizen-frontend/pull/17) | 3 | 2 | yes | closed | allow |
| AaKJ6gGfxaliKM4HeQhY | MERGED | external_eslint_repo:prefer-template | src/main/app/fees/fees-lookup-api.ts | [#16](https://github.com/PranavAga/prl-citizen-frontend/pull/16) | 1 | 1 | yes | closed | allow |
| AaKJ6f_ExaliKM4HeQgI | MERGED | external_eslint_repo:prefer-template | src/main/steps/c100-rebuild/applicant/add-applicants/postController.ts | [#18](https://github.com/PranavAga/prl-citizen-frontend/pull/18) | 1 | 1 | yes | closed | allow |
| AaKJ6gGfxaliKM4HeQhZ | MERGED | external_eslint_repo:prefer-template | src/main/app/fees/fees-lookup-api.ts | [#19](https://github.com/PranavAga/prl-citizen-frontend/pull/19) | 2 | 1 | yes | closed | allow |
| AaKJ6f4AxaliKM4HeQe1 | MERGED | external_eslint_repo:prefer-template | src/main/steps/common/confirm-contact-details/checkanswers/ContactDetailsMapper.ts | [#21](https://github.com/PranavAga/prl-citizen-frontend/pull/21) | 1 | 1 | yes | closed | allow |
| AaKJ6f6NxaliKM4HeQfJ | MERGED | external_eslint_repo:prefer-template | src/main/steps/common/safety-concerns/review/common/dateformatter.ts | [#20](https://github.com/PranavAga/prl-citizen-frontend/pull/20) | 1 | 1 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPS | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#22](https://github.com/PranavAga/prl-citizen-frontend/pull/22) | 1 | 1 | yes | closed | allow |
| AaKJ6gEtxaliKM4HeQg8 | MERGED | external_eslint_repo:prefer-template | src/main/app/case/CosApiClient.ts | [#23](https://github.com/PranavAga/prl-citizen-frontend/pull/23) | 1 | 1 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPT | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#24](https://github.com/PranavAga/prl-citizen-frontend/pull/24) | 1 | 1 | yes | closed | allow |
| AaKJ6f4AxaliKM4HeQe2 | MERGED | external_eslint_repo:prefer-template | src/main/steps/common/confirm-contact-details/checkanswers/ContactDetailsMapper.ts | [#25](https://github.com/PranavAga/prl-citizen-frontend/pull/25) | 1 | 1 | yes | closed | allow |
| AaKJ6f6ixaliKM4HeQfP | MERGED | external_eslint_repo:prefer-template | src/main/steps/common/signed-out/index.ts | [#26](https://github.com/PranavAga/prl-citizen-frontend/pull/26) | 1 | 1 | yes | closed | allow |
| AaKJ6f7AxaliKM4HeQfR | MERGED | external_eslint_repo:prefer-template | src/main/steps/common/yourhearings/hearings/utils.ts | [#27](https://github.com/PranavAga/prl-citizen-frontend/pull/27) | 1 | 1 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPU | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#28](https://github.com/PranavAga/prl-citizen-frontend/pull/28) | 1 | 1 | yes | closed | allow |
| AaKJ6gEtxaliKM4HeQg9 | MERGED | external_eslint_repo:prefer-template | src/main/app/case/CosApiClient.ts | [#29](https://github.com/PranavAga/prl-citizen-frontend/pull/29) | 1 | 1 | yes | closed | allow |
| AaKJ6f7AxaliKM4HeQfU | MERGED | external_eslint_repo:prefer-template | src/main/steps/common/yourhearings/hearings/utils.ts | [#30](https://github.com/PranavAga/prl-citizen-frontend/pull/30) | 1 | 1 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPV | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#31](https://github.com/PranavAga/prl-citizen-frontend/pull/31) | 1 | 1 | yes | closed | allow |
| AaKJ6gEtxaliKM4HeQg- | MERGED | external_eslint_repo:prefer-template | src/main/app/case/CosApiClient.ts | [#32](https://github.com/PranavAga/prl-citizen-frontend/pull/32) | 1 | 2 | yes | closed | allow |
| AaKJ6f8jxaliKM4HeQfd | MERGED | external_eslint_repo:prefer-template | src/main/steps/common/summary/utils.ts | [#33](https://github.com/PranavAga/prl-citizen-frontend/pull/33) | 1 | 1 | yes | closed | allow |
| AaKJ6gCYxaliKM4HeQgZ | MERGED | external_eslint_repo:prefer-template | src/main/steps/tasklistresponse/respond-to-allegations-of-harm/review/postController.ts | [#34](https://github.com/PranavAga/prl-citizen-frontend/pull/34) | 1 | 1 | yes | closed | allow |
| AaKJ6gDcxaliKM4HeQgj | MERGED | external_eslint_repo:prefer-template | src/main/steps/tasklistresponse/start/tasklist.ts | [#35](https://github.com/PranavAga/prl-citizen-frontend/pull/35) | 1 | 1 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPW | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#36](https://github.com/PranavAga/prl-citizen-frontend/pull/36) | 1 | 1 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPX | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#37](https://github.com/PranavAga/prl-citizen-frontend/pull/37) | 1 | 1 | yes | closed | allow |
| AaKJ6gEtxaliKM4HeQhA | MERGED | external_eslint_repo:prefer-template | src/main/app/case/CosApiClient.ts | [#38](https://github.com/PranavAga/prl-citizen-frontend/pull/38) | 1 | 2 | yes | closed | allow |
| AaKJ6gCYxaliKM4HeQga | MERGED | external_eslint_repo:prefer-template | src/main/steps/tasklistresponse/respond-to-allegations-of-harm/review/postController.ts | [#39](https://github.com/PranavAga/prl-citizen-frontend/pull/39) | 1 | 1 | yes | closed | allow |
| AaKJ6gEJxaliKM4HeQgr | MERGED | external_eslint_repo:no-else-return | src/main/steps/application-within-proceedings/checkanswers/utils.ts | [#42](https://github.com/PranavAga/prl-citizen-frontend/pull/42) | 1 | 2 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPY | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#43](https://github.com/PranavAga/prl-citizen-frontend/pull/43) | 1 | 1 | yes | closed | allow |
| AaKJ6gEtxaliKM4HeQhB | MERGED | external_eslint_repo:prefer-template | src/main/app/case/CosApiClient.ts | [#44](https://github.com/PranavAga/prl-citizen-frontend/pull/44) | 1 | 2 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPZ | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#45](https://github.com/PranavAga/prl-citizen-frontend/pull/45) | 1 | 1 | yes | closed | allow |
| AaKJ6gDcxaliKM4HeQgl | MERGED | external_eslint_repo:prefer-template | src/main/steps/tasklistresponse/start/tasklist.ts | [#46](https://github.com/PranavAga/prl-citizen-frontend/pull/46) | 1 | 1 | yes | closed | allow |
| AaKJ6f--xaliKM4HeQgC | MERGED | external_eslint_repo:no-else-return | src/main/steps/c100-rebuild/applicant/confidentiality/common/commonConfidentialityPostController.ts | [#47](https://github.com/PranavAga/prl-citizen-frontend/pull/47) | 1 | 1 | yes | closed | allow |
| AaKJwvnD0ocfwyPNllPa | MERGED | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | [#49](https://github.com/PranavAga/prl-citizen-frontend/pull/49) | 1 | 1 | yes | closed | allow |
| AaKJ6gEtxaliKM4HeQhC | MERGED | external_eslint_repo:prefer-template | src/main/app/case/CosApiClient.ts | [#48](https://github.com/PranavAga/prl-citizen-frontend/pull/48) | 1 | 1 | yes | closed | allow |
| AaKJ6gDcxaliKM4HeQgm | MERGED | external_eslint_repo:prefer-template | src/main/steps/tasklistresponse/start/tasklist.ts | [#50](https://github.com/PranavAga/prl-citizen-frontend/pull/50) | 1 | 1 | yes | closed | allow |

## Accounts in default

15 account(s) in default, with the complaint behind each.

| Issue | Rule | File | PR | Attempts | Reason | Complaint |
| --- | --- | --- | --- | --- | --- | --- |
| AaKJ6f2IxaliKM4HeQez | external_eslint_repo:prefer-template | src/main/steps/common/confirm-contact-details/checkanswers/ConfirmContactDetailsGetController.ts | - | 2 | tirion exited with code 1 | tirion exited with code 1 |
| AaKJwvnD0ocfwyPNllPR | typescript:S7773 | src/main/steps/c100-rebuild/check-your-answers/mainUtil.ts | - | 2 | whitespace failed: the change differs from the Fixer's own, beyond whitespace (prettier or something else edited it) | the change differs from the Fixer's own, beyond whitespace (prettier or something else edited it) |
| AaKJ6gEtxaliKM4HeQg7 | external_eslint_repo:prefer-template | src/main/app/case/CosApiClient.ts | - | 2 | eslint failed: 146:38 error Parsing error: ',' expected | 146:38 error Parsing error: ',' expected |
| AaKJ6f8jxaliKM4HeQfa | external_eslint_repo:prefer-template | src/main/steps/common/summary/utils.ts | - | 2 | whitespace failed: the change differs from the Fixer's own, beyond whitespace (prettier or something else edited it) | the change differs from the Fixer's own, beyond whitespace (prettier or something else edited it) |
| AaKJ6f4AxaliKM4HeQe3 | external_eslint_repo:prefer-template | src/main/steps/common/confirm-contact-details/checkanswers/ContactDetailsMapper.ts | - | 2 | whitespace failed: the change differs from the Fixer's own, beyond whitespace (prettier or something else edited it) | the change differs from the Fixer's own, beyond whitespace (prettier or something else edited it) |
| AaKJ6f8jxaliKM4HeQfc | external_eslint_repo:prefer-template | src/main/steps/common/summary/utils.ts | - | 2 | eslint failed: 166:7 error Strings must use singlequote quotes \| 168:106 error Strings must use singlequote quotes \| 169:100 error Strings must use singlequote quotes | 166:7 error Strings must use singlequote quotes \| 168:106 error Strings must use singlequote quotes \| 169:100 error Strings must use singlequote quotes |
| AaKJ6gCNxaliKM4HeQgW | external_eslint_repo:prefer-template | src/main/steps/tasklistresponse/proceedings/mainUtils.ts | - | 2 | eslint failed: 19:21 error Parsing error: ',' expected | 19:21 error Parsing error: ',' expected |
| AaKJ6gCNxaliKM4HeQgX | external_eslint_repo:prefer-template | src/main/steps/tasklistresponse/proceedings/mainUtils.ts | - | 2 | tirion exited with code 1 | tirion exited with code 1 |
| AaKJ6gEtxaliKM4HeQg_ | external_eslint_repo:prefer-template | src/main/app/case/CosApiClient.ts | - | 2 | eslint failed: 286:7 error Parsing error: ')' expected | 286:7 error Parsing error: ')' expected |
| AaKJ6gC4xaliKM4HeQgc | external_eslint_repo:prefer-template | src/main/steps/tasklistresponse/summary/handler.ts | - | 1 | skeptic: The fix adds a template literal that does not preserve the behavior of appending the second address line, thereby changing how the final string is constructed. | The fix adds a template literal that does not preserve the behavior of appending the second address line, thereby changing how the final string is constructed. |
| AaKJ6gD4xaliKM4HeQgp | external_eslint_repo:no-else-return | src/main/steps/applicant/task-list/index.ts | - | 2 | eslint failed: 13:0 error Parsing error: Declaration or statement expected | 13:0 error Parsing error: Declaration or statement expected |
| AaKJ6gDcxaliKM4HeQgk | external_eslint_repo:prefer-template | src/main/steps/tasklistresponse/start/tasklist.ts | [#40](https://github.com/PranavAga/prl-citizen-frontend/pull/40) | 1 | sonar-timeout | sonar-timeout; PR #40 stays open for a human |
| AaKJ6gC4xaliKM4HeQgd | external_eslint_repo:prefer-template | src/main/steps/tasklistresponse/summary/handler.ts | [#41](https://github.com/PranavAga/prl-citizen-frontend/pull/41) | 1 | sonar-timeout | sonar-timeout; PR #41 stays open for a human |
| AaKJ6f_ExaliKM4HeQgE | external_eslint_repo:no-else-return | src/main/steps/c100-rebuild/applicant/add-applicants/postController.ts | - | 2 | eslint failed: 234:2 error Parsing error: Declaration or statement expected | 234:2 error Parsing error: Declaration or statement expected |
| AaKJ6f9jxaliKM4HeQfm | external_eslint_repo:no-else-return | src/main/steps/c100-rebuild/check-your-answers/helpers/courtOrderHelper.ts | - | 2 | whitespace failed: the change differs from the Fixer's own, beyond whitespace (prettier or something else edited it) | the change differs from the Fixer's own, beyond whitespace (prettier or something else edited it) |

By reason:

- eslint-failed: 6
- whitespace-failed: 4
- sonar-timeout: 2
- tirion-exit-1: 2
- skeptic: 1

## Accounts we refused to touch

The Scout refused 19 issue(s) over 19 scan(s), and 19 job(s) were skipped.

Skipped by the Scout, summed over every scan:

| Reason | Issues |
| --- | --- |
| triage-invalid | 12 |
| triage-skip | 7 |

Skipped jobs:

| Reason | Jobs |
| --- | --- |
| triage-invalid | 12 |
| triage-skip | 7 |

The triage-skip texts:

- This message is a false positive because the code is using template string interpolation with backticks (`` `${...}` ``…
- The string literals inside the ternary expression contain dynamic values that cannot be easily moved into a template li…
- The fix requires rewriting the multi-line assignment on lines 149-153, which spans multiple lines and changes formattin…
- SKIP: The operands are not obviously strings or numbers, as they are properties of objects accessed via dot notation.
- SKIP - the fix requires modifying multiple lines in an if-else chain and potentially changing logic or scope in a way t…
- and 2 more

## Incidents

2 incident(s), 0 crash(es), 1 breaker trip(s), 0 restart(s).

| Time | Agent | Job | Message |
| --- | --- | --- | --- |
| 2026-12-20 20:13 UTC | job | AaKJ6gDcxaliKM4HeQgk | sonar-timeout; PR #40 stays open for a human |
| 2026-12-20 20:15 UTC | job | AaKJ6gC4xaliKM4HeQgd | sonar-timeout; PR #41 stays open for a human |

Breaker trips, crashes and resumes:

| Time | Kind | Job | Message |
| --- | --- | --- | --- |
| 2026-12-20 16:43 UTC | breaker trip | AaKJ6gEtxaliKM4HeQg7 | 3 failures in a row; paused until 2026-12-20T17:13:21.297Z |

- Restarts of the crew: 0
- src/main/modules/fileupload/index.test.ts: flaky in 3 jobs (AaKJ6gEtxaliKM4HeQg3, AaKJ6gGfxaliKM4HeQhY, AaKJwvnD0ocfwyPNllPY)
- src/main/steps/application-within-proceedings/document-upload/postController.test.ts: flaky in 1 job (AaKJ6gEtxaliKM4HeQg8)
- src/main/steps/c100-rebuild/check-your-answers/mainUtil.test.ts: flaky in 1 job (AaKJ6gEtxaliKM4HeQg-)

## What I need from you

3 item(s) need a human.

- [#40](https://github.com/PranavAga/prl-citizen-frontend/pull/40) (AaKJ6gDcxaliKM4HeQgk) was left open: its CI and SonarQube results did not come in time.
- [#41](https://github.com/PranavAga/prl-citizen-frontend/pull/41) (AaKJ6gC4xaliKM4HeQgd) was left open: its CI and SonarQube results did not come in time.
- 4 queued job(s) carry over to the next night.
