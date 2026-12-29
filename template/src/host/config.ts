import type { ModelProfile } from "../shell/index.js";
import type { MachineConfig } from "./ctx.js";

export function resolveProfile(machine: MachineConfig): ModelProfile {
  return {
    provider: machine.provider && machine.provider !== "" ? machine.provider : "browser",
    baseURL: (machine.baseURL || "https://api.deepseek.com").replace(/\/+$/, ""),
    model: machine.model || "deepseek-flash",
    reasoning: "auto",
    ...(typeof machine.contextWindow === "number" ? { contextWindow: machine.contextWindow } : {})
  };
}
