/**
 * The cell's host: sessions, context blocks, model turns, tool execution and
 * `apply`. One Cell instance is one host generation; `apply` prepares a new
 * one through the site runtime, and the turn that called it hands off after
 * its current tool step. The page is a separate generation and keeps running
 * behind the stable cell runtime.
 */
import { Vfs } from "./vfs.js";
import { sessionTitle, type SessionRecord } from "./session.js";
import { SessionClient } from "./session-client.js";
import { buildSystemPrompt, buildBlocks, renderBlock, blockDigest, frozenPromptText } from "./prompt.js";
import { streamChat, errorMessageOf, randomId, type ChatContentPart, type ChatMessage } from "./model.js";
import { createTools, type ToolDef, type ToolResult } from "./tools.js";
import { TestRunner } from "./test-runner.js";
import { applyChanges, appendRunLog } from "./apply.js";
import { historyDelta } from "./history.js";
import { projectConversation, trailingDraft } from "./conversation.js";
import { pendingSteers } from "./inbox.js";
import {
  canResume,
  interruptionReason,
  isOpen,
  isResumable,
  lastTurn,
  MAX_AUTO_RESUME,
  resumeCount,
  resumeLimit,
  type ResumeMode,
  type ResumeReason
} from "./turn.js";
import { resumeNotice } from "./resume-notice.js";
import { AttachmentStore, imageRefList, type ImageRef } from "./attachments.js";
import {
  MACHINE_FILES,
  parseModelProfile,
  patchCellConfig,
  readCatalog,
  readSettings,
  viewCatalog,
  viewConfig
} from "./config.js";
import type { CellCtx } from "./ctx.js";
import type { ApplyResult, CellEvent, HistoryDelta } from "../contract.js";
import type { Catalog, Config, Item, SessionSummary, ToolImage } from "../shell/index.js";

const BLOCK_LABELS: Record<string, string> = {
  cell_identity: "细胞身份",
  project_instructions: "项目约定",
  tool_catalog: "工具目录"
};

function blockLabel(name: string): string {
  return BLOCK_LABELS[name] ?? name;
}

/** A route that declares no modalities accepts images; a text-only one gets placeholders. */
function acceptsImages(profile: { inputModalities?: readonly string[] }): boolean {
  const modalities = profile.inputModalities;
  return !Array.isArray(modalities) || modalities.includes("image");
}

/** Stable wording for a picture the current route does not receive. */
function omittedImageText(ref: ImageRef): string {
  return `[图片已省略：当前模型不接收图片（${ref.mediaType}，${ref.width}×${ref.height}）]`;
}

export class Cell {
  readonly ctx: CellCtx;
  readonly cellId: string;
  readonly vfs: Vfs;
  readonly sessions: SessionClient;
  readonly attachments: AttachmentStore;
  readonly tools: {
    tools: ToolDef[];
    byName: Map<string, ToolDef>;
    activeWorkers: Map<string, () => void>;
    dispose(): void;
  };
  readonly testRunner: TestRunner;
  name: string;
  systemPrompt = buildSystemPrompt();
  sessionId = "";
  running = false;
  disposed = false;
  #listeners = new Set<(event: CellEvent) => void>();
  #abort: AbortController | undefined;
  #turnId: string | undefined;
  #handoffPending = false;
  #applyQueue: Promise<unknown> = Promise.resolve();

  constructor(ctx: CellCtx) {
    this.ctx = ctx;
    this.cellId = ctx.cellId;
    this.name = ctx.name;
    this.vfs = new Vfs(ctx.cellId);
    this.sessions = new SessionClient(this.vfs, ctx.cellId);
    this.attachments = new AttachmentStore(this.vfs);
    this.testRunner = new TestRunner(this.vfs, (entry, options) => ctx.runTestFile(entry, options));
    this.tools = createTools({
      vfs: this.vfs,
      attachments: this.attachments,
      apply: (context) => this.applyNow({ fromTool: context !== undefined }),
      runTests: (options, signal) => this.testRunner.run(options, signal)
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

  /** Read the identity and open the current session without starting work. */
  async load(): Promise<void> {
    try {
      const identity = JSON.parse(await this.vfs.readText("agent.json")) as { name?: unknown };
      if (typeof identity.name === "string" && identity.name !== "") this.name = identity.name;
    } catch {
      // agent.json is optional at runtime; the site's name stands in
    }
    const pointer = await this.sessions.current();
    let id: string | undefined;
    if (pointer !== undefined) {
      const info = await this.#inspectSession(pointer);
      if (info !== undefined && (info.state === "ok" || info.state === "invalid-records")) id = pointer;
    }
    this.sessionId = id ?? (await this.sessions.create());
  }

  async #inspectSession(id = this.sessionId) {
    try {
      return await this.sessions.inspect(id);
    } catch {
      return undefined;
    }
  }

  /** A session with a type outside its format's vocabulary is readable but not writable. */
  async #writable(): Promise<boolean> {
    return (await this.#inspectSession())?.state === "ok";
  }

  /** Install the prompt, refresh context blocks and recover an unfinished turn. */
  async activate(): Promise<void> {
    await this.#ensurePrompt();
    await this.ensureContext();
    await this.#resumeIfNeeded();
  }

  async init(): Promise<void> {
    await this.load();
    await this.activate();
  }

  /**
   * The prompt this session uses: its frozen `session/prompt` snapshot when one
   * exists, otherwise a fresh one recorded now. The model request and the
   * transcript head must read the same text even after a host generation swap
   * with a newer prompt; a frozen snapshot is never rewritten.
   */
  async #ensurePrompt(): Promise<string> {
    const records = await this.records();
    const frozen = frozenPromptText(records);
    if (frozen !== undefined) return frozen;
    if (!(await this.#writable())) return this.systemPrompt;
    await this.sessions.append(this.sessionId, "session/prompt", { text: this.systemPrompt });
    return this.systemPrompt;
  }

  async records(): Promise<SessionRecord[]> {
    return this.sessions.read(this.sessionId);
  }

  async history(after?: number): Promise<HistoryDelta> {
    const delta = historyDelta(await this.records(), after);
    return {
      head: await this.#withImageUrls(delta.head),
      prefix: delta.prefix,
      items: await this.#withImageUrls(delta.items),
      cursor: delta.cursor
    };
  }

  /** Admit one picture into the cell's attachment store; returns its durable reference. */
  async admitAttachment(data: Uint8Array, name?: string): Promise<ImageRef> {
    return this.attachments.admit(data, name);
  }

  /** Data URL for drawing an admitted picture in the page; empty when missing. */
  async attachmentUrl(id: string): Promise<string> {
    return this.attachments.dataUrl(id);
  }

  /** The same ToolImages with `url` filled from the attachment store. */
  async #withUrls(images: ToolImage[]): Promise<ToolImage[]> {
    const out: ToolImage[] = [];
    for (const image of images) {
      const url = await this.attachments.dataUrl(image.id);
      out.push(url === "" ? image : { ...image, url });
    }
    return out;
  }

  async #withImageUrls(items: Item[]): Promise<Item[]> {
    const out: Item[] = [];
    for (const item of items) {
      if (item.kind === "user" && item.images !== undefined) {
        out.push({ ...item, images: await this.#withUrls(item.images) });
      } else if (item.kind === "tool" && item.phase === "result" && item.image !== undefined) {
        const [image] = await this.#withUrls([item.image]);
        out.push({ ...item, ...(image === undefined ? {} : { image }) });
      } else {
        out.push(item);
      }
    }
    return out;
  }

  async #resolveImages(images: { id: unknown }[] | undefined): Promise<ImageRef[]> {
    const refs: ImageRef[] = [];
    for (const image of images ?? []) {
      if (typeof image?.id !== "string") continue;
      try {
        if (await this.attachments.has(image.id)) refs.push(await this.attachments.describe(image.id));
      } catch {
        // An id the store does not hold never enters the log.
      }
    }
    return refs;
  }

  async #resumeIfNeeded(): Promise<void> {
    if (!(await this.#writable())) return;
    const records = await this.records();
    const turn = lastTurn(records);
    if (turn === undefined) return;
    let mode: ResumeMode;
    let reason: ResumeReason;
    if (isOpen(turn)) {
      await this.#appendUnmatchedToolResults("结果未知：回合被中断（页面刷新/崩溃）");
      await this.sessions.append(this.sessionId, "turn/interrupt", { turnId: turn.turnId, reason: "crash" });
      // Close the turn the dead page left open before deciding whether to
      // continue it, so an exhausted budget leaves it resumable by hand.
      await this.sessions.append(this.sessionId, "turn/end", {
        turnId: turn.turnId,
        status: "interrupted",
        reason: "crash"
      });
      mode = "auto";
      reason = "crash";
    } else if (turn.end?.status === "interrupted") {
      if (turn.end.reason === "reload") {
        mode = "reload";
        reason = "reload";
      } else if (turn.end.reason === "crash") {
        mode = "auto";
        reason = "crash";
      } else {
        // A reader's stop and an error wait for an explicit continue.
        return;
      }
    } else {
      return;
    }
    if (mode === "auto") {
      const allowed = canResume(turn, "auto");
      if (!allowed.ok) {
        await this.sessions.append(this.sessionId, "turn/abandon", { turnId: turn.turnId, reason: "limit" });
        await this.sessions.append(this.sessionId, "message/notice", {
          text: `自动续跑已停止：这个回合已经自动续跑 ${MAX_AUTO_RESUME} 次。可以手动继续。`
        });
        return;
      }
    }
    const limit = mode === "auto" ? resumeLimit("auto") : undefined;
    const modeAttempt = mode === "auto" ? resumeCount(turn, "auto") + 1 : undefined;
    const notice = resumeNotice({
      reason,
      mode,
      ...(modeAttempt === undefined ? {} : { attempt: modeAttempt }),
      ...(limit === undefined ? {} : { limit }),
      hasDraft: trailingDraft(records) !== ""
    });
    const silent = mode === "reload";
    await this.sessions.append(this.sessionId, "message/notice", { text: notice, ...(silent ? { silent: true } : {}) });
    await this.sessions.append(this.sessionId, "turn/resume", {
      turnId: turn.turnId,
      mode,
      reason,
      attempt: turn.attempts + 1
    });
    void this.runTurn({ resume: true, turnId: turn.turnId, reason });
  }

  async ensureContext(): Promise<void> {
    if (!(await this.#writable())) return;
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

  async getConfig(): Promise<Config> {
    const view = await viewConfig(this.vfs, { id: this.cellId, name: this.name });
    return view.config;
  }

  async getCatalog(): Promise<Catalog> {
    return viewCatalog(this.vfs);
  }

  /** Pin this cell to a complete profile (written to `config.json`). */
  async saveModel(profile: { provider: string; baseURL: string; model: string; reasoning?: "auto" | "on" | "off"; [key: string]: unknown }): Promise<void> {
    const parsed = parseModelProfile(profile);
    if (!parsed.ok) throw new Error(`model 无效：${parsed.errors.join("；")}`);
    await patchCellConfig(this.vfs, (current) => ({ ...current, model: parsed.profile }));
  }

  /** Drop the pin so this cell follows the machine default again. */
  async followDefault(): Promise<{ profile: Config["profile"]; modelSource: Config["modelSource"] }> {
    await patchCellConfig(this.vfs, (current) => {
      const next = { ...current };
      delete next.model;
      return next;
    });
    const config = await this.getConfig();
    return { profile: config.profile, modelSource: config.modelSource };
  }

  /** Write the machine default (`config/settings.json`); the choice must exist in models.json. */
  async saveDefaults(defaults: { provider: string; model: string; thinkingLevel?: string }): Promise<void> {
    const catalog = await readCatalog(this.vfs);
    const provider = catalog.providers.find((entry) => entry.id === defaults.provider);
    if (provider === undefined) throw new Error(`models.json 里没有 provider ${defaults.provider}`);
    if (!provider.models.some((entry) => entry.id === defaults.model)) {
      throw new Error(`provider ${provider.id} 里没有 model ${defaults.model}`);
    }
    const existing = await readSettings(this.vfs);
    if (existing.error !== undefined && existing.settings === undefined) {
      const raw = await this.vfs.readText(MACHINE_FILES.settings).catch(() => "");
      if (raw.trim() !== "") throw new Error(existing.error);
    }
    let current: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(await this.vfs.readText(MACHINE_FILES.settings)) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
    } catch {
      current = {};
    }
    current.defaultProvider = defaults.provider;
    current.defaultModel = defaults.model;
    if (defaults.thinkingLevel === undefined) delete current.defaultThinkingLevel;
    else current.defaultThinkingLevel = defaults.thinkingLevel;
    await this.vfs.writeText(MACHINE_FILES.settings, `${JSON.stringify(current, null, 2)}\n`);
  }

  async saveMaxFailures(value: number | "off"): Promise<number | "off"> {
    await patchCellConfig(this.vfs, (current) => ({ ...current, maxFailures: value }));
    return value;
  }

  /**
   * User content on the wire: the plain string when there are no pictures (the
   * request prefix stays unchanged), OpenAI content parts when there are.
   */
  async #userContent(
    text: string,
    images: ImageRef[] | undefined,
    profile: { inputModalities?: readonly string[] }
  ): Promise<string | ChatContentPart[]> {
    if (images === undefined || images.length === 0) return text;
    const parts: ChatContentPart[] = [];
    if (text !== "") parts.push({ type: "text", text });
    const vision = acceptsImages(profile);
    for (const ref of images) {
      const url = vision ? await this.attachments.dataUrl(ref.id) : "";
      if (url === "") parts.push({ type: "text", text: omittedImageText(ref) });
      else parts.push({ type: "image_url", image_url: { url } });
    }
    return parts;
  }

  /** A tool result that names a picture: text, or parts when the route takes it. */
  async #toolContent(
    text: string,
    image: ImageRef | undefined,
    profile: { inputModalities?: readonly string[] }
  ): Promise<string | ChatContentPart[]> {
    if (image === undefined) return text;
    const url = acceptsImages(profile) ? await this.attachments.dataUrl(image.id) : "";
    if (url === "") return text === "" ? omittedImageText(image) : `${text}\n${omittedImageText(image)}`;
    const parts: ChatContentPart[] = [];
    if (text !== "") parts.push({ type: "text", text });
    parts.push({ type: "image_url", image_url: { url } });
    return parts;
  }

  async #messagesFrom(
    records: SessionRecord[],
    profile: { model?: string; inputModalities?: readonly string[] }
  ): Promise<ChatMessage[]> {
    const messages: ChatMessage[] = [];
    for (const message of projectConversation(records, profile.model === undefined ? {} : { model: profile.model })) {
      if (message.role === "user") {
        messages.push({ role: "user", content: await this.#userContent(message.text, message.images, profile) });
      } else if (message.role === "assistant") {
        messages.push({
          role: "assistant",
          content: message.text ?? "",
          ...(message.reasoning === undefined ? {} : { reasoning: message.reasoning }),
          ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls })
        });
      } else {
        messages.push({
          role: "tool",
          toolCallId: message.toolCallId,
          content: await this.#toolContent(message.text, message.isError === true ? undefined : message.image, profile)
        });
      }
    }
    return messages;
  }

  async buildMessages(profile: { model?: string; inputModalities?: readonly string[] } = {}): Promise<ChatMessage[]> {
    return this.#messagesFrom(await this.records(), profile);
  }

  async #ensureSessionTitle(text: string): Promise<void> {
    const records = await this.records();
    if (records.some((record) => record.type === "session/title")) return;
    const title = sessionTitle(text);
    if (title === "") return;
    await this.sessions.append(this.sessionId, "session/title", { title });
  }

  async send(text: string, images?: { id: string }[]): Promise<{ ok: boolean; error?: string }> {
    if (this.running) return { ok: false, error: "当前回合正在运行" };
    if (!(await this.#writable())) return { ok: false, error: "这个会话里有本格式不允许的记录类型，只能查看，不能继续写入" };
    const refs = await this.#resolveImages(images);
    if (text.trim() === "" && refs.length === 0) return { ok: false, error: "消息不能为空" };
    void this.runTurn({ user: true, text, images: refs });
    return { ok: true };
  }

  stop(): void {
    if (!this.running || this.#abort === undefined) return;
    this.#abort.abort();
    for (const cancel of [...this.tools.activeWorkers.values()]) cancel();
  }

  /** Stop one running tool call (the js Worker) without stopping the turn. */
  cancelTool(toolCallId: string): boolean {
    const cancel = this.tools.activeWorkers.get(toolCallId);
    if (cancel === undefined) return false;
    cancel();
    return true;
  }

  async steer(text: string, images?: { id: string }[]): Promise<{ ok: boolean; error?: string }> {
    if (!this.running) return { ok: false, error: "没有运行中的回合" };
    if (!(await this.#writable())) return { ok: false, error: "这个会话里有本格式不允许的记录类型，只能查看，不能继续写入" };
    const refs = await this.#resolveImages(images);
    if (text.trim() === "" && refs.length === 0) return { ok: false, error: "消息不能为空" };
    await this.sessions.append(this.sessionId, "message/user", {
      text,
      steer: true,
      ...(refs.length === 0 ? {} : { images: refs })
    });
    return { ok: true };
  }

  async continueTurn(): Promise<boolean> {
    if (this.running || this.disposed) return false;
    if (!(await this.#writable())) return false;
    const records = await this.records();
    const turn = lastTurn(records);
    if (turn === undefined || !isResumable(turn) || isOpen(turn)) return false;
    if (turn.end?.status !== "interrupted") return false;
    const mode: ResumeMode = "manual";
    const reason = interruptionReason(turn, mode);
    await this.#appendUnmatchedToolResults("结果未知：回合被中断（用户停止/出错）");
    const updated = await this.records();
    const notice = resumeNotice({ reason, mode, hasDraft: trailingDraft(updated) !== "" });
    await this.sessions.append(this.sessionId, "message/notice", { text: notice });
    await this.sessions.append(this.sessionId, "turn/resume", {
      turnId: turn.turnId,
      mode,
      reason,
      attempt: turn.attempts + 1
    });
    void this.runTurn({ resume: true, turnId: turn.turnId, reason });
    return true;
  }

  async #appendUnmatchedToolResults(note: string): Promise<void> {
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

  async runTurn(options: {
    user?: boolean;
    text?: string;
    images?: ImageRef[];
    resume?: boolean;
    turnId?: string;
    reason?: string;
  }): Promise<void> {
    if (this.running || this.disposed) return;
    this.running = true;
    this.#abort = new AbortController();
    const signal = this.#abort.signal;
    const system = await this.#ensurePrompt();
    // The history this run projects at its start. A steering sentence at or
    // below it is already in the conversation; only a later one is pending.
    const baseline = (await this.records()).at(-1)?.seq ?? 0;
    let turnId = options.turnId;
    if (!turnId) {
      turnId = randomId("turn");
      const text = typeof options.text === "string" ? options.text : "";
      const imageFields = Array.isArray(options.images) && options.images.length > 0 ? { images: options.images } : {};
      await this.sessions.append(this.sessionId, "turn/start", { turnId, text, ...imageFields });
      await this.sessions.append(this.sessionId, "message/user", { text, ...imageFields });
      await this.sessions.append(this.sessionId, "turn/user", { text, ...imageFields });
      await this.#ensureSessionTitle(text);
    }
    this.#turnId = turnId;
    this.emit({ type: "turn", running: true });
    this.emit({ type: "history" });

    // Failed tool observations in this turn; compared with the cell's
    // maxFailures setting (BasicPolicy's max_failures_reached).
    let failures = 0;
    let handoff = false;

    // Streaming drafts: a page that reloads mid-turn still shows what has
    // streamed so far. A finished message owns its draft by draftId.
    const runId = `run-${Date.now()}`;
    let draftId = 0;
    let draftText = "";
    let draftThinking = "";
    let lastFlush = 0;
    let flushQueue: Promise<void> = Promise.resolve();
    const flushDraft = (force = false): void => {
      if (!force && Date.now() - lastFlush < 400) return;
      if (draftText === "" && draftThinking === "") return;
      lastFlush = Date.now();
      const text = draftText;
      const thinking = draftThinking;
      draftText = "";
      draftThinking = "";
      const id = `${runId}:${draftId}`;
      flushQueue = flushQueue
        .then(async () => {
          await this.sessions.append(this.sessionId, "assistant/partial", { runId, draftId: id, text, thinking });
        })
        .catch(() => undefined);
    };

    try {
      for (;;) {
        if (this.disposed) break;
        const view = await viewConfig(this.vfs, { id: this.cellId, name: this.name });
        if (view.config.error !== undefined) throw new Error(view.config.error);
        if (view.credential.status !== "configured" || view.credential.value === undefined) {
          throw new Error(view.credential.message ?? "缺少模型密钥");
        }
        const profile = view.profile;
        await this.ensureContext();
        const records = await this.records();
        const pending = pendingSteers(records, baseline);
        const seqs = pending.map((record) => record.seq);
        // Project with the request record this request is about to write, so
        // the steering sentences it carries land at this request's boundary.
        const withRequest: SessionRecord[] = [
          ...records,
          {
            type: "turn/request",
            seq: (records.at(-1)?.seq ?? 0) + 1,
            time: Date.now(),
            data: { turnId, seqs }
          }
        ];
        const messages = await this.#messagesFrom(withRequest, profile);
        await this.sessions.append(this.sessionId, "turn/request", { turnId, seqs });
        for (const record of pending) {
          const text = typeof record.data.text === "string" ? record.data.text : "";
          const refs = imageRefList(record.data.images);
          const images = refs === undefined ? undefined : await this.#withUrls(refs);
          this.emit({
            type: "steer",
            seq: record.seq,
            text,
            time: record.time,
            ...(images === undefined || images.length === 0 ? {} : { images })
          });
        }

        const result = await streamChat({
          profile,
          apiKey: view.credential.value,
          sessionId: this.sessionId,
          system,
          messages,
          tools: this.tools.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
          signal,
          onDelta: (delta) => {
            if (delta.type === "text") draftText += delta.text;
            else draftThinking += delta.text;
            flushDraft();
            this.emit({ type: "delta", delta });
          }
        });

        flushDraft(true);
        await flushQueue;
        await this.sessions.append(this.sessionId, "message/assistant", {
          text: result.text,
          ...(result.reasoning === "" ? {} : { reasoning: result.reasoning }),
          ...(result.toolCalls.length > 0 ? { toolCalls: result.toolCalls } : {}),
          model: profile.model,
          draftId: `${runId}:${draftId}`
        });
        draftId += 1;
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
          return;
        }

        for (const call of result.toolCalls) {
          if (this.disposed || signal.aborted) break;
          const toolCallId = call.id;
          this.emit({ type: "tool", phase: "call", name: call.name, arguments: call.arguments, toolCallId });
          await this.sessions.append(this.sessionId, "tool/call", { name: call.name, arguments: call.arguments, toolCallId });
          const tool = this.tools.byName.get(call.name);
          let output: ToolResult;
          if (!tool) {
            output = { text: `未知工具：${call.name}`, isError: true };
          } else {
            try {
              output = await tool.run(call.arguments ?? {}, { signal, turnId: turnId!, toolCallId });
            } catch (error) {
              output = { text: errorMessageOf(error), isError: true };
            }
          }
          const resultImage = output.isError === true ? undefined : output.image;
          const imageFields =
            resultImage === undefined
              ? {}
              : {
                  image: resultImage,
                  ...(output.sourcePath === undefined ? {} : { sourcePath: output.sourcePath })
                };
          await this.sessions.append(this.sessionId, "tool/result", {
            name: call.name,
            ok: output.isError !== true,
            preview: output.text,
            toolCallId,
            ...imageFields
          });
          await this.sessions.append(this.sessionId, "message/tool", {
            toolCallId,
            name: call.name,
            text: output.text,
            ...(resultImage === undefined ? {} : { image: resultImage }),
            ...(output.isError === true ? { isError: true } : {})
          });
          const liveUrl =
            resultImage === undefined ? "" : await this.attachments.dataUrl(resultImage.id);
          const liveImage =
            resultImage === undefined
              ? undefined
              : {
                  id: resultImage.id,
                  mediaType: resultImage.mediaType,
                  width: resultImage.width,
                  height: resultImage.height,
                  ...(liveUrl === "" ? {} : { url: liveUrl })
                };
          this.emit({
            type: "tool",
            phase: "result",
            name: call.name,
            ok: output.isError !== true,
            preview: output.text,
            toolCallId,
            ...(liveImage === undefined ? {} : { image: liveImage }),
            ...(liveImage !== undefined && output.sourcePath !== undefined ? { sourcePath: output.sourcePath } : {})
          });
          if (output.handoff === true) this.#handoffPending = true;
          if (output.isError === true) failures += 1;
          const failureLimit = view.config.maxFailures;
          if (typeof failureLimit === "number" && failures >= failureLimit) break;
        }
        if (this.#handoffPending) {
          this.#handoffPending = false;
          await this.sessions.append(this.sessionId, "turn/end", {
            turnId,
            status: "interrupted",
            reason: "reload"
          });
          handoff = true;
          return;
        }
        const failureLimit = view.config.maxFailures;
        if (typeof failureLimit === "number" && failures >= failureLimit) {
          await this.sessions.append(this.sessionId, "message/notice", {
            text: `连续失败达到上限（${failureLimit} 次），本轮停止：max_failures_reached。`
          });
          await this.sessions.append(this.sessionId, "turn/end", {
            turnId,
            status: "failed",
            reason: "max_failures_reached"
          });
          return;
        }
      }
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      flushDraft(true);
      await flushQueue;
      // Unloaded mid-turn (navigating away / swapping bundles): leave the turn
      // open so the next instance recovers it as a crash.
      if (this.disposed) return;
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
      if (handoff) await this.ctx.finishHandoff();
    }
  }

  applyNow(options: { fromTool?: boolean } = {}): Promise<ApplyResult> {
    const run = this.#applyQueue.then(async (): Promise<ApplyResult> => {
      if (this.disposed) return { ok: false, isError: true, text: "宿主已退役，无法 apply" };
      return applyChanges(this.vfs, this.ctx, options);
    });
    this.#applyQueue = run.catch(() => undefined);
    return run;
  }

  async listSessions(): Promise<SessionSummary[]> {
    const list = await this.sessions.list();
    return list.map((session) => ({
      id: session.id,
      state: session.state,
      ...(session.format === undefined ? {} : { format: session.format }),
      ...(session.title === undefined ? {} : { title: session.title }),
      ...(session.createdAt === undefined ? {} : { createdAt: session.createdAt }),
      ...(session.updatedAt === undefined ? {} : { updatedAt: session.updatedAt }),
      ...(session.records === undefined ? {} : { records: session.records }),
      ...(session.unknownTypes === undefined ? {} : { unknownTypes: session.unknownTypes }),
      running: session.id === this.sessionId && this.running
    }));
  }

  async selectSession(id: string): Promise<void> {
    if (this.running) throw new Error("回合运行中，不能切换会话");
    const info = await this.sessions.inspect(id);
    if (info.state !== "ok" && info.state !== "invalid-records") {
      throw new Error("这个会话的文件本版本读不了：未打开，也未修改");
    }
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
    const info = await this.sessions.inspect(id);
    if (info.state !== "ok") throw new Error("这个会话只读（读不了或含词表外记录），不能改名");
    await this.sessions.rename(id, title);
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    for (const cancel of [...this.tools.activeWorkers.values()]) cancel();
    this.tools.dispose();
    this.sessions.dispose();
    this.#listeners.clear();
  }
}

export function createCell(ctx: CellCtx): Cell {
  return new Cell(ctx);
}
