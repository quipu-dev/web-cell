/**
 * OpenAI-compatible chat/completions streaming client over the browser's
 * `fetch`. The SSE parser is hand-written: the bundle carries no SDK.
 */

export type ModelProfile = {
  provider: string;
  baseURL: string;
  model: string;
  reasoning: "auto" | "on" | "off";
  reasoningEffort?: "low" | "medium" | "high" | "max";
  temperature?: number;
  maxOutputTokens?: number;
  sessionHeader?: string;
  contextWindow?: number;
  /** Inputs the model accepts; omitted means images work, a text-only route gets placeholders. */
  inputModalities?: ("text" | "image")[];
};

export type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };

/** One content piece: text, or a picture as a data URL. */
export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type ChatMessage =
  | { role: "user"; content: string | ChatContentPart[] }
  | { role: "assistant"; content: string; reasoning?: string; toolCalls?: ToolCall[] }
  | { role: "tool"; content: string | ChatContentPart[]; toolCallId: string };

export type Usage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
};

export type StreamResult = {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  usage?: Usage;
  finishReason?: string;
};

export function randomId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `${prefix}_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

const LEGACY_DEEPSEEK = /(^|[\/.])deepseek-(?:chat|reasoner|v[1-3](?:\.\d+)?)(?=[-/:.]|$)/;

function keepsAssistantHistory(model: string): boolean {
  return typeof model !== "string" || model === "" || !LEGACY_DEEPSEEK.test(model);
}

type WireMessage = Record<string, unknown>;

export function wireMessages(system: string, messages: ChatMessage[], model: string): WireMessage[] {
  const out: WireMessage[] = [{ role: "system", content: system }];
  const fullHistory = keepsAssistantHistory(model);
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === "user") {
      lastUser = i;
      break;
    }
  }
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === "user") {
      out.push({ role: "user", content: message.content });
    } else if (message.role === "assistant") {
      const wire: WireMessage = { role: "assistant", content: message.content || "" };
      const reasoning = typeof message.reasoning === "string" ? message.reasoning : "";
      if (fullHistory) wire.reasoning_content = reasoning;
      else if (index > lastUser && reasoning !== "") wire.reasoning_content = reasoning;
      if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
        wire.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) }
        }));
      }
      out.push(wire);
    } else if (message.role === "tool") {
      out.push({ role: "tool", tool_call_id: message.toolCallId, content: message.content });
    }
  }
  return out;
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type StreamChatOptions = {
  profile: ModelProfile;
  apiKey: string;
  sessionId: string;
  system: string;
  messages: ChatMessage[];
  tools: { name: string; description: string; parameters: object }[];
  signal: AbortSignal;
  onDelta?: (delta: { type: "text" | "thinking"; text: string }) => void;
};

export async function streamChat(options: StreamChatOptions): Promise<StreamResult> {
  const { profile, apiKey, sessionId, system, messages, tools, signal, onDelta } = options;
  const body: Record<string, unknown> = {
    model: profile.model,
    messages: wireMessages(system, messages, profile.model),
    stream: true,
    stream_options: { include_usage: true }
  };
  const wireTools = (tools || []).map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.parameters }
  }));
  if (wireTools.length > 0) {
    body.tools = wireTools;
    body.tool_choice = "auto";
  }
  if (typeof profile.temperature === "number") body.temperature = profile.temperature;
  if (typeof profile.maxOutputTokens === "number") body.max_tokens = profile.maxOutputTokens;
  if (profile.reasoning === "on" && profile.reasoningEffort !== undefined) body.reasoning_effort = profile.reasoningEffort;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${apiKey}`
  };
  if (profile.sessionHeader && sessionId) headers[profile.sessionHeader] = sessionId;

  const url = `${profile.baseURL.replace(/\/+$/, "")}/chat/completions`;
  const maxAttempts = 2;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let sawOutput = false;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        const error = new Error(`HTTP ${response.status}: ${detail.slice(0, 600)}`) as Error & { retryable?: boolean };
        if ([400, 401, 403, 404].includes(response.status)) error.retryable = false;
        throw error;
      }
      if (response.body === null) throw new Error("响应没有正文");

      let text = "";
      let reasoning = "";
      let finishReason: string | undefined;
      let usage: Usage | undefined;
      const calls = new Map<number, { id: string; name: string; arguments: string }>();
      let buffer = "";

      const handleChunk = (payload: Record<string, unknown>): void => {
        if (payload.error) {
          const detail = payload.error as { message?: string };
          const error = new Error(detail.message || JSON.stringify(payload.error)) as Error & { retryable?: boolean };
          error.retryable = false;
          throw error;
        }
        if (payload.usage && typeof payload.usage === "object") {
          const u = payload.usage as Record<string, unknown>;
          const details = u.completion_tokens_details as Record<string, unknown> | undefined;
          usage = {
            inputTokens: typeof u.prompt_tokens === "number" ? u.prompt_tokens : 0,
            outputTokens: typeof u.completion_tokens === "number" ? u.completion_tokens : 0,
            totalTokens: typeof u.total_tokens === "number" ? u.total_tokens : 0,
            ...(typeof u.prompt_cache_hit_tokens === "number" ? { cacheReadTokens: u.prompt_cache_hit_tokens } : {}),
            ...(details && typeof details.reasoning_tokens === "number" ? { reasoningTokens: details.reasoning_tokens } : {})
          };
        }
        const choices = payload.choices as Array<Record<string, unknown>> | undefined;
        const choice = choices?.[0];
        if (!choice) return;
        if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
        const delta = (choice.delta ?? {}) as Record<string, unknown>;
        const piece = delta.content;
        if (typeof piece === "string" && piece !== "") {
          sawOutput = true;
          text += piece;
          onDelta?.({ type: "text", text: piece });
        }
        const thought = delta.reasoning_content ?? delta.reasoning;
        if (typeof thought === "string" && thought !== "") {
          sawOutput = true;
          reasoning += thought;
          onDelta?.({ type: "thinking", text: thought });
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const raw of delta.tool_calls as Array<Record<string, unknown>>) {
            sawOutput = true;
            const index = typeof raw.index === "number" ? raw.index : 0;
            let slot = calls.get(index);
            if (!slot) {
              slot = { id: typeof raw.id === "string" && raw.id !== "" ? raw.id : randomId("call"), name: "", arguments: "" };
              calls.set(index, slot);
            }
            if (typeof raw.id === "string" && raw.id !== "") slot.id = raw.id;
            const fn = raw.function as Record<string, unknown> | undefined;
            if (fn && typeof fn.name === "string") slot.name += fn.name;
            if (fn && typeof fn.arguments === "string") slot.arguments += fn.arguments;
          }
        }
      };

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (line === "" || !line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }
          handleChunk(payload);
        }
      }
      const tail = buffer.trim();
      if (tail.startsWith("data:")) {
        const data = tail.slice(5).trim();
        if (data !== "[DONE]") {
          try {
            handleChunk(JSON.parse(data) as Record<string, unknown>);
          } catch {
            // malformed tail is not worth failing the whole answer
          }
        }
      }

      const toolCalls: ToolCall[] = [...calls.values()].map((call) => {
        let args: Record<string, unknown> = {};
        try {
          const parsed = call.arguments && call.arguments.trim() !== "" ? (JSON.parse(call.arguments) as unknown) : {};
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        } catch {
          args = { __raw: call.arguments };
        }
        return { id: call.id, name: call.name, arguments: args };
      });
      return { text, reasoning, toolCalls, usage, finishReason };
    } catch (error) {
      lastError = error;
      const aborted = error instanceof Error && error.name === "AbortError";
      if (aborted) throw error;
      const retryable = (error as { retryable?: boolean }).retryable !== false;
      if (sawOutput || !retryable || attempt >= maxAttempts) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("模型请求失败");
}
