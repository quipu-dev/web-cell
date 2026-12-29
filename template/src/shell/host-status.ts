/**
 * One status for the whole shell.
 *
 * Everything the host has to say to the reader — a page that is older than the
 * software — collapses into this single value. The ball shows its colour, the
 * panel shows its sentence, and no other surface gets to invent a second banner.
 */
export type HostPhase = "live" | "stale";

export type HostStatus = {
  phase: HostPhase;
  /** One sentence for the panel; absent when there is nothing to say. */
  text?: string;
  /**
   * The one action the reader may take, when there is one: `update` swaps the
   * page's modules in place.
   */
  action?: "update";
};

export type HostStatusInput = {
  stale?: "apply";
};

export function hostStatus(input: HostStatusInput): HostStatus {
  if (input.stale !== undefined) {
    return {
      phase: "stale",
      action: "update",
      text: "界面已更新，可以就地更新"
    };
  }

  return { phase: "live" };
}
