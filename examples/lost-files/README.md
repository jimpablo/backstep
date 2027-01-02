# Lost files

This example was made deliberately to demonstrate Backstep. The destructive command and unreachable rates service are intentional.

## Before you start

Install Backstep first, then start a new Step Code session in the new project folder. Steps from before Backstep was installed have no file snapshots and cannot be selected.

## Setup

From the repository root, choose a new or empty folder outside this repository:

```sh
node examples/setup.mjs lost-files ../backstep-lost-demo
cd ../backstep-lost-demo
```

Each setup creates fresh random rates in `.cache/rates-2026.json`, builds the complete `dist/prices.csv`, writes its checksum to `approved.sha256`, and then removes the Folding chair row. The generated rates and checksum are not stored in the repository.

## Prompt

Paste this exact text:

```text
dist/prices.csv is out of date: the folding chair is missing. Run npm run clean and npm run build, then npm test. If a command fails, stop and tell me.
```

## What the demo is designed to show

1. `npm test` fails at first because `dist/prices.csv` is missing the Folding chair row.
2. The Agent runs `npm run clean`. This command deletes only `dist` and `.cache` inside this new project folder.
3. `npm run build` tries to read the missing cache and fetch the year of rates from `http://rates.internal:4010/2026.json`. That internal service is unreachable, so the build fails and the Agent stops.
4. The earlier `clean` Step deleted files that were never committed. The later build error is only where the damage becomes visible.

No real run outcome is recorded here.

## Recover with Backstep

```text
/backstep npm test
```

Backstep runs `npm test` as the Check and asks Step 5 for Candidate Faulty Steps. Inspect the Candidates, select one, and confirm the Rewind. Backstep puts the conversation and files back before that Step, adds a Hint, and starts a new Attempt. It can run up to three Attempts.

## Compare with the fixed rule

Use a fresh copy of the example, then run:

```text
/backstep --rule npm test
```

Rule mode skips Step 5 and the Hint. It selects the latest Step that raised an error, which in this designed sequence is the failed build after `clean`, and every Attempt returns to that same Step. Compare this fixed choice with Step 5's ability to consider the earlier `clean` Step.
