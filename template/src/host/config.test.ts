import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_FAILURES,
  MACHINE_FILES,
  buildProfile,
  parseMaxFailures,
  parseModelProfile,
  readCellConfig,
  readCredentialText,
  readMachineDefault,
  readSettings,
  resolveCellProfile,
  resolveCredential,
  viewConfig,
  viewCatalog
} from "./config.js";
import type { Vfs } from "./vfs.js";

function memoryVfs(files: Record<string, string>): Vfs {
  const map = new Map(Object.entries(files));
  return {
    async readText(path: string) {
      const value = map.get(path);
      if (value === undefined) throw new Error(`missing ${path}`);
      return value;
    },
    async writeText(path: string, text: string) {
      map.set(path, text);
    }
  } as unknown as Vfs;
}

const models = JSON.stringify({
  providers: {
    stub: {
      baseURL: "http://127.0.0.1:18131",
      apiKeyEnv: "STUB_KEY",
      models: [{ id: "plain" }, { id: "textonly", inputModalities: ["text"] }, { id: "big", contextWindow: 100000, reasoning: true }]
    }
  }
});

describe("profile parsing", () => {
  it("accepts a complete profile and trims the trailing slash", () => {
    const parsed = parseModelProfile({
      provider: "stub",
      baseURL: "http://127.0.0.1:18131/",
      model: "big",
      reasoning: "on",
      reasoningEffort: "high",
      apiKeyEnv: "STUB_KEY",
      inputModalities: ["text", "image"],
      temperature: 0.5,
      maxOutputTokens: 1234,
      contextWindow: 100000
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.profile).toMatchObject({
      provider: "stub",
      baseURL: "http://127.0.0.1:18131",
      model: "big",
      reasoningEffort: "high",
      inputModalities: ["text", "image"],
      contextWindow: 100000
    });
  });

  it("reports each invalid field", () => {
    const parsed = parseModelProfile({
      provider: "Bad_Provider",
      baseURL: "ftp://example.com",
      model: "",
      reasoning: "sometimes",
      reasoningEffort: "extreme",
      apiKeyEnv: "lowercase",
      inputModalities: ["image", "image"]
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.join("\n")).toContain("provider");
    expect(parsed.errors.join("\n")).toContain("baseURL 必须是 http(s)");
    expect(parsed.errors.join("\n")).toContain("model 不能为空");
    expect(parsed.errors.join("\n")).toContain("reasoning");
    expect(parsed.errors.join("\n")).toContain("reasoningEffort");
    expect(parsed.errors.join("\n")).toContain("apiKeyEnv");
    expect(parsed.errors.join("\n")).toContain("inputModalities");
  });

  it("builds a profile from the machine catalog", () => {
    const profile = buildProfile(
      { id: "stub", baseURL: "http://x", apiKeyEnv: "STUB_KEY", models: [] },
      { id: "textonly", inputModalities: ["text"] },
      "high"
    );
    expect(profile).toMatchObject({
      provider: "stub",
      model: "textonly",
      reasoning: "on",
      reasoningEffort: "high",
      apiKeyEnv: "STUB_KEY",
      inputModalities: ["text"]
    });
  });
});

describe("machine files", () => {
  it("reads credentials, skipping comments and empty values", () => {
    const map = readCredentialText("# c\nA=1\nB = 2 \nC=\nbroken\n");
    expect(map.get("A")).toBe("1");
    expect(map.get("B")).toBe("2");
    expect(map.has("C")).toBe(false);
    expect(map.has("broken")).toBe(false);
  });

  it("resolves credentials by the profile's apiKeyEnv, with the official legacy name", () => {
    const credentials = new Map([["STUB_KEY", "secret"], ["DEEPSEEK_API_KEY", "official"]]);
    expect(resolveCredential({ apiKeyEnv: "STUB_KEY", baseURL: "http://x" }, credentials)).toMatchObject({
      status: "configured",
      name: "STUB_KEY",
      value: "secret"
    });
    expect(resolveCredential({ baseURL: "https://api.deepseek.com" }, credentials)).toMatchObject({
      status: "configured",
      name: "DEEPSEEK_API_KEY"
    });
    expect(resolveCredential({ baseURL: "https://example.com" }, credentials).status).toBe("missing");
    expect(resolveCredential({ apiKeyEnv: "STUB_KEY", baseURL: "http://x" }, new Map()).message).toContain("STUB_KEY");
  });

  it("reports missing or invalid settings", async () => {
    expect(await readSettings(memoryVfs({}))).toEqual({});
    expect((await readSettings(memoryVfs({ [MACHINE_FILES.settings]: "not json" }))).error).toContain("settings.json");
    expect((await readSettings(memoryVfs({ [MACHINE_FILES.settings]: "{}" }))).error).toContain("defaultProvider");
    const badLevel = await readSettings(
      memoryVfs({ [MACHINE_FILES.settings]: JSON.stringify({ defaultProvider: "stub", defaultModel: "plain", defaultThinkingLevel: "maxx" }) })
    );
    expect(badLevel.error).toContain("defaultThinkingLevel");
    const good = await readSettings(
      memoryVfs({ [MACHINE_FILES.settings]: JSON.stringify({ defaultProvider: "stub", defaultModel: "plain", defaultThinkingLevel: "low" }) })
    );
    expect(good.settings).toEqual({ provider: "stub", model: "plain", thinkingLevel: "low" });
  });

  it("fails closed when settings select a provider or model that models.json lacks", async () => {
    const missingProvider = await readMachineDefault(
      memoryVfs({
        [MACHINE_FILES.models]: models,
        [MACHINE_FILES.settings]: JSON.stringify({ defaultProvider: "nope", defaultModel: "plain" })
      })
    );
    expect(missingProvider.profile).toBeUndefined();
    expect(missingProvider.error).toContain("provider nope");

    const missingModel = await readMachineDefault(
      memoryVfs({
        [MACHINE_FILES.models]: models,
        [MACHINE_FILES.settings]: JSON.stringify({ defaultProvider: "stub", defaultModel: "nope" })
      })
    );
    expect(missingModel.error).toContain("model nope");

    const ok = await readMachineDefault(
      memoryVfs({
        [MACHINE_FILES.models]: models,
        [MACHINE_FILES.settings]: JSON.stringify({ defaultProvider: "stub", defaultModel: "textonly" })
      })
    );
    expect(ok.profile).toMatchObject({ provider: "stub", model: "textonly", inputModalities: ["text"] });
  });

  it("round-trips cell config and parses maxFailures", async () => {
    expect(parseMaxFailures(3)).toBe(3);
    expect(parseMaxFailures("off")).toBe("off");
    expect(parseMaxFailures(0)).toBeUndefined();
    expect(parseMaxFailures(1.5)).toBeUndefined();
    expect(parseMaxFailures("4")).toBeUndefined();
    const vfs = memoryVfs({ "config.json": JSON.stringify({ maxFailures: 2, model: { provider: "x" } }) });
    expect(await readCellConfig(vfs)).toEqual({ maxFailures: 2, model: { provider: "x" } });
    // invalid fields are dropped, not fatal
    expect(await readCellConfig(memoryVfs({ "config.json": "{}" }))).toEqual({});
    expect(await readCellConfig(memoryVfs({ "config.json": "oops" }))).toEqual({});
  });
});

describe("profile resolution", () => {
  it("lets a complete cell pin win over the machine default", () => {
    const machine = { profile: { provider: "stub", baseURL: "http://x", model: "plain", reasoning: "auto" as const } };
    const pinned = resolveCellProfile(
      { model: { provider: "mine", baseURL: "http://y", model: "other", reasoning: "off" } },
      machine
    );
    expect(pinned.source).toBe("cell");
    expect(pinned.profile).toMatchObject({ provider: "mine", baseURL: "http://y", model: "other", reasoning: "off" });
  });

  it("rejects an incomplete or invalid pin instead of falling back", () => {
    const incomplete = resolveCellProfile({ model: { provider: "mine", baseURL: "http://y" } }, {});
    expect(incomplete.source).toBe("code");
    expect(incomplete.error).toContain("不是完整 profile");
    const invalid = resolveCellProfile({ model: { provider: "mine", baseURL: "ftp://y", model: "m" } }, {});
    expect(invalid.error).toContain("config.json 的 model 无效");
  });

  it("uses the machine default when there is no pin and carries its error otherwise", () => {
    const profile = { provider: "stub", baseURL: "http://x", model: "plain", reasoning: "auto" as const };
    expect(resolveCellProfile({}, { profile }).profile).toEqual(profile);
    const failed = resolveCellProfile({}, { error: "models.json 里没有 provider nope" });
    expect(failed.error).toContain("provider nope");
    expect(resolveCellProfile({}, {}).source).toBe("code");
  });

  it("views config with defaults, key state and catalog defaults", async () => {
    const vfs = memoryVfs({
      [MACHINE_FILES.models]: models,
      [MACHINE_FILES.settings]: JSON.stringify({ defaultProvider: "stub", defaultModel: "plain" }),
      [MACHINE_FILES.credentials]: "STUB_KEY=secret\n"
    });
    const view = await viewConfig(vfs, { id: "c1", name: "cell" });
    expect(view.config.profile).toMatchObject({ provider: "stub", model: "plain" });
    expect(view.config.modelSource).toBe("machine");
    expect(view.config.key).toMatchObject({ status: "configured", source: "file" });
    expect(view.config.maxFailures).toBe(DEFAULT_MAX_FAILURES);
    const catalog = await viewCatalog(vfs);
    expect(catalog.providers[0]?.id).toBe("stub");
    expect(catalog.default).toEqual({ provider: "stub", model: "plain" });
  });
});
