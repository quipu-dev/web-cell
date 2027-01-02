import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CellShell,
  hostStatus,
  type Catalog,
  type Config,
  type Defaults,
  type Item,
  type ModelProfile,
  type SessionSummary,
  type Theme,
  type ToolImage
} from "../shell/index.js";
import { applyChatEvent, mergeHistory } from "./live.js";
import { applyTheme, readTheme, saveTheme } from "./theme.js";
import type { CellApi, CellEvent } from "../contract.js";
import Stage from "../stage/App.js";

const AUTO_UPDATE_KEY = "cell.autoupdate";

/** Off unless the reader opted in: updates otherwise wait for one click. */
function readAutoUpdate(): boolean {
  try {
    return localStorage.getItem(AUTO_UPDATE_KEY) === "1";
  } catch {
    return false;
  }
}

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

export function App(props: { cell: CellApi }) {
  const { cell } = props;
  const [config, setConfig] = useState<Config | undefined>(undefined);
  const [catalog, setCatalog] = useState<Catalog | undefined>(undefined);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [current, setCurrent] = useState(cell.sessionId);
  const [items, setItems] = useState<Item[]>([]);
  const [streaming, setStreaming] = useState(cell.running);
  const [running, setRunning] = useState(cell.running);
  const [error, setError] = useState<string | undefined>(undefined);
  const [updateState, setUpdateState] = useState(() => cell.pageUpdate());
  const [autoUpdate, setAutoUpdate] = useState(readAutoUpdate);
  const [autoFailed, setAutoFailed] = useState(false);
  const alive = useRef(true);
  const updatingRef = useRef(false);
  /** The prefix the page already has, and the session it belongs to. */
  const cursorRef = useRef(0);
  const headRef = useRef<Item[]>([]);
  const itemsRef = useRef<Item[]>([]);
  const historySessionRef = useRef(cell.sessionId);
  const historySeq = useRef(0);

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
    const session = cell.sessionId;
    if (session !== historySessionRef.current) {
      historySessionRef.current = session;
      cursorRef.current = 0;
      headRef.current = [];
      itemsRef.current = [];
      setItems([]);
    }
    const seq = ++historySeq.current;
    const cursor = cursorRef.current;
    const delta = await cell.history(cursor > 0 ? cursor : undefined);
    if (!alive.current || seq !== historySeq.current || cell.sessionId !== session) return;
    const merged = mergeHistory(itemsRef.current, headRef.current.length, delta);
    headRef.current = delta.head;
    cursorRef.current = delta.cursor;
    itemsRef.current = merged;
    setItems(merged);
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
      if (chat !== undefined) {
        // Keep the ref ahead of React so a history merge that resolves during
        // a live stream merges onto the rows that have already arrived.
        const next = applyChatEvent(itemsRef.current, chat);
        itemsRef.current = next;
        setItems(next);
      }
    });
    const unsubscribeUpdate = cell.onPageUpdate((state) => {
      setUpdateState(state);
      if (state.available) setAutoFailed(false);
    });
    // A page generation can mount between an event and its subscription; take
    // one sample after subscribing so no update or turn state is missed.
    setUpdateState(cell.pageUpdate());
    setStreaming(cell.running);
    setRunning(cell.running);
    void reloadHistory();
    void refreshSessions();
    void refreshConfig();
    return () => {
      alive.current = false;
      unsubscribe();
      unsubscribeUpdate();
    };
  }, [cell, reloadHistory, refreshSessions, refreshConfig]);

  const imageRefs = (images?: ToolImage[]): { id: string }[] =>
    (images ?? []).map((image) => ({ id: image.id }));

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
    // Show the delivered sentence as waiting for the next request.
    else void reloadHistory();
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
  const saveMaxFailures = async (value: number | "off"): Promise<number | "off"> => {
    const saved = await cell.saveMaxFailures(value);
    await refreshConfig();
    return saved;
  };
  const applyUpdate = useCallback(async (): Promise<void> => {
    if (updatingRef.current) return;
    updatingRef.current = true;
    try {
      await cell.updatePage();
      setUpdateState(cell.pageUpdate());
      setAutoFailed(false);
    } catch (failure) {
      setAutoFailed(true);
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      updatingRef.current = false;
    }
  }, [cell]);

  // A fresh page reloads the transcript from the session log and subscribes to
  // the running turn, so the swap does not need to wait for the stream to end.
  useEffect(() => {
    if (!updateState.available || !autoUpdate || autoFailed) return;
    void applyUpdate();
  }, [updateState.available, autoUpdate, autoFailed, applyUpdate]);

  const apply = async (): Promise<{ ok: boolean; revision?: number; log?: string }> => {
    const result = await cell.applyNow();
    if (result.ok !== true) throw new Error(result.text);
    setUpdateState(cell.pageUpdate());
    return {
      ok: true,
      ...(result.revision === undefined ? {} : { revision: result.revision }),
      log: result.text
    };
  };

  const autoHandles = autoUpdate && !autoFailed;
  const stale: "apply" | undefined = updateState.available && !autoHandles ? "apply" : undefined;
  const status = useMemo(
    () => hostStatus(stale === undefined ? {} : { stale }),
    [stale]
  );
  const onStatusAction = (): void => {
    if (status.action === "update") void applyUpdate();
  };
  const onAutoUpdate = (value: boolean): void => {
    setAutoUpdate(value);
    setAutoFailed(false);
    try {
      localStorage.setItem(AUTO_UPDATE_KEY, value ? "1" : "0");
    } catch {
      // private mode: the choice holds for this page
    }
  };
  const changeTheme = (next: Theme): void => {
    setTheme(next);
    applyTheme(next);
    saveTheme(next);
  };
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
          onResume: resume
        }}
        sessions={{
          sessions,
          current,
          onSelect: selectSession,
          onNew: newSession,
          onDelete: deleteSession,
          onRename: renameSession
        }}
        status={status}
        onConfigRefresh={refreshConfig}
        onStatusAction={onStatusAction}
        autoUpdate={autoUpdate}
        onAutoUpdate={onAutoUpdate}
        onHome={() => cell.goHome()}
        onSaveModel={saveModel}
        onFollowDefault={followDefault}
        onSaveDefaults={saveDefaults}
        onSaveMaxFailures={saveMaxFailures}
        onApply={apply}
      />
    </div>
  );
}
