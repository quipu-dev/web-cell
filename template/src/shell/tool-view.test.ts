import { describe, expect, it } from "vitest";
import { cancellableToolCall, toolViewOf } from "./tool-view.js";

describe("tool row body", () => {
  it("shows the generic input fields of a js call", () => {
    const view = toolViewOf({ name: "js", arguments: { code: "return 1", timeout: 5 } });
    expect(view.input).toEqual([
      { label: "code", kind: "meta", text: "return 1" },
      { label: "timeout", kind: "meta", text: "5" }
    ]);
    expect(view.output).toEqual([]);
  });

  it("marks a failed build and keeps its log", () => {
    const preview = JSON.stringify({ ok: false, revision: 4, log: "tsc: error" });
    const view = toolViewOf({ name: "apply", arguments: {}, preview, ok: true });
    expect(view.output[0]).toEqual({ label: "构建", kind: "meta", text: "失败" });
    expect(view.output[1]).toMatchObject({ label: "构建日志", tone: "warn", text: "tsc: error" });
    expect(view.raw).toContain("输出（原始）");
    expect(view.raw).toContain('"revision": 4');
  });

  it("keeps a plain error as text and does not invent a raw block", () => {
    const view = toolViewOf({ name: "js", arguments: { code: "throw 1" }, preview: "not_found: missing", ok: false });
    expect(view.output).toEqual([{ label: "错误", kind: "text", text: "not_found: missing", tone: "warn" }]);
    expect(view.raw).toBe('输入\n{\n  "code": "throw 1"\n}');
  });

  it("renders an unknown tool's JSON as a fallback section", () => {
    const view = toolViewOf({ name: "custom", arguments: { path: "x" }, preview: '{"a":1}', ok: true });
    expect(view.output[0]).toMatchObject({ label: "结果", kind: "code" });
    expect(view.raw).toContain('"a": 1');
  });

  it("renders a running row's body without an output section", () => {
    const view = toolViewOf({ name: "js", arguments: { code: "await wait()" } });
    expect(view.output).toEqual([]);
    expect(view.raw).toBe('输入\n{\n  "code": "await wait()"\n}');
  });
});

describe("per-call tool stop", () => {
  it("offers a stop button only for a running js call with an id", () => {
    expect(cancellableToolCall({ name: "js", toolCallId: "call_1" })).toBe(true);
    expect(cancellableToolCall({ name: "js", toolCallId: "call_1", ok: true })).toBe(false);
    expect(cancellableToolCall({ name: "js", toolCallId: "call_1", ok: false })).toBe(false);
    expect(cancellableToolCall({ name: "js" })).toBe(false);
    expect(cancellableToolCall({ name: "js", toolCallId: "" })).toBe(false);
    expect(cancellableToolCall({ name: "apply", toolCallId: "call_2" })).toBe(false);
  });
});
