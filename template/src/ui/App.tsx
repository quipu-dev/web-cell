import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CellShell,
  hostStatus,
  type Catalog,
  type Config,
  type Defaults,
  type Item,
  type JobOutput,
  type JobSummary,
  type ModelProfile,
  type OutboxItem,
  type SessionSummary,
  type Theme,
  type ToolImage
} from "../shell/index.js";
import { applyChatEvent } from "./live.js";
import { applyTheme, readTheme, saveTheme } from "./theme.js";
import type { Cell, CellEvent } from "../host/cell.js";
import type { CellCtx } from "../host/ctx.js";
import Stage from "../stage/App.js";

const NO_JOBS: JobSummary[] = [];

function eventToChat(event: CellEvent): Parameters<typeof applyChatEvent>[1] | undefined {
  if (event.type === "delta") return event.delta;
  if (event.type === "tool") return event;
  if (event.type === "context") {
    return {
      type: "context",
      block: event.block,
      label: event.label,
      mode: event.mode,
      text: event.text,
      ...(event.change === undefined ? {} : { change: event.change })
    };
  }
  if (event.type === "steer") return event;
  if (event.type === "usage") {
    return {
      type: "usage",
      ...(event.input === undefined ? {} : { input: event.input }),
      ...(event.output === undefined ? {} : { output: event.output }),
      ...(event.total === undefined ? {} : { total: event.total }),
      ...(event.cacheRead === undefined ? {} : { cacheRead: event.cacheRead }),
      ...(event.reasoning === undefined ? {} : { reasoning: event.reasoning }),
      ...(event.model === undefined ? {} : { model: event.model })
    };
  }
  if (event.type === "error") return { type: "error", error: event.error };
  return undefined;
}

export function App(props: { ctx: CellCtx; cell: Cell }) {
  const { ctx, cell } = props;
  const [config, setConfig] = useState<Config | undefined>(undefined);
  const [catalog, setCatalog] = useState<Catalog | undefined>(undefined);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [current, setCurrent] = useState(cell.sessionId);
  const [items, setItems] = useState<Item[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const alive = useRef(true);

  const refreshConfig = useCallback(async () => {
    const [nextConfig, nextCatalog] = await Promise.all([cell.getConfig(), cell.getCatalog()]);
    if (!alive.current) return;
    setConfig(nextConfig);
    setCatalog(nextCatalog);
  }, [cell]);

  const refreshSessions = useCallback(async () => {
    const list = await cell.listSessions();
    if (!alive.current) return;
    setSessions(list);
    setCurrent(cell.sessionId);
  }, [cell]);

  const reloadHistory = useCallback(async () => {
    const next = await cell.history();
    if (alive.current) setItems(next);
  }, [cell]);

  useEffect(() => {
    alive.current = true;
    const unsubscribe = cell.subscribe((event) => {
      if (event.type === "turn") {
        setStreaming(event.running);
        setRunning(event.running);
        return;
      }
      if (event.type === "history") {
        void reloadHistory();
        void refreshSessions();
        return;
      }
      if (event.type === "error") {
        setError(event.error);
      }
      const chat = eventToChat(event);
      if (chat !== undefined) setItems((previous) => applyChatEvent(previous, chat));
    });
    void reloadHistory();
    void refreshSessions();
    void refreshConfig();
    return () => {
      alive.current = false;
      unsubscribe();
    };
  }, [cell, reloadHistory, refreshSessions, refreshConfig]);

  const imageRefs = (images?: ToolImage[]): { id: string }[] =>
    (images ?? []).flatMap((image) => ("id" in image ? [{ id: image.id }] : []));

  const send = async (text: string, images?: ToolImage[]): Promise<boolean> => {
    setError(undefined);
    const result = await cell.send(text, imageRefs(images));
    if (!result.ok) {
      setError(result.error);
      return false;
    }
    return true;
  };

  const steer = async (text: string, images?: ToolImage[]): Promise<void> => {
    const result = await cell.steer(text, imageRefs(images));
    if (!result.ok) setError(result.error);
  };

  const attach = async (file: File, name?: string): Promise<ToolImage> => {
    const data = new Uint8Array(await file.arrayBuffer());
    const ref = await cell.admitAttachment(data, name ?? file.name);
    const url = await cell.attachmentUrl(ref.id);
    return {
      id: ref.id,
      mediaType: ref.mediaType,
      width: ref.width,
      height: ref.height,
      ...(url === "" ? {} : { url })
    };
  };

  const stop = (): void => cell.stop();
  const cancelTool = (toolCallId: string): void => {
    cell.cancelTool(toolCallId);
  };
  const resume = (): void => void cell.continueTurn();

  const selectSession = async (id: string): Promise<void> => {
    await cell.selectSession(id);
    await refreshSessions();
    await reloadHistory();
  };
  const newSession = async (): Promise<void> => {
    await cell.newSession();
    await refreshSessions();
    await reloadHistory();
  };
  const deleteSession = async (id: string): Promise<void> => {
    await cell.deleteSession(id);
    await refreshSessions();
    await reloadHistory();
  };
  const renameSession = async (id: string, title: string): Promise<void> => {
    await cell.renameSession(id, title);
    await refreshSessions();
  };

  const saveModel = async (profile: ModelProfile): Promise<ModelProfile> => {
    await cell.saveModel(profile);
    await refreshConfig();
    return (await cell.getConfig()).profile;
  };
  const followDefault = async (): Promise<ModelProfile> => {
    const result = await cell.followDefault();
    await refreshConfig();
    return result.profile;
  };
  const saveDefaults = async (defaults: Defaults): Promise<void> => {
    await cell.saveDefaults({
      provider: defaults.provider,
      model: defaults.model,
      ...(defaults.thinkingLevel === undefined ? {} : { thinkingLevel: defaults.thinkingLevel })
    });
    await refreshConfig();
  };
  const savePort = async (_port: number): Promise<number> => {
    throw new Error("浏览器 cell 没有端口");
  };
  const saveMaxFailures = async (value: number | "off"): Promise<number | "off"> => {
    const saved = await cell.saveMaxFailures(value);
    await refreshConfig();
    return saved;
  };
  const apply = async (): Promise<{ ok: boolean; revision?: number; log?: string }> => {
    const result = await cell.applyNow();
    if (result.isError === true) throw new Error(result.text);
    return { ok: true, log: result.text };
  };
  const restart = async (): Promise<{ ok: boolean; restarting?: boolean; interrupted?: number }> => {
    const built = await ctx.buildSource();
    if (!built.ok) throw new Error(built.log);
    ctx.requestReload();
    return { ok: true, restarting: true };
  };

  const status = useMemo(() => hostStatus({ connected: true, now: Date.now() }), []);
  const changeTheme = (next: Theme): void => {
    setTheme(next);
    applyTheme(next);
    saveTheme(next);
  };
  const jobOutput = async (_id: string, _offset?: number): Promise<JobOutput> => ({
    offset: 0,
    next: 0,
    bytes: 0,
    text: "",
    truncated: false
  });
  const outbox: OutboxItem[] = [];

  return (
    <div className="app">
      <div className="stage">
        <Stage cell={cell} />
      </div>
      {error === undefined ? null : (
        <div
          role="alert"
          style={{
            position: "fixed",
            left: 12,
            bottom: 12,
            zIndex: 9999,
            padding: "6px 10px",
            borderRadius: 6,
            background: "rgba(120, 30, 30, 0.9)",
            color: "#ffd7d7",
            font: "12px/1.4 system-ui, sans-serif"
          }}
        >
          {error}
        </div>
      )}
      <CellShell
        config={config}
        theme={theme}
        onTheme={changeTheme}
        catalog={catalog}
        chat={{
          sessionId: current,
          items,
          streaming,
          running,
          onSend: send,
          onSteer: steer,
          onAttach: attach,
          onStop: stop,
          onCancelTool: cancelTool,
          onResume: resume,
          outbox,
          onRetry: () => undefined
        }}
        sessions={{
          sessions,
          current,
          onSelect: selectSession,
          onNew: newSession,
          onDelete: deleteSession,
          onRename: renameSession
        }}
        jobs={{
          jobs: NO_JOBS,
          foregroundSeconds: 60,
          onJobOutput: jobOutput,
          onStop: async () => undefined,
          onClear: async () => undefined
        }}
        status={status}
        onConfigRefresh={refreshConfig}
        onStatusAction={() => undefined}
        autoUpdate={false}
        onAutoUpdate={() => undefined}
        onSaveModel={saveModel}
        onFollowDefault={followDefault}
        onSaveDefaults={saveDefaults}
        onSavePort={savePort}
        onSaveMaxFailures={saveMaxFailures}
        onApply={apply}
        onRestart={restart}
      />
    </div>
  );
}
