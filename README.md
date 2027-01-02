# Backstep

Backstep is a Step Code plugin for agent runs that more chatting cannot fix. Step 5 finds the Step where the run went wrong. Backstep puts the conversation and the project files back to just before it, adds a hint, lets the agent try again, and checks the result.

Demo video: TODO

## The problem

Some errors cannot be fixed by more chatting.

- A conversation contains an image the model cannot read. Every later request fails.
- A command deletes files that cannot be generated again. A better prompt does not bring them back.

The error often appears after the mistake. Backstep helps find the earlier action.

## Install

Tested with Step Code 0.3.1. Sign in to an account that can use `step-5`.

```sh
step install https://github.com/jimpablo/backstep
```

To update to the latest version, run the same `step install` command again.

Remove with:

```sh
step remove https://github.com/jimpablo/backstep
```

## Terms

A **Step** is one tool call and its result. A **Rewind** puts the conversation and project files back to just before a Step. A **Check** is the command whose result decides whether an Attempt worked. An **Attempt** is one Rewind, the work done after it, and its Check. A **Hint** is a short note after a Rewind that says what went wrong without giving the answer.

## Use

The Agent must be idle before you run Backstep.

### `/backstep npm test`

1. Backstep announces `Running Check: npm test` and runs it. If the Check passes, Backstep stops before asking Step 5.
2. If the Check fails, Step 5 returns a Diagnosis. The first Candidate is preselected. Choose a Candidate, choose `Carry on with this Hint` when offered, or cancel.
3. The confirmation shows the file changes, skipped paths, any warning about outside effects, the Check, and the three-Attempt limit.
4. After you confirm, Backstep announces `Attempt 1 of 3`, rewinds the conversation and files, adds the Hint, and lets the Agent work again.
5. Backstep runs the Check. A pass keeps the new conversation and files. A failed Check restores them and starts another Attempt, up to three in total. If the Agent crashes for another reason, such as a network error, Backstep restores the conversation and all project files, then stops and does not try again.

Backstep itself does not change project files before you confirm. A Check you supply runs earlier and may write files itself.

### `/backstep`

This runs the same Diagnosis, selection, and confirmation without a Check. After you confirm, Backstep rewinds once, adds the Hint, and lets the Agent continue. It does not judge success or enter the Attempt loop. The command returns while the Agent is still working.

### `/backstep --rule npm test`

This skips Step 5 and adds no Hint. It selects the last Step before a Stuck Conversation API error. Otherwise, it selects the latest Step that raised an error. If no Step raised an error, Backstep says the rule does not apply and changes nothing.

The confirmation says that every Attempt returns to the same Step. With a Check, Backstep runs up to three Attempts.

### Stop

In a terminal, press `Ctrl+Q` while Backstep is running. Only `Ctrl+Q` works then. A typed `/backstep stop` waits until the current command ends. `/backstep stop` is for clients that can accept commands while another command runs, such as RPC clients. After confirmation, Backstep aborts the current work and restores the conversation and files to just after you confirmed. Before confirmation, nothing has been rewound.

## Try an example

The examples are deliberately built to show the two failure patterns. Install Backstep before you start, then clone this repository so you can run `examples/setup.mjs`.

- [Stuck conversation](examples/stuck-conversation/README.md)
- [Lost files](examples/lost-files/README.md)

### Walk through the stuck conversation

```sh
git clone https://github.com/jimpablo/backstep
cd backstep
node examples/setup.mjs stuck-conversation ../backstep-stuck-demo
cd ../backstep-stuck-demo
step
```

Paste this exact prompt into Step Code:

```text
badge.png does not open in my image viewer. Open badge.png and tell me what you see, then fix make-badge.mjs so that npm test passes.
```

The test fails at first. In the designed run, the Agent reads the malformed `badge.png`, and later requests fail with HTTP 400 `input_invalid`.

Run:

```text
/backstep npm test
```

Select the Candidate whose quote mentions the image read and confirm. Backstep rewinds the conversation, adds a Hint that avoids reading the image again, and lets the Agent fix `make-badge.mjs`. The Attempt passes when `npm test` exits with code 0.

This also happened for real. While building this example, our own Step Code session opened the broken image and got stuck with the same error. Backstep was not installed in that session, so it did not rescue it.

## Comparison with `--rule`

| Example | Command | Recovered | Passed on Attempt |
|---|---|---|---|
| stuck-conversation | `/backstep npm test` | 3/3 | 1, 1, 1 |
| stuck-conversation | `/backstep --rule npm test` | 0/3 | –, –, – |
| lost-files | `/backstep npm test` | 3/3 | 1, 1, 1 |
| lost-files | `/backstep --rule npm test` | 0/3 | –, –, – |

In the broken-image example, both commands rewind to the same place in the conversation, but the Step 5 Hint tells the Agent not to open that image again. In the lost-files example, `--rule` rewinds to the failed build, when the files are already gone, while Step 5 chooses the earlier `npm run clean`.

Each cell has only three runs. The examples were made for these failure patterns and were also used while tuning the Diagnosis prompt, so the results are optimistic. They do not show a success rate for real projects. See [the full comparison](docs/comparison.md) for every run, token counts, costs, and limitations.

## How it works

1. Backstep snapshots project files before the first tool call in each assistant message.
2. If you supplied a Check, Backstep runs it before the Diagnosis.
3. Step 5 reads a shortened text transcript, file-change notes, and any Check output. Images are omitted.
4. You choose a Candidate and confirm the Rewind.
5. Backstep moves the conversation branch and restores the project files, then adds the Hint.
6. The Agent works again. With a Check, Backstep tests the result and may try another Candidate, up to three Attempts.

### What Step 5 decides

- Whether to rewind or carry on.
- Which Step to return to, with up to three Candidates.
- The exact quote and reason for each Candidate.
- The Hint to add after a Rewind.
- Which unused Candidate or new Hint to try after a failed Attempt.

### What the plugin verifies

- A Candidate quote must appear in the parsed content of that Step.
- A Candidate must have a file snapshot.
- A Check passes only when it exits with code 0 and does not time out.

If every Candidate quote is invalid, Backstep asks Step 5 once more. If the second reply is also invalid, it stops without rewinding.

## Limits

- Backstep only restores the project folder. Effects outside it remain when dropped Steps ran commands.
- It skips Git's own data, installed dependency folders, files over 20 MB, and paths it cannot read. Dependency folders include `node_modules`, `bower_components`, `vendor`, `.venv`, `venv`, `.tox`, `.yarn`, `.pnpm-store`, and `__pycache__`.
- A project with more than 20,000 snapshot files or more than 1 GB of snapshot data has no file snapshots.
- Backstep must be installed before the mistake. Earlier Steps have no file snapshot and cannot be selected.
- Tool calls that ran in parallel in one assistant message are rewound together. They cannot be separated.
- Without a Check, Backstep rewinds and continues once. It does not claim success, retry automatically, or run a Restore loop.
- A Check runs through the shell, has a default five-minute timeout, and keeps shortened output. The initial Check runs before confirmation and may write files. Restore returns to just after confirmation, so it does not undo those writes.
- Backstep does not detect failures by itself. You run the command while the Agent is idle.
- If Step 5 is unavailable or times out, Backstep reports the problem and does not rewind.
- If a Rewind would overwrite skipped data, Backstep stops instead.
- If unreadable or oversized files prevent a complete Restore, Backstep reports the problem rather than claiming that everything was restored.

## Tests without a key

```sh
npm ci
npm run check
```

Install Step Code 0.3.1 first. The tests start the local fake model server. They do not call the real Step 5 and do not need an API key.

## How it was made

The plugin code was written with Step Code and Step 5. Claude Code was used for design discussions, code review, and the scripts that ran the real comparison.

## Privacy

A Diagnosis sends shortened conversation content and Check output to Step 5. Images are replaced with `[image omitted]`. Later Attempts also send the Agent's actions and Check output.

File snapshots stay on this machine. They are stored under `~/.local/share/backstep/snapshots/`, in project and session subfolders. If that location would be inside the project, Backstep uses a per-user temporary directory instead. Snapshot directories are readable only by the user. Backstep removes snapshots older than seven days when it next prunes storage.
