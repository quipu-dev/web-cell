/**
 * What a tool row's body shows: the data a tool returned, split into the parts
 * a reader can actually use. The host stores a result as one JSON string; this
 * module is the only place that decides how to present it.
 *
 * It is pure and works on what the session kept, so a live row and a reloaded
 * row render the same. The raw text is still carried along: a known tool may
 * gain a field, and an unknown one has nothing better than its own shape.
 */

export type ToolSection = {
  label: string;
  text: string;
  kind: "text" | "code" | "meta";
  /** An error or stderr block; the reader should notice it. */
  tone?: "warn";
};

export type ToolView = {
  input: ToolSection[];
  output: ToolSection[];
  /** Lossless input/result text for the disclosure; empty when there is none. */
  raw: string;
};

/** The shape this module needs; `ToolRow` from the transcript satisfies it. */
export type ToolViewInput = {
  name: string;
  arguments: unknown;
  preview?: string;
  ok?: boolean;
};

/**
 * A running `js` call owns a Worker the host can stop on its own: the row
 * offers a stop button only while the call is in flight and has an id.
 */
export function cancellableToolCall(row: { name: string; ok?: boolean; toolCallId?: string }): row is {
  name: string;
  ok?: undefined;
  toolCallId: string;
} {
  return row.name === "js" && row.ok === undefined && typeof row.toolCallId === "string" && row.toolCallId !== "";
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function pretty(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "";
  }
}

/** Tool results are JSON strings; keep the parse local so callers stay simple. */
function parsePreview(preview: string | undefined): Record<string, unknown> | undefined {
  if (preview === undefined || preview === "") return undefined;
  try {
    return recordOf(JSON.parse(preview));
  } catch {
    return undefined;
  }
}

function meta(label: string, text: string): ToolSection {
  return { label, kind: "meta", text };
}

function genericArguments(arguments_: Record<string, unknown>): ToolSection[] {
  const out: ToolSection[] = [];
  for (const [key, value] of Object.entries(arguments_)) {
    if (typeof value === "string") {
      out.push({ label: key, kind: value.includes("\n") || value.length > 80 ? "code" : "meta", text: value });
    } else if (typeof value === "number" || typeof value === "boolean") {
      out.push(meta(key, String(value)));
    } else {
      out.push({ label: key, kind: "code", text: pretty(value) });
    }
  }
  return out;
}

function outputSections(
  name: string,
  result: Record<string, unknown> | undefined,
  preview: string,
  ok: boolean | undefined
): ToolSection[] {
  if (result === undefined) {
    if (preview === "") return [];
    return [{ label: ok === false ? "错误" : "输出", kind: "text", text: preview, ...(ok === false ? { tone: "warn" } : {}) }];
  }

  if (name === "apply") {
    const out: ToolSection[] = [meta("构建", result.ok === true ? "成功" : "失败")];
    const log = stringOf(result.log);
    out.push({ label: "构建日志", kind: "code", text: log ?? "（没有日志）", ...(result.ok === true ? {} : { tone: "warn" }) });
    return out;
  }
  return [{ label: "结果", kind: "code", text: pretty(result), ...(ok === false ? { tone: "warn" } : {}) }];
}

function rawSections(input: ToolViewInput, result: Record<string, unknown> | undefined): string {
  const parts: string[] = [];
  const arguments_ = recordOf(input.arguments);
  if (arguments_ !== undefined && Object.keys(arguments_).length > 0) {
    parts.push(`输入\n${pretty(arguments_)}`);
  }
  // JSON-shaped results keep a lossless copy under the formatted body.
  if (input.preview !== undefined && input.preview !== "" && result !== undefined) {
    parts.push(`输出（原始）\n${pretty(result)}`);
  }
  return parts.join("\n\n");
}

export function toolViewOf(input: ToolViewInput): ToolView {
  const arguments_ = recordOf(input.arguments) ?? {};
  const preview = input.preview ?? "";
  const result = parsePreview(input.preview);
  return {
    input: genericArguments(arguments_),
    output: outputSections(input.name, result, preview, input.ok),
    raw: rawSections(input, result)
  };
}
