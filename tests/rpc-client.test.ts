import assert from "node:assert/strict";
import test from "node:test";
import { RpcClient, type RpcFrame } from "./rpc-client.js";

test("noticeMatching skips unrelated notices", async () => {
  const client = Object.create(RpcClient.prototype) as RpcClient;
  const unrelated: RpcFrame = {
    type: "extension_ui_request",
    method: "notify",
    message: "Attempt 1 of 3: Step 1",
  };
  const expected: RpcFrame = {
    type: "extension_ui_request",
    method: "notify",
    message: "Backstep is already running. Nothing changed.",
  };
  Object.defineProperty(client, "frames", { value: [unrelated, expected] });

  const notice = await client.noticeMatching(/already running/i);

  assert.equal(notice, expected);
});
