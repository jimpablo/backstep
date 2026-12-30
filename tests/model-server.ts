import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";

export type ScriptedReply =
  | { type: "text"; text: string; delayMs?: number }
  | { type: "tool"; name: string; arguments: Record<string, unknown> }
  | { type: "tools"; calls: Array<{ name: string; arguments: Record<string, unknown> }> }
  | { type: "error"; status: number; message: string; errorType?: string; code?: string }
  | { type: "invalid" };

interface Chunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: Record<string, unknown>;
    finish_reason: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null): Chunk {
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion.chunk",
    created: 1,
    model: "scripted",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

export class ScriptedModelServer {
  readonly requests: Array<Record<string, unknown>> = [];
  private readonly replies: ScriptedReply[] = [];
  private server: Server | undefined;
  private baseUrl = "";

  async start(): Promise<void> {
    this.server = createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }

      const chunks: Buffer[] = [];
      for await (const part of request) chunks.push(part);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      this.requests.push(body);
      const reply = this.replies.shift();
      if (!reply) {
        response.writeHead(500).end("No scripted reply remains");
        return;
      }

      if (reply.type === "invalid") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({
          error: {
            message: "Malformed image in conversation",
            type: "invalid_request_error",
            code: "invalid_image",
          },
        }));
        return;
      }
      if (reply.type === "error") {
        response.writeHead(reply.status, { "content-type": "application/json" });
        response.end(JSON.stringify({
          error: {
            message: reply.message,
            type: reply.errorType ?? "server_error",
            code: reply.code,
          },
        }));
        return;
      }
      if (reply.type === "text" && reply.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
      }

      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const frames: Chunk[] = [chunk({ role: "assistant", content: "" })];
      if (reply.type === "text") {
        frames.push(chunk({ content: reply.text }));
      } else {
        const calls = reply.type === "tools" ? reply.calls : [reply];
        frames.push(chunk({
          tool_calls: calls.map((call, index) => ({
            index,
            id: `call_${randomUUID()}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        }));
      }
      frames.push({
        ...chunk({}, reply.type === "tool" || reply.type === "tools" ? "tool_calls" : "stop"),
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      });
      for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`);
      response.end("data: [DONE]\n\n");
    });

    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Model server did not bind a TCP port");
    this.baseUrl = `http://127.0.0.1:${address.port}/v1`;
  }

  enqueue(...replies: ScriptedReply[]): void {
    this.replies.push(...replies);
  }

  url(): string {
    return this.baseUrl;
  }

  async waitForRequests(count: number): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (this.requests.length < count) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${count} model requests`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((error) => error ? reject(error) : resolve());
    });
  }
}
