# Backstep

A Step Code plugin that takes a failed agent run back to the point before it went wrong and tries again.

## Language

**Step**:
One tool call made by the agent, together with its result.
_Avoid_: Turn, action

**Diagnosis**:
Step 5's judgement of a failed run: whether to **Rewind** or simply carry on, which **Step** is the **Faulty Step**, and the **Hint** to give.
_Avoid_: Analysis, report

**Faulty Step**:
The **Step** that Step 5 judges to have sent the run wrong, backed by a quote from the conversation. It is often earlier than the **Step** where the error shows up.
_Avoid_: Failed step, bad step, root cause

**Candidate**:
A **Step** that a **Diagnosis** offers as the possible **Faulty Step**. There is one first choice and at most two alternatives.
_Avoid_: Option, suspect

**Hint**:
The short note added after a **Rewind**, saying what went wrong and what to avoid. It never contains the answer.
_Avoid_: Reminder, prompt, feedback

**Rewind**:
Putting both the conversation and the files back to just before the **Faulty Step**.
_Avoid_: Undo, rollback, reset

**Attempt**:
One **Rewind**, the work redone after it, and the check of the result.
_Avoid_: Retry, try, run

**Check**:
The command whose result decides whether an **Attempt** worked, usually the project's tests.
_Avoid_: Test, verification, validation

**Restore**:
Putting both the conversation and the files back to how they were when the user ran `/backstep`.
_Avoid_: Undo, revert, reset

**Stuck Conversation**:
A conversation in which every new message fails, because something already in it is rejected by the model's API.
_Avoid_: Dead session, broken chat
