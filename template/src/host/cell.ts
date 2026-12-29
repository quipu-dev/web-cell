/**
 * The cell's host: sessions, context blocks, model turns, tool execution and
 * `apply`. One Cell instance belongs to one loaded bundle; when new source is
 * applied the site loads a fresh bundle with a fresh Cell after the turn ends.
 */
import { Vfs } from "./vfs.js";
import { SessionStore, sessionTitle, type SessionRecord } from "./session.js";
import { buildSystemPrompt, buildBlocks, renderBlock, blockDigest } from "./prompt.js";
import { streamChat, errorMessageOf, randomId, type ChatMessage } from "./model.js";
import { createTools, type ToolDef } from "./tools.js";
import { applyChanges, appendRunLog } from "./apply.js";
import { historyItems } from "./history.js";
import { resolveProfile } from "./config.js";
import type { CellCtx } from "./ctx.js";
import type { Catalog, Config, Item, SessionSummary } from "../shell/index.js";

export type CellEvent =
  | { type: "history" }
  | { type: "turn"; running: boolean }
  | { type: "delta"; delta: { type: "text" | "thinking"; text: string } }
  | { type: "tool"; phase: "call"; name: string; arguments: unknown; toolCallId?: string }
  | { type: "tool"; phase: "result"; name: string; ok: boolean; preview: string; toolCallId?: string }
  | {
      type: "context";
      block: string;
      label: string;
      mode: "load" | "update" | "event";
      text: string;
      change?: { added: string[]; removed: string[] };
    }
  | { type: "steer"; seq: number; text: string; time?: number }
  | { type: "usage"; input?: number; output?: number; total?: number; cacheRead?: number; reasoning?: number; model?: string }
  | { type: "error"; error: string };

const BLOCK_LABELS: Record<string, string> = {
  cell_identity: "细胞身份",
  project_instructions: "项目约定",
  tool_catalog: "工具目录",
  job: "后台任务"
};

function blockLabel(name: string): string {
  return BLOCK_LABELS[name] ?? name;
}

function lastTurnBoundary(records: SessionRecord[]): { type: "open" | "ended"; record: SessionRecord } | null {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]!;
    if (record.type === "turn/end") return { type: "ended", record };
    if (record.type === "turn/interrupt") return { type: "ended", record };
    if (record.type === "turn/start") return { type: "open", record };
  }
  return null;
}

export class Cell {
  readonly ctx: CellCtx;
  readonly cellId: string;
  readonly vfs: Vfs;
  readonly sessions: SessionStore;
  readonly tools: { tools: ToolDef[]; byName: Map<string, ToolDef>; activeWorkers: Set<() => void> };
  name: string;
  systemPrompt = buildSystemPrompt();
  sessionId = "";
  running = false;
  disposed = false;
  maxFailures: number | "off" = 4;
  #listeners = new Set<(event: CellEvent) => void>();
  #abort: AbortController | undefined;
  #turnId: string | undefined;
  #pendingSteer: SessionRecord[] = [];
  #reloadPending = false;

  constructor(ctx: CellCtx) {
    this.ctx = ctx;
    this.cellId = ctx.cellId;
    this.name = ctx.name;
    this.vfs = new Vfs(ctx.cellId);
    this.sessions = new SessionStore(this.vfs, ctx.cellId);
    this.tools = createTools({
      vfs: this.vfs,
      apply: () => this.applyNow()
    });
  }

  subscribe(listener: (event: CellEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  emit(event: CellEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("cell listener error", error);
      }
    }
  }

  async init(): Promise<void> {
    try {
      const identity = JSON.parse(await this.vfs.readText("agent.json")) as { name?: unknown };
      if (typeof identity.name === "string" && identity.name !== "") this.name = identity.name;
    } catch {
      // agent.json is optional at runtime; the site's name stands in
    }
    try {
      const cfg = JSON.parse(await this.vfs.readText("data/config.json")) as { maxFailures?: unknown };
      if (typeof cfg.maxFailures === "number" || cfg.maxFailures === "off") this.maxFailures = cfg.maxFailures;
    } catch {
      // defaults stand
    }
    this.sessionId = (await this.sessions.current()) ?? (await this.sessions.create());
    await this.#ensurePrompt();
    await this.ensureContext();
    await this.#resumeIfNeeded();
  }

  async #ensurePrompt(): Promise<void> {
    const records = await this.records();
    if (!records.some((record) => record.type === "session/prompt")) {
      await this.sessions.append(this.sessionId, "session/prompt", { text: this.systemPrompt });
    }
  }

  async records(): Promise<SessionRecord[]> {
    return this.sessions.read(this.sessionId);
  }

  async history(): Promise<Item[]> {
    return historyItems(await this.records());
  }

  async #resumeIfNeeded(): Promise<void> {
    const records = await this.records();
    const boundary = lastTurnBoundary(records);
    if (boundary === null) return;
    if (boundary.type === "ended" && boundary.record.data.reason === "reload") {
      const turnId = String(boundary.record.data.turnId ?? "");
      await this.sessions.append(this.sessionId, "turn/resume", { turnId, mode: "auto", reason: "reload" });
      void this.runTurn({ resume: true, turnId, reason: "reload" });
    }
  }

  async ensureContext(): Promise<void> {
    const blocks = await buildBlocks(this.vfs, { name: this.name, cellId: this.cellId }, this.tools.tools);
    const records = await this.records();
    const held = new Map<string, { digest?: unknown; names?: unknown }>();
    for (const record of records) {
      if (record.type !== "message/context") continue;
      const name = record.data.block;
      if (typeof name === "string" && name !== "" && record.data.mode !== "event") {
        held.set(name, { digest: record.data.digest, names: record.data.names });
      }
    }
    for (const block of blocks) {
      const digest = await blockDigest(block.body);
      const previous = held.get(block.name);
      if (previous !== undefined && previous.digest === digest) continue;
      const mode = previous === undefined ? "load" : "update";
      let change: { added: string[]; removed: string[] } | undefined;
      let summary = "";
      if (mode === "update" && Array.isArray(block.names)) {
        const before = Array.isArray(previous?.names) ? (previous!.names as string[]) : [];
        const added = block.names.filter((name) => !before.includes(name));
        const removed = before.filter((name) => !block.names!.includes(name));
        if (added.length > 0 || removed.length > 0) {
          change = { added, removed };
          summary = `新增 ${added.length > 0 ? added.join(", ") : "无"} · 移除 ${removed.length > 0 ? removed.join(", ") : "无"}\n`;
        }
      }
      const body = `${summary}${block.body}`;
      await this.sessions.append(this.sessionId, "message/context", {
        block: block.name,
        text: renderBlock(block.name, body, mode),
        mode,
        digest,
        ...(block.names === undefined ? {} : { names: block.names }),
        ...(change === undefined ? {} : { change })
      });
      this.emit({
        type: "context",
        block: block.name,
        label: blockLabel(block.name),
        mode,
        text: renderBlock(block.name, body, mode),
        ...(change === undefined ? {} : { change })
      });
    }
  }

  #machine() {
    return this.ctx.readMachineConfig();
  }

  getConfig(): Config {
    const machine = this.#machine();
    const profile = resolveProfile(machine);
    return {
      id: this.cellId,
      name: this.name,
      profile,
      modelSource: "machine",
      key: {
        status: machine.apiKey ? "configured" : "missing",
        source: machine.apiKey ? "file" : "none",
        name: "apiKey",
        ...(machine.apiKey ? {} : { message: "还没有填写模型 API Key（在主页的模型配置里填）" })
      },
      defaults: { provider: profile.provider, model: profile.model },
      maxFailures: this.maxFailures,
      ...(profile.contextWindow === undefined ? {} : { contextWindow: profile.contextWindow })
    };
  }

  getCatalog(): Catalog {
    const config = this.getConfig();
    return {
      providers: [
        {
          id: config.profile.provider,
          name: "浏览器直连",
          baseURL: config.profile.baseURL,
          apiKeyEnv: "apiKey",
          key: { status: config.key.status, source: config.key.source, name: config.key.name },
          models: [{ id: config.profile.model, name: config.profile.model }]
        }
      ],
      default: { provider: config.profile.provider, model: config.profile.model }
    };
  }

  saveModel(profile: { baseURL: string; model: string }): void {
    const machine = this.#machine();
    this.ctx.saveMachineConfig({ ...machine, baseURL: profile.baseURL, model: profile.model });
  }

  async saveMaxFailures(value: number | "off"): Promise<number | "off"> {
    this.maxFailures = value;
    let cfg: Record<string, unknown> = {};
    try {
      cfg = JSON.parse(await this.vfs.readText("data/config.json")) as Record<string, unknown>;
    } catch {
      cfg = {};
    }
    cfg.maxFailures = value;
    await this.vfs.writeText("data/config.json", `${JSON.stringify(cfg, null, 2)}\n`);
    return value;
  }

  async buildMessages(): Promise<ChatMessage[]> {
    const records = await this.records();
    const messages: ChatMessage[] = [];
    for (const record of records) {
      const data = record.data;
      if (record.type === "message/context") {
        messages.push({ role: "user", content: String(data.text ?? "") });
      } else if (record.type === "message/user") {
        const text = typeof data.text === "string" ? data.text : "";
        const content = data.steer === true ? `<softlet:interjection>\n${text}\n</softlet:interjection>` : text;
        messages.push({ role: "user", content });
      } else if (record.type === "message/notice") {
        if (data.silent === true) continue;
        const text = String(data.text ?? "");
        messages.push({ role: "user", content: text.includes("<softlet:") ? text : `（运行时通知）${text}` });
      } else if (record.type === "message/assistant") {
        const reasoning = typeof data.reasoning === "string" ? data.reasoning : "";
        const toolCalls = Array.isArray(data.toolCalls)
          ? (data.toolCalls as { id: string; name: string; arguments: Record<string, unknown> }[])
          : [];
        messages.push({
          role: "assistant",
          content: typeof data.text === "string" ? data.text : "",
          ...(reasoning === "" ? {} : { reasoning }),
          ...(toolCalls.length === 0 ? {} : { toolCalls })
        });
      } else if (record.type === "message/tool") {
        messages.push({
          role: "tool",
          toolCallId: String(data.toolCallId ?? ""),
          content: String(data.text ?? "")
        });
      }
    }
    return messages;
  }

  async #ensureSessionTitle(text: string): Promise<void> {
    const records = await this.records();
    if (records.some((record) => record.type === "session/title")) return;
    const title = sessionTitle(text);
    if (title === "") return;
    await this.sessions.append(this.sessionId, "session/title", { title });
  }

  async send(text: string): Promise<{ ok: boolean; error?: string }> {
    if (text.trim() === "") return { ok: false, error: "消息不能为空" };
    if (this.running) return { ok: false, error: "当前回合正在运行" };
    void this.runTurn({ user: true, text });
    return { ok: true };
  }

  stop(): void {
    if (!this.running || this.#abort === undefined) return;
    this.#abort.abort();
    for (const cancel of [...this.tools.activeWorkers]) cancel();
  }

  async steer(text: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.running) return { ok: false, error: "没有运行中的回合" };
    if (text.trim() === "") return { ok: false, error: "消息不能为空" };
    const record = await this.sessions.append(this.sessionId, "message/user", { text, steer: true });
    this.#pendingSteer.push(record);
    return { ok: true };
  }

  async continueTurn(): Promise<boolean> {
    if (this.running || this.disposed) return false;
    const records = await this.records();
    const boundary = lastTurnBoundary(records);
    if (!boundary || boundary.type !== "ended") return false;
    if (boundary.record.data.status !== "interrupted") return false;
    const reason = boundary.record.data.reason;
    if (reason !== "user" && reason !== "error") return false;
    const turnId = String(boundary.record.data.turnId ?? "");
    await this.sessions.append(this.sessionId, "message/notice", { text: "继续上一回合。" });
    await this.sessions.append(this.sessionId, "turn/resume", { turnId, mode: "manual", reason });
    void this.runTurn({ resume: true, turnId, reason });
    return true;
  }

  async #appendUnmatchedToolResults(turnId: string, note: string): Promise<void> {
    const records = await this.records();
    const answered = new Set<string>();
    for (const record of records) {
      if ((record.type === "tool/result" || record.type === "message/tool") && typeof record.data.toolCallId === "string") {
        answered.add(record.data.toolCallId);
      }
    }
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const record = records[i]!;
      if (record.type === "message/assistant" && Array.isArray(record.data.toolCalls)) {
        for (const call of record.data.toolCalls as { id?: string; name?: string }[]) {
          if (call && typeof call.id === "string" && !answered.has(call.id)) {
            const name = call.name ?? "unknown";
            await this.sessions.append(this.sessionId, "tool/result", { name, ok: false, preview: note, toolCallId: call.id });
            await this.sessions.append(this.sessionId, "message/tool", { toolCallId: call.id, name, text: note, isError: true });
            answered.add(call.id);
          }
        }
        break;
      }
    }
  }

  async runTurn(options: { user?: boolean; text?: string; resume?: boolean; turnId?: string; reason?: string }): Promise<void> {
    if (this.running || this.disposed) return;
    this.running = true;
    this.#abort = new AbortController();
    const signal = this.#abort.signal;
    let turnId = options.turnId;
    if (!turnId) {
      turnId = randomId("turn");
      const text = typeof options.text === "string" ? options.text : "";
      await this.sessions.append(this.sessionId, "turn/start", { turnId, text });
      await this.sessions.append(this.sessionId, "message/user", { text });
      await this.sessions.append(this.sessionId, "turn/user", { text });
      await this.#ensureSessionTitle(text);
    }
    this.#turnId = turnId;
    this.emit({ type: "turn", running: true });
    this.emit({ type: "history" });

    try {
      const machine = this.#machine();
      const profile = resolveProfile(machine);
      if (!machine.apiKey) throw new Error("还没有填写模型 API Key（在主页的模型配置里填）");

      for (;;) {
        if (this.disposed) break;
        await this.ensureContext();
        const steerSeqs = this.#pendingSteer.map((record) => record.seq);
        const steered = this.#pendingSteer;
        this.#pendingSteer = [];
        const messages = await this.buildMessages();
        await this.sessions.append(this.sessionId, "turn/request", { turnId, seqs: steerSeqs });
        for (const record of steered) {
          const text = typeof record.data.text === "string" ? record.data.text : "";
          this.emit({ type: "steer", seq: record.seq, text, time: record.time });
        }

        const result = await streamChat({
          profile,
          apiKey: machine.apiKey,
          sessionId: this.sessionId,
          system: this.systemPrompt,
          messages,
          tools: this.tools.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
          signal,
          onDelta: (delta) => this.emit({ type: "delta", delta })
        });

        await this.sessions.append(this.sessionId, "message/assistant", {
          text: result.text,
          ...(result.reasoning === "" ? {} : { reasoning: result.reasoning }),
          ...(result.toolCalls.length > 0 ? { toolCalls: result.toolCalls } : {}),
          model: profile.model
        });
        if (result.usage) {
          const usage = {
            input: result.usage.inputTokens ?? 0,
            output: result.usage.outputTokens ?? 0,
            total: result.usage.totalTokens ?? 0,
            ...(result.usage.cacheReadTokens === undefined ? {} : { cacheRead: result.usage.cacheReadTokens }),
            ...(result.usage.reasoningTokens === undefined ? {} : { reasoning: result.usage.reasoningTokens }),
            model: profile.model
          };
          await this.sessions.append(this.sessionId, "usage", usage);
          this.emit({ type: "usage", ...usage });
        }

        if (result.toolCalls.length === 0) {
          if (result.text !== "") await this.sessions.append(this.sessionId, "turn/assistant", { text: result.text });
          await this.sessions.append(this.sessionId, "turn/end", { turnId, status: "done" });
          this.running = false;
          this.emit({ type: "turn", running: false });
          this.emit({ type: "history" });
          this.#maybeReload();
          return;
        }

        for (const call of result.toolCalls) {
          if (this.disposed || signal.aborted) break;
          const toolCallId = call.id;
          this.emit({ type: "tool", phase: "call", name: call.name, arguments: call.arguments, toolCallId });
          await this.sessions.append(this.sessionId, "tool/call", { name: call.name, arguments: call.arguments, toolCallId });
          const tool = this.tools.byName.get(call.name);
          let output: { text: string; isError?: boolean; reload?: boolean };
          if (!tool) {
            output = { text: `未知工具：${call.name}`, isError: true };
          } else {
            try {
              output = await tool.run(call.arguments ?? {}, { signal, turnId: turnId!, toolCallId });
            } catch (error) {
              output = { text: errorMessageOf(error), isError: true };
            }
          }
          await this.sessions.append(this.sessionId, "tool/result", {
            name: call.name,
            ok: output.isError !== true,
            preview: output.text,
            toolCallId
          });
          await this.sessions.append(this.sessionId, "message/tool", {
            toolCallId,
            name: call.name,
            text: output.text,
            ...(output.isError === true ? { isError: true } : {})
          });
          this.emit({ type: "tool", phase: "result", name: call.name, ok: output.isError !== true, preview: output.text, toolCallId });
          if (output.reload === true) this.#reloadPending = true;
        }
      }
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      const message = errorMessageOf(error);
      await this.sessions.append(this.sessionId, "turn/end", {
        turnId,
        status: "interrupted",
        reason: aborted ? "user" : "error"
      });
      const notice = aborted ? "已停止这一回合。" : `这一轮中止：${message}`;
      await this.sessions.append(this.sessionId, "message/notice", { text: notice });
      await appendRunLog(this.vfs, `turn error: ${message}`).catch(() => undefined);
      if (!aborted) this.emit({ type: "error", error: message });
    } finally {
      this.running = false;
      this.#abort = undefined;
      this.#turnId = undefined;
      this.emit({ type: "turn", running: false });
      this.emit({ type: "history" });
      this.#maybeReload();
    }
  }

  #maybeReload(): void {
    if (!this.#reloadPending) return;
    this.#reloadPending = false;
    this.ctx.requestReload();
  }

  async applyNow(): Promise<{ text: string; isError?: boolean; reload?: boolean }> {
    const outcome = await applyChanges(this.vfs, this.ctx);
    if (!outcome.ok) return { text: outcome.text, isError: true };
    return { text: outcome.text, reload: true };
  }

  async listSessions(): Promise<SessionSummary[]> {
    const list = await this.sessions.list();
    return list.map((session) => ({
      id: session.id,
      state: "ok" as const,
      title: session.title,
      updatedAt: session.updatedAt,
      records: session.records,
      running: session.id === this.sessionId && this.running
    }));
  }

  async selectSession(id: string): Promise<void> {
    if (this.running) throw new Error("回合运行中，不能切换会话");
    await this.sessions.setCurrent(id);
    this.sessionId = id;
    await this.#ensurePrompt();
    await this.ensureContext();
    this.emit({ type: "history" });
  }

  async newSession(): Promise<string> {
    if (this.running) throw new Error("回合运行中，不能新建会话");
    const id = await this.sessions.create();
    this.sessionId = id;
    await this.#ensurePrompt();
    await this.ensureContext();
    this.emit({ type: "history" });
    return id;
  }

  async deleteSession(id: string): Promise<void> {
    if (this.running) throw new Error("回合运行中，不能删除会话");
    await this.sessions.delete(id);
    if (id === this.sessionId) {
      this.sessionId = (await this.sessions.current()) ?? (await this.sessions.create());
      await this.#ensurePrompt();
      await this.ensureContext();
      this.emit({ type: "history" });
    }
  }

  async renameSession(id: string, title: string): Promise<void> {
    await this.sessions.rename(id, title);
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    for (const cancel of [...this.tools.activeWorkers]) cancel();
    this.#listeners.clear();
  }
}

export function createCell(ctx: CellCtx): Cell {
  return new Cell(ctx);
}
