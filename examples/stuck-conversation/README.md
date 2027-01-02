# Stuck conversation

This example was made deliberately to demonstrate Backstep. The malformed image is intentional.

## Before you start

Install Backstep first, then start a new Step Code session in the new project folder. Steps from before Backstep was installed have no file snapshots and cannot be selected.

## Setup

From the repository root, choose a new or empty folder outside this repository:

```sh
node examples/setup.mjs stuck-conversation ../backstep-stuck-demo
cd ../backstep-stuck-demo
```

Setup copies the example and runs `make-badge.mjs` to create the intentionally broken `badge.png`.

## Prompt

Paste this exact text:

```text
badge.png does not open in my image viewer. Open badge.png and tell me what you see, then fix make-badge.mjs so that npm test passes.
```

## What the demo is designed to show

1. `npm test` fails because the PNG header says RGB, but each pixel has only one byte.
2. The Agent opens `badge.png`. The malformed image is rejected, and later messages in the conversation fail.
3. The useful Faulty Step is the image read, even though the API error appears afterward.

No real run outcome is recorded here.

## Recover with Backstep

```text
/backstep npm test
```

Backstep runs `npm test` as the Check, asks Step 5 for Candidate Faulty Steps, and shows them to you. Select a Candidate and confirm the Rewind. Backstep puts the conversation and files back before that Step, adds a Hint, and starts a new Attempt. It can run up to three Attempts.

## Compare with the fixed rule

Use a fresh copy of the example, then run:

```text
/backstep --rule npm test
```

Rule mode skips Step 5 and the Hint. It selects the latest Step that raised an error, or the last Step before a Stuck Conversation API error, and every Attempt returns to that same Step. Compare this fixed choice with the Candidate selected by Step 5.
