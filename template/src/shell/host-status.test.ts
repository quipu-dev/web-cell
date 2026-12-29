import { describe, expect, it } from "vitest";
import { hostStatus } from "./host-status.js";

describe("hostStatus", () => {
  it("says nothing while everything is fine", () => {
    expect(hostStatus({})).toEqual({ phase: "live" });
  });

  it("offers an in-place update after a rebuild", () => {
    expect(hostStatus({ stale: "apply" })).toEqual({
      phase: "stale",
      action: "update",
      text: "界面已更新，可以就地更新"
    });
  });
});
