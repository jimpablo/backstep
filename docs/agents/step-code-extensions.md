# Step Code extension API notes

Verified against Step Code 1.1.3. The installed documentation can lag the runtime; the real RPC tests are authoritative.

## Session control

- Register commands with `pi.registerCommand()`.
- Ordinary command contexts do not expose `ctx.sendUserMessage()`. Use `pi.sendUserMessage()` to add a user message and start the next turn.
- `ctx.navigateTree(targetId)` returns a result with an optional `cancelled` flag. Check it before sending follow-up work; another extension can cancel navigation through `session_before_tree`.
- Navigate to the parent of the assistant message that holds a Step. This rewinds the whole message, including tool calls that ran in parallel.
- Navigating to the user entry before the first assistant message kept the user's original request in the 1.1.3 RPC test.
- Tree navigation keeps the abandoned branch in the same session file.

## Test seam

Start the real Step Code binary in RPC mode, load the extension, and point a custom OpenAI-compatible provider at a local scripted server.

- `tests/rpc-client.ts` owns the JSONL process, command responses, events, and extension UI dialogs.
- `tests/model-server.ts` records model requests and plays scripted replies.
- `STEP_BIN` overrides the binary path; the default is `~/.stepcode/bin/step`.
- `types/step.d.ts` contains only the local API surface used by this repository. It is a typing aid, not a copy of the official SDK.
