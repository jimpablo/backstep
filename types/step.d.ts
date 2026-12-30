declare module "@step-harness/coding-agent" {
  export interface TextContent {
    type: "text";
    text: string;
  }

  export interface ToolCall {
    type: "toolCall";
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }

  export interface UserMessage {
    role: "user";
    content: string | Array<TextContent | { type: "image"; [key: string]: unknown }>;
    timestamp: number;
  }

  export interface AssistantMessage {
    role: "assistant";
    content: Array<TextContent | { type: "thinking"; thinking: string } | ToolCall>;
    timestamp: number;
    stopReason: string;
    [key: string]: unknown;
  }

  export interface ToolResultMessage {
    role: "toolResult";
    toolCallId: string;
    toolName: string;
    content: Array<TextContent | { type: "image"; [key: string]: unknown }>;
    isError: boolean;
    timestamp: number;
    [key: string]: unknown;
  }

  export interface SessionEntry {
    id: string;
    parentId: string | null;
    type: string;
    customType?: string;
    data?: unknown;
    message?: UserMessage | AssistantMessage | ToolResultMessage;
    [key: string]: unknown;
  }

  export interface SessionManager {
    getEntries(): SessionEntry[];
    getBranch(): SessionEntry[];
    getLeafId(): string | undefined;
    getSessionId(): string;
  }

  export interface ExtensionUIContext {
    select(title: string, options: string[]): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
  }

  export interface ExtensionContext {
    cwd: string;
    isIdle(): boolean;
    sessionManager: SessionManager;
    ui: ExtensionUIContext;
  }

  export interface ExtensionCommandContext extends ExtensionContext {
    navigateTree(targetId: string): Promise<{ cancelled?: boolean }>;
  }

  export interface ProviderModel {
    id: string;
    name: string;
    reasoning: boolean;
    input: string[];
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
    contextWindow: number;
    maxTokens: number;
  }

  export interface ExtensionAPI {
    sendUserMessage(message: string): void;
    on(event: "session_before_tree", handler: () => Promise<{ cancel: true }>): void;
    on(event: "session_start", handler: (event: { reason: string }, ctx: ExtensionContext) => void | Promise<void>): void;
    on(event: "tool_call", handler: (event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }, ctx: ExtensionContext) => void | Promise<void>): void;
    registerCommand(name: string, command: {
      description: string;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
    }): void;
    registerProvider(id: string, config: {
      name: string;
      baseUrl: string;
      apiKey: string;
      api: "openai-completions";
      models: ProviderModel[];
    }): void;
  }
}
