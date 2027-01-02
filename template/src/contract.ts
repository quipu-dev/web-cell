/**
 * The stable boundary between the site's cell runtime and the two artifacts a
 * cell builds: the host generation (`src/host`) and the page generation
 * (`src/ui` + `src/shell` + `src/stage`). The site owns the runtime; a host
 * generation may be replaced while the old page is still on screen, so both
 * sides only speak these shapes.
 */
import type {
  Catalog,
  Config,
  Defaults,
  Item,
  ModelProfile,
  SessionSummary,
  ToolImage
} from "./shell/index.js";

/** The transcript delta a page merges onto the prefix it already holds. */
export type HistoryDelta = {
  head: Item[];
  prefix: number;
  items: Item[];
  cursor: number;
};

export type CellEvent =
  | { type: "history" }
  | { type: "turn"; running: boolean }
  | { type: "delta"; delta: { type: "text" | "thinking"; text: string } }
  | { type: "tool"; phase: "call"; name: string; arguments: unknown; toolCallId?: string }
  | {
      type: "tool";
      phase: "result";
      name: string;
      ok: boolean;
      preview: string;
      toolCallId?: string;
      /** A picture the tool result names, with its data URL filled in. */
      image?: ToolImage;
      /** Where the picture came from, shown as a caption only. */
      sourcePath?: string;
    }
  | {
      type: "context";
      block: string;
      label: string;
      mode: "load" | "update" | "event";
      text: string;
      change?: { added: string[]; removed: string[] };
    }
  | { type: "steer"; seq: number; text: string; time?: number; images?: ToolImage[] }
  | { type: "usage"; input?: number; output?: number; total?: number; cacheRead?: number; reasoning?: number; model?: string }
  | { type: "error"; error: string };

/**
 * The runtime-owned link between the current host generation and the current
 * page generation of this cell tab. The runtime connects the ends only while
 * both generations are current; a generation change resets the link and drops
 * messages instead of carrying them across. Cell code cannot close it.
 *
 * `post` returns false when the peer is absent. `onPeer` reports the current
 * state immediately and then every change. Messages are delivered only inside
 * one connected host/page pair.
 */
export type CellLink = {
  readonly peer: boolean;
  post(message: unknown, transfer?: Transferable[]): boolean;
  onMessage(listener: (message: unknown) => void): () => void;
  onPeer(listener: (peer: boolean) => void): () => void;
};

/** One admitted picture, addressed by content. */
export type AttachmentRef = {
  id: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
  name?: string;
};

/** What `apply` reports to the model and to the settings page. */
export type ApplyResult = {
  ok: boolean;
  text: string;
  isError?: boolean;
  /** The build produced the same host and page artifacts as before. */
  unchanged?: boolean;
  /** The calling turn hands off to the new host generation after its current step. */
  handoff?: boolean;
  revision?: number;
  tools?: string[];
  addedTools?: string[];
  removedTools?: string[];
  hostChanged?: boolean;
  pageChanged?: boolean;
};

/** The page's view of a newer page build that is waiting for the reader. */
export type PageUpdateState = {
  available: boolean;
  revision: number;
};

/**
 * The stable surface the page generation calls. The site's runtime implements
 * it and forwards every operation to the current host generation; a host
 * generation never reaches the DOM and the page never imports host code.
 */
export type CellApi = {
  readonly cellId: string;
  readonly name: string;
  readonly sessionId: string;
  /** The current page generation's end of the runtime-owned host/page link. */
  readonly link: CellLink;
  /** The host's current turn state; read when a page generation mounts mid-turn. */
  readonly running: boolean;
  subscribe(listener: (event: CellEvent) => void): () => void;
  pageUpdate(): PageUpdateState;
  onPageUpdate(listener: (state: PageUpdateState) => void): () => void;
  updatePage(): Promise<boolean>;
  goHome(): void;
  history(after?: number): Promise<HistoryDelta>;
  listSessions(): Promise<SessionSummary[]>;
  send(text: string, images?: { id: string }[]): Promise<{ ok: boolean; error?: string }>;
  steer(text: string, images?: { id: string }[]): Promise<{ ok: boolean; error?: string }>;
  stop(): void;
  cancelTool(toolCallId: string): boolean;
  continueTurn(): Promise<boolean>;
  selectSession(id: string): Promise<void>;
  newSession(): Promise<string>;
  deleteSession(id: string): Promise<void>;
  renameSession(id: string, title: string): Promise<void>;
  getConfig(): Promise<Config>;
  getCatalog(): Promise<Catalog>;
  saveModel(profile: ModelProfile): Promise<void>;
  followDefault(): Promise<{ profile: Config["profile"]; modelSource: Config["modelSource"] }>;
  saveDefaults(defaults: Defaults): Promise<void>;
  saveMaxFailures(value: number | "off"): Promise<number | "off">;
  admitAttachment(data: Uint8Array, name?: string): Promise<AttachmentRef>;
  attachmentUrl(id: string): Promise<string>;
  applyNow(): Promise<ApplyResult>;
};
