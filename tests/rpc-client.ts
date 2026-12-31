import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_TIMEOUT_MS = 15_000;
const UI_TIMEOUT_MS = 5_000;

export interface RpcFrame {
  type: string;
  id?: string;
  command?: string;
  success?: boolean;
  data?: Record<string, unknown>;
  method?: string;
  title?: string;
  options?: string[];
  message?: string;
  error?: string;
  [key: string]: unknown;
}

export class RpcClient {
  readonly frames: RpcFrame[] = [];
  private readonly process: ChildProcessWithoutNullStreams;
  private readonly responses = new Map<string, (frame: RpcFrame) => void>();
  private stdoutBuffer = "";
  private stderr = "";
  private nextId = 0;
  private closed = false;

  constructor(args: string[], env: Record<string, string>) {
    const binary = process.env.STEP_BIN ?? join(homedir(), ".stepcode/bin/step");
    this.process = spawn(binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    this.process.stdout.setEncoding("utf8");
    this.process.stderr.setEncoding("utf8");
    this.process.stdout.on("data", (data: string) => this.readStdout(data));
    this.process.stderr.on("data", (data: string) => { this.stderr += data; });
    this.process.on("exit", () => {
      for (const resolve of this.responses.values()) {
        resolve({ type: "response", success: false, error: this.stderr || "Step Code exited" });
      }
      this.responses.clear();
    });
  }

  private readStdout(data: string): void {
    this.stdoutBuffer += data;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line) {
        let frame: RpcFrame;
        try {
          frame = JSON.parse(line) as RpcFrame;
        } catch {
          throw new Error(`Step Code emitted invalid JSONL: ${line.slice(0, 200)}`);
        }
        this.frames.push(frame);
        if (frame.type === "response" && frame.id) {
          this.responses.get(frame.id)?.(frame);
          this.responses.delete(frame.id);
        }
      }
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  send(type: string, extra: Record<string, unknown> = {}): void {
    this.process.stdin.write(`${JSON.stringify({ type, ...extra })}\n`);
  }

  command(type: string, extra: Record<string, unknown> = {}): Promise<RpcFrame> {
    const id = `test-${++this.nextId}`;
    return new Promise<RpcFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.responses.delete(id);
        const recent = this.frames.slice(-8).map((frame) => JSON.stringify(frame)).join("\n");
        reject(new Error(`Timed out waiting for ${type}. Recent frames:\n${recent}\nStep stderr: ${this.stderr.slice(-2000)}`));
      }, DEFAULT_TIMEOUT_MS);
      this.responses.set(id, (frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
      this.send(type, { id, ...extra });
    });
  }

  async waitFor(
    predicate: (frame: RpcFrame) => boolean,
    description: string,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<RpcFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const frame = this.frames.find(predicate);
      if (frame) return frame;
      if (this.closed || this.process.exitCode !== null) {
        throw new Error(`Step Code exited before ${description}. ${this.stderr.slice(-3000)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const recent = this.frames.slice(-12).map((frame) => JSON.stringify(frame)).join("\n");
    throw new Error(`Timed out waiting for ${description}. Recent frames:\n${recent}\nStep stderr: ${this.stderr.slice(-3000)}`);
  }

  async nextUi(method: string, after = 0): Promise<RpcFrame> {
    return this.waitFor(
      (frame) => frame.type === "extension_ui_request" && frame.method === method
        && this.frames.indexOf(frame) > after,
      `${method} dialog`,
      UI_TIMEOUT_MS,
    );
  }

  async noticeMatching(pattern: RegExp, after = 0): Promise<RpcFrame> {
    return this.waitFor(
      (frame) => frame.type === "extension_ui_request" && frame.method === "notify"
        && this.frames.indexOf(frame) > after && pattern.test(frame.message ?? ""),
      `notice matching ${pattern}`,
      DEFAULT_TIMEOUT_MS,
    );
  }

  respondUi(request: RpcFrame, response: Record<string, unknown>): void {
    this.process.stdin.write(`${JSON.stringify({
      type: "extension_ui_response",
      id: request.id,
      ...response,
    })}\n`);
  }

  async settledAfter(index: number): Promise<void> {
    await this.waitFor(
      (frame) => frame.type === "agent_settled" && this.frames.indexOf(frame) > index,
      "agent_settled",
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.process.exitCode === null) {
      this.process.kill("SIGTERM");
      await new Promise<void>((resolve) => this.process.once("exit", () => resolve()));
    }
  }
}
