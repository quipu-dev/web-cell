/**
 * The event shapes the page's live transcript consumes. In the browser cell
 * there is no HTTP transport: the host calls the page directly, and these
 * types are all that survives from the reference's `api.ts`.
 */
import type { Item, ToolImage, UsageNumbers } from "../shell/index.js";

export type HistoryDelta = { head: Item[]; prefix: number; items: Item[]; cursor: number };

export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | {
      type: "context";
      block: string;
      label: string;
      mode: "load" | "update" | "event";
      title?: string;
      text: string;
      change?: { added: string[]; removed: string[] };
    }
  | { type: "steer"; seq: number; text: string; time?: number; images?: ToolImage[] }
  | { type: "tool"; phase: "call"; name: string; arguments: unknown; toolCallId?: string }
  | { type: "tool"; phase: "output"; name: string; text: string; toolCallId?: string }
  | {
      type: "tool";
      phase: "result";
      name: string;
      ok: boolean;
      preview: string;
      toolCallId?: string;
      image?: ToolImage;
      sourcePath?: string;
    }
  | ({ type: "usage" } & UsageNumbers)
  | { type: "done"; status: string; text: string }
  | { type: "error"; error: string };
