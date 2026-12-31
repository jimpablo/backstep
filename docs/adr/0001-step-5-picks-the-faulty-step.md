# Step 5 picks the faulty step, and a check decides whether it was right

A fixed rule, such as going back to just before the step that raised the error, would be simpler and need no model call. We let Step 5 choose the Faulty Step instead, because the error often shows up later than the mistake. Step 5 is not reliable enough to trust on its own, so the user confirms one of up to three candidates, every Attempt is checked, and after three failed Attempts everything is restored.

## Evidence

Small manual trials on 2026-12-30, before any plugin code. They guided the choice and do not prove that it works.

One run got stuck after reading a malformed image: every later request failed.

| Approach | Could keep working | Passed the test |
|---|---|---|
| Continue | 0/3 | 0/3 |
| Fixed rule: before the step that raised the error, no Hint | 0/3 | 0/3 |
| Before the Faulty Step, picked by a person, with a Hint | 3/3 | 1/3 |

The last two rows differ in both the step and the Hint, so the trial does not separate their effects.

Asked three times about each of three known failures, Step 5 named an acceptable step 5 times out of 9: 2/3, 3/3 and 0/3.

## Consequences

- Small mistakes are cheaper to fix by continuing, so a Diagnosis can say that no Rewind is needed.
- When the conversation can no longer send requests, continuing is not offered.
- Backstep does not change project files until the user confirms the Rewind, because a long initial Check cannot distinguish its own writes from the user's. Restore therefore returns files to the moment of confirmation.

Issue #6 implements the first vertical slice: one checked Attempt, then Restore on failure. Issue #7 extends this to up to three Attempts; the three-Attempt policy remains the target.
