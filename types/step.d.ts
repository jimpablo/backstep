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
    errorMessage?: string;
    [key: string]: unknown;
  }

  export interface ToolResultMessage {
    role: "toolResult";
    toolCallId: string;
    toolName: string;
    content: Array<TextContent | { type: "image"; [key: string]: unknown }>;
    isError: boolean;
    timestamp: number;
    details?: {
      execution?: {
        exitCode?: number | null;
        timedOut?: boolean;
        [key: string]: unknown;
      };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  }

  export interface SessionEntry {
    id: string;
    parentId: string | null;
    type: string;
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
    select(title: string, options: string[], options?: { signal?: AbortSignal; timeout?: number }): Promise<string | undefined>;
    confirm(title: string, message: string, options?: { signal?: AbortSignal; timeout?: number }): Promise<boolean>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
    setEditorText(text: string): void;
  }

  export interface ExtensionContext {
    cwd: string;
    isIdle(): boolean;
    abort(): void;
    sessionManager: SessionManager;
    ui: ExtensionUIContext;
    model?: AvailableModel;
    modelRegistry: ModelRegistry;
    signal?: AbortSignal;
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

  export interface AvailableModel extends ProviderModel {
    provider: string;
  }

  export interface CompletionResponse {
    content: Array<TextContent | { type: string; [key: string]: unknown }>;
    stopReason: string;
    errorMessage?: string;
  }

  export interface ModelRegistry {
    getAvailable(): AvailableModel[];
    complete(
      model: AvailableModel,
      options: { systemPrompt?: string; messages: UserMessage[] },
      request: { signal: AbortSignal },
    ): Promise<CompletionResponse>;
  }

  export interface ExtensionAPI {
    sendUserMessage(message: string, options?: { source?: "interactive" | "rpc" | "extension"; [key: string]: unknown }): void;
    on(event: "session_before_tree", handler: () => Promise<{ cancel?: boolean } | void>): void;
    on(event: "session_tree", handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>): void;
    on(event: "session_start", handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>): void;
    on(event: "tool_call", handler: (event: unknown, ctx: ExtensionContext) => void | { block?: boolean; reason?: string } | Promise<void | { block?: boolean; reason?: string }>): void;
    on(event: "agent_settled", handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>): void;
    on(event: "agent_start", handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>): void;
    on(event: "input", handler: (event: { text: string; source: "interactive" | "rpc" | "extension"; [key: string]: unknown }, ctx: ExtensionContext) => { action: "continue" | "handled" | "transform"; text?: string } | Promise<{ action: "continue" | "handled" | "transform"; text?: string }> | void): void;
    registerCommand(name: string, command: {
      description: string;
      handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
    }): void;
    registerShortcut(shortcut: string, options: {
      description: string;
      handler: (ctx: ExtensionCommandContext) => Promise<void> | void;
    }): void;
    registerProvider(id: string, config: {
      name: string;
      baseUrl: string;
      apiKey: string;
      api: "openai-completions";
      models: ProviderModel[];
    }): void;
    unregisterProvider(id: string): void;
  }
}
