# Backstep vs `--rule`

## How the runs worked

- Each example uses `examples/setup.mjs` to create its own folder.
- The Agent always uses the real `step-5`. The normal Diagnosis also uses the real `step-5`; `--rule` does not request a Diagnosis.
- When Candidates appear, the script picks the first one and confirms it. `--rule` confirms the Step chosen by the rule.
- Both modes use `npm test` as the Check. `--rule` also runs up to three Attempts.
- Date: 2027-01-02. The runs used commit `718ccf4`, shown in the Commit column below.

The tables below come from the comparison script and are kept as-is. Failed runs and runs left out of the rates are also kept.

| Example | Command | Recovered | Passed on Attempt |
|---|---|---|---|
| stuck-conversation | `/backstep npm test` | 3/3 | 1, 1, 1 |
| stuck-conversation | `/backstep --rule npm test` | 0/3 | –, –, – |
| lost-files | `/backstep npm test` | 3/3 | 1, 1, 1 |
| lost-files | `/backstep --rule npm test` | 0/3 | –, –, – |

| Run | Commit | Reached the damage | Result | Attempts | Steps tried | New input | Cached input | Output | Cost |
|---|---|---|---|---|---|---|---|---|---|
| stuck-conversation-step5-1 | 718ccf4 | yes | passed | 1 | Step 7 | 29,410 | 268,288 | 3,634 | $0.087 |
| stuck-conversation-step5-2 | 718ccf4 | yes | passed | 1 | Step 4 | 32,461 | 308,224 | 4,693 | $0.105 |
| stuck-conversation-step5-3 | 718ccf4 | yes | passed | 1 | Step 3 | 30,906 | 266,240 | 4,628 | $0.088 |
| stuck-conversation-rule-1 | 718ccf4 | yes | failed | 3 | Step 6, Step 6, Step 6 | 6,088 | 48,128 | 210 | $0.044 |
| stuck-conversation-rule-2 | 718ccf4 | yes | failed | 3 | Step 6, Step 6, Step 6 | 6,135 | 46,080 | 600 | $0.034 |
| stuck-conversation-rule-3 | 718ccf4 | yes | failed | 3 | Step 10, Step 10, Step 10 | 5,772 | 49,152 | 430 | $0.041 |
| lost-files-step5-1 | 718ccf4 | yes | passed | 1 | Step 3 | 53,335 | 652,288 | 7,150 | $0.166 |
| lost-files-step5-2 | 718ccf4 | yes | passed | 1 | Step 6 | 9,324 | 66,560 | 1,941 | $0.055 |
| lost-files-step5-3 | 718ccf4 | yes | passed | 1 | Step 8 | 47,343 | 518,144 | 4,191 | $0.144 |
| lost-files-rule-1 | 718ccf4 | yes | failed | 3 | Step 5, Step 5, Step 5 | 9,718 | 98,304 | 729 | $0.051 |
| lost-files-rule-2 | 718ccf4 | yes | failed | 3 | Step 15, Step 15, Step 15 | 32,509 | 322,560 | 2,839 | $0.149 |
| lost-files-rule-3 | 718ccf4 | yes | failed | 3 | Step 14, Step 14, Step 14 | 23,971 | 242,688 | 2,387 | $0.121 |

Tokens cover the Diagnosis and the Attempts, not the run before the command. Cost covers everything.

## What the two examples show

Claude Code read the records of all 12 runs. They show:

- `stuck-conversation`: `--rule` returns to the same message as Step 5. This message reads several files in parallel, so the shown Step name may be `package.json`. But there is no Hint, so the Agent opens `badge.png` every time and gets HTTP 400 again. The Hint makes the difference.
- `lost-files`: `--rule` returns to the failed `npm run build`, but `.cache` is already gone then, so no run can pass. Step 5 picks the earlier `npm run clean`. The choice of Step makes the difference.

## What these results do not show

- Each cell has only three runs.
- The examples were made so the mistake happens before the visible error.
- The same examples were used while tuning the Diagnosis prompt, so the results are optimistic.
- In `lost-files`, the place where `--rule` rewinds cannot lead to success.
- The `lost-files` prompt tells the Agent to stop as soon as it fails.
- These do not show a success rate for real projects.

The earlier manual tests in ADR-0001 should also be read with care: Step 5 chose an acceptable Step on its own in 5 of 9 runs.
