import { describe, expect, it } from "vitest";
import { wireMessages, type ChatMessage } from "./model.js";

describe("wire messages", () => {
  it("passes tool result content parts through for a picture result", () => {
    const parts = [
      { type: "text" as const, text: "已读取图片" },
      { type: "image_url" as const, image_url: { url: "data:image/png;base64,AA==" } }
    ];
    const messages: ChatMessage[] = [
      { role: "user", content: "看图" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "read_image", arguments: { path: "a.png" } }]
      },
      { role: "tool", toolCallId: "c1", content: parts }
    ];
    const wire = wireMessages("sys", messages, "m");
    expect(wire[3]).toEqual({ role: "tool", tool_call_id: "c1", content: parts });
  });

  it("keeps a text-only tool result as a string", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "js", arguments: {} }] },
      { role: "tool", toolCallId: "c1", content: "done" }
    ];
    const wire = wireMessages("sys", messages, "m");
    expect(wire[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "done" });
  });
});
