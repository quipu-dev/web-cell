/**
 * Local configuration, mirroring the reference host:
 *
 *  - machine level (OPFS `config/`): `AGENTS.md`, `models.json`, `settings.json`,
 *    `credentials.env`. Shared by every cell on this browser origin.
 *  - cell level (`cells/<id>/config.json`): an optional complete `model` pin and
 *    `maxFailures`. A missing pin means "follow the machine default"; a present
 *    but incomplete pin is an error, never a merge.
 *
 * Resolution order: code default (official) ← machine default (`settings.json`) ←
 * cell pin (`config.json.model`). A `settings.json` that cannot select a provider
 * or model fails closed: chat is disabled and the error is surfaced, never a
 * silent fallback to the official endpoint.
 */
import type {
  Catalog,
  CatalogModel,
  CatalogProvider,
  Config,
  Defaults,
  KeyState,
  ModelProfile
} from "../shell/index.js";
import type { Vfs } from "./vfs.js";

export type MaxFailuresSetting = number | "off";
export const DEFAULT_MAX_FAILURES = 4;

export const DEFAULT_MODEL_PROFILE: ModelProfile = {
  provider: "official",
  baseURL: "https://api.deepseek.com",
  model: "deepseek-flash",
  reasoning: "auto"
};

const OFFICIAL_URL = "https://api.deepseek.com";
const LEVELS = ["auto", "off", "low", "medium", "high", "max"] as const;
const EFFORTS = ["low", "medium", "high", "max"] as const;
type ThinkingLevel = (typeof LEVELS)[number];

export const MACHINE_FILES = {
  agents: "config/AGENTS.md",
  models: "config/models.json",
  settings: "config/settings.json",
  credentials: "config/credentials.env"
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimmed(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function isProviderId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
}

export function isCredentialName(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,127}$/.test(value);
}

export function isSessionHeader(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(value);
}

function numberInRange(value: unknown, min: number, max: number, label: string, errors: string[]): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    errors.push(`${label} 必须是 ${min}–${max} 之间的数字`);
    return undefined;
  }
  return value;
}

export type ProfileParseResult = { ok: true; profile: ModelProfile } | { ok: false; errors: string[] };

/** Validate a complete profile; partial bodies are the caller's job to complete. */
export function parseModelProfile(value: unknown): ProfileParseResult {
  const record = isRecord(value) ? value : {};
  const errors: string[] = [];

  const provider = typeof record.provider === "string" ? record.provider.trim() : "official";
  if (!isProviderId(provider)) errors.push("provider 必须是小写字母、数字和连字符，且以字母或数字开头");

  const baseURL = typeof record.baseURL === "string" ? record.baseURL.trim().replace(/\/+$/, "") : "";
  if (baseURL === "") {
    errors.push("baseURL 不能为空");
  } else {
    try {
      const url = new URL(baseURL);
      if (url.protocol !== "http:" && url.protocol !== "https:") errors.push("baseURL 必须是 http(s)");
    } catch {
      errors.push("baseURL 不是合法 URL");
    }
  }

  const model = typeof record.model === "string" ? record.model.trim() : "";
  if (model === "") errors.push("model 不能为空");
  else if (model.length > 128) errors.push("model 太长");

  const reasoning = record.reasoning ?? "auto";
  if (reasoning !== "auto" && reasoning !== "on" && reasoning !== "off") {
    errors.push("reasoning 必须是 auto / on / off");
  }

  const reasoningEffort = record.reasoningEffort;
  if (
    reasoningEffort !== undefined &&
    reasoningEffort !== "low" &&
    reasoningEffort !== "medium" &&
    reasoningEffort !== "high" &&
    reasoningEffort !== "max"
  ) {
    errors.push("reasoningEffort 必须是 low / medium / high / max");
  }

  const apiKeyEnv = record.apiKeyEnv;
  if (apiKeyEnv !== undefined) {
    if (typeof apiKeyEnv !== "string" || !isCredentialName(apiKeyEnv.trim())) {
      errors.push("apiKeyEnv 必须是形如 TENCENT_TOKENHUB_API_KEY 的变量名");
    }
  }

  const sessionHeader = record.sessionHeader;
  if (sessionHeader !== undefined) {
    if (typeof sessionHeader !== "string" || !isSessionHeader(sessionHeader.trim())) {
      errors.push("sessionHeader 必须是形如 x-opencode-session 的请求头名字");
    }
  }

  const temperature = numberInRange(record.temperature, 0, 2, "temperature", errors);
  const maxOutputTokens = numberInRange(record.maxOutputTokens, 1, 65536, "maxOutputTokens", errors);
  const contextWindow = numberInRange(record.contextWindow, 1, 10_000_000, "contextWindow", errors);

  let inputModalities: ("text" | "image")[] | undefined;
  if (record.inputModalities !== undefined) {
    const raw = record.inputModalities;
    if (!Array.isArray(raw) || raw.length === 0) {
      errors.push("inputModalities 必须是非空数组");
    } else if (raw.some((entry) => entry !== "text" && entry !== "image")) {
      errors.push("inputModalities 只能包含 text 和 image");
    } else if (new Set(raw).size !== raw.length) {
      errors.push("inputModalities 不能重复");
    } else {
      inputModalities = raw as ("text" | "image")[];
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    profile: {
      provider,
      baseURL,
      model,
      reasoning: reasoning as ModelProfile["reasoning"],
      ...(typeof apiKeyEnv === "string" ? { apiKeyEnv: apiKeyEnv.trim() } : {}),
      ...(typeof sessionHeader === "string" ? { sessionHeader: sessionHeader.trim() } : {}),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as ModelProfile["reasoningEffort"] }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens: Math.round(maxOutputTokens) }),
      ...(contextWindow === undefined ? {} : { contextWindow: Math.round(contextWindow) }),
      ...(inputModalities === undefined ? {} : { inputModalities })
    }
  };
}

async function readOptionalText(vfs: Vfs, path: string): Promise<string | undefined> {
  try {
    return await vfs.readText(path);
  } catch {
    return undefined;
  }
}

type JsonRead = { ok: true; value: Record<string, unknown> } | { ok: false; missing: boolean; error?: string };

async function readJsonObject(vfs: Vfs, path: string): Promise<JsonRead> {
  const text = await readOptionalText(vfs, path);
  if (text === undefined) return { ok: false, missing: true };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) return { ok: false, missing: false, error: `${path}: 顶层必须是 JSON 对象` };
    return { ok: true, value: parsed };
  } catch (error) {
    return { ok: false, missing: false, error: `${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

// ---------- credentials.env ----------

export function readCredentialText(raw: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of raw.split("\n")) {
    const trimmedLine = line.trim();
    if (trimmedLine === "" || trimmedLine.startsWith("#")) continue;
    const index = trimmedLine.indexOf("=");
    if (index <= 0) continue;
    const name = trimmedLine.slice(0, index).trim();
    const value = trimmedLine.slice(index + 1).trim();
    if (name !== "" && value !== "") values.set(name, value);
  }
  return values;
}

export async function readCredentials(vfs: Vfs): Promise<Map<string, string>> {
  return readCredentialText((await readOptionalText(vfs, MACHINE_FILES.credentials)) ?? "");
}

/** The key a profile asks for; the legacy name applies to the official route only. */
export function credentialName(profile: Pick<ModelProfile, "apiKeyEnv" | "baseURL">): string | undefined {
  if (profile.apiKeyEnv !== undefined && profile.apiKeyEnv !== "") return profile.apiKeyEnv;
  return profile.baseURL.trim().replace(/\/+$/, "") === OFFICIAL_URL ? "DEEPSEEK_API_KEY" : undefined;
}

export type ResolvedCredential = {
  status: "configured" | "missing";
  source: "file" | "none";
  name?: string;
  value?: string;
  message?: string;
};

export function resolveCredential(
  profile: Pick<ModelProfile, "apiKeyEnv" | "baseURL">,
  credentials: Map<string, string>
): ResolvedCredential {
  const name = credentialName(profile);
  if (name === undefined) {
    return { status: "missing", source: "none", message: "非官方端点必须声明 apiKeyEnv（密钥变量名）" };
  }
  const value = credentials.get(name);
  if (value !== undefined && value !== "") {
    return { status: "configured", source: "file", name, value };
  }
  return {
    status: "missing",
    source: "none",
    name,
    message: `config/credentials.env 里缺少 ${name}`
  };
}

// ---------- models.json / settings.json ----------

export type MachineModel = CatalogModel & { reasoning?: boolean };
export type MachineProvider = Omit<CatalogProvider, "key">;
export type MachineSettings = Defaults & { thinkingLevel?: ThinkingLevel };

function validBaseURL(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const baseURL = value.trim().replace(/\/+$/, "");
  if (baseURL === "") return undefined;
  try {
    const url = new URL(baseURL);
    return url.protocol === "http:" || url.protocol === "https:" ? baseURL : undefined;
  } catch {
    return undefined;
  }
}

function modalitiesOf(value: unknown): ("text" | "image")[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (value.some((entry) => entry !== "text" && entry !== "image")) return undefined;
  if (new Set(value).size !== value.length) return undefined;
  return value as ("text" | "image")[];
}

export type MachineCatalog = { providers: MachineProvider[]; errors: string[] };

export async function readCatalog(vfs: Vfs): Promise<MachineCatalog> {
  const read = await readJsonObject(vfs, MACHINE_FILES.models);
  if (!read.ok) return { providers: [], errors: read.missing ? [] : [read.error ?? "models.json 读不了"] };
  const errors: string[] = [];
  const providersRaw = read.value.providers;
  if (!isRecord(providersRaw)) return { providers: [], errors: ["models.json: providers 必须是对象"] };

  const providers: MachineProvider[] = [];
  for (const [id, raw] of Object.entries(providersRaw)) {
    if (!isProviderId(id)) {
      errors.push(`models.json: provider id ${JSON.stringify(id)} 不合法`);
      continue;
    }
    if (!isRecord(raw)) {
      errors.push(`models.json: providers.${id} 必须是对象`);
      continue;
    }
    const baseURL = validBaseURL(raw.baseURL);
    if (baseURL === undefined) {
      errors.push(`models.json: providers.${id}.baseURL 不是合法的 http(s) URL`);
      continue;
    }
    const apiKeyEnv = trimmed(raw.apiKeyEnv);
    if (apiKeyEnv === undefined || !isCredentialName(apiKeyEnv)) {
      errors.push(`models.json: providers.${id}.apiKeyEnv 必须是形如 TENCENT_TOKENHUB_API_KEY 的变量名`);
      continue;
    }
    const sessionHeader = trimmed(raw.sessionHeader);
    if (raw.sessionHeader !== undefined && (sessionHeader === undefined || !isSessionHeader(sessionHeader))) {
      errors.push(`models.json: providers.${id}.sessionHeader 必须是形如 x-opencode-session 的请求头名字`);
      continue;
    }
    const modelsRaw = raw.models;
    if (!Array.isArray(modelsRaw) || modelsRaw.length === 0) {
      errors.push(`models.json: providers.${id}.models 必须是非空数组`);
      continue;
    }
    const models: MachineModel[] = [];
    const seen = new Set<string>();
    for (const entry of modelsRaw) {
      if (!isRecord(entry)) {
        errors.push(`models.json: providers.${id}.models 里有一项不是对象`);
        continue;
      }
      const modelId = trimmed(entry.id);
      if (modelId === undefined || modelId.length > 128) {
        errors.push(`models.json: providers.${id} 里有一个 model id 缺失或太长`);
        continue;
      }
      if (seen.has(modelId)) {
        errors.push(`models.json: providers.${id}.models 里 ${modelId} 重复`);
        continue;
      }
      const name = trimmed(entry.name);
      const reasoning = entry.reasoning;
      if (reasoning !== undefined && typeof reasoning !== "boolean") {
        errors.push(`models.json: providers.${id}.models.${modelId}.reasoning 必须是布尔值`);
        continue;
      }
      const inputModalities = entry.inputModalities === undefined ? undefined : modalitiesOf(entry.inputModalities);
      if (entry.inputModalities !== undefined && inputModalities === undefined) {
        errors.push(`models.json: providers.${id}.models.${modelId}.inputModalities 只能是 text/image 数组`);
        continue;
      }
      const contextWindow =
        entry.contextWindow === undefined ? undefined : numberInRange(entry.contextWindow, 1, 10_000_000, "contextWindow", errors);
      if (entry.contextWindow !== undefined && contextWindow === undefined) {
        errors.push(`models.json: providers.${id}.models.${modelId}.contextWindow 越界`);
        continue;
      }
      const maxOutputTokens =
        entry.maxOutputTokens === undefined ? undefined : numberInRange(entry.maxOutputTokens, 1, 65536, "maxOutputTokens", errors);
      if (entry.maxOutputTokens !== undefined && maxOutputTokens === undefined) {
        errors.push(`models.json: providers.${id}.models.${modelId}.maxOutputTokens 越界`);
        continue;
      }
      seen.add(modelId);
      models.push({
        id: modelId,
        ...(name === undefined ? {} : { name }),
        ...(reasoning === undefined ? {} : { reasoning }),
        ...(inputModalities === undefined ? {} : { inputModalities }),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens: Math.round(maxOutputTokens) })
      });
    }
    if (models.length === 0) continue;
    const name = trimmed(raw.name);
    providers.push({
      id,
      ...(name === undefined ? {} : { name }),
      baseURL,
      apiKeyEnv,
      ...(sessionHeader === undefined ? {} : { sessionHeader }),
      models
    });
  }
  return { providers, errors };
}

export type SettingsRead =
  | { settings?: MachineSettings; error?: string }
  | { settings: MachineSettings; error?: string };

export async function readSettings(vfs: Vfs): Promise<{ settings?: MachineSettings; error?: string }> {
  const read = await readJsonObject(vfs, MACHINE_FILES.settings);
  if (!read.ok) return read.missing ? {} : { error: read.error ?? "settings.json 读不了" };
  const provider = trimmed(read.value.defaultProvider);
  const model = trimmed(read.value.defaultModel);
  if (provider === undefined) return { error: "settings.json: defaultProvider 缺失" };
  if (model === undefined) return { error: "settings.json: defaultModel 缺失" };
  const levelRaw = read.value.defaultThinkingLevel;
  if (levelRaw !== undefined && !LEVELS.includes(levelRaw as ThinkingLevel)) {
    return { error: "settings.json: defaultThinkingLevel 必须是 auto/off/low/medium/high/max" };
  }
  return {
    settings: {
      provider,
      model,
      ...(levelRaw === undefined ? {} : { thinkingLevel: levelRaw as ThinkingLevel })
    }
  };
}

export function buildProfile(provider: MachineProvider, model: MachineModel, level: ThinkingLevel = "auto"): ModelProfile {
  const effort = EFFORTS.includes(level as (typeof EFFORTS)[number]) ? (level as ModelProfile["reasoningEffort"]) : undefined;
  const reasoning: ModelProfile["reasoning"] =
    model.reasoning === false ? "auto" : level === "off" ? "off" : effort === undefined ? "auto" : "on";
  return {
    provider: provider.id,
    baseURL: provider.baseURL,
    model: model.id,
    reasoning,
    ...(effort === undefined || reasoning !== "on" ? {} : { reasoningEffort: effort }),
    apiKeyEnv: provider.apiKeyEnv,
    ...(provider.sessionHeader === undefined ? {} : { sessionHeader: provider.sessionHeader }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
    ...(model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities })
  };
}

export type MachineDefault = {
  profile?: ModelProfile;
  settings?: MachineSettings;
  error?: string;
};

/** Missing files mean "no default"; a present but invalid selection is an error. */
export async function readMachineDefault(vfs: Vfs): Promise<MachineDefault> {
  const settingsRead = await readSettings(vfs);
  if (settingsRead.error !== undefined) return { error: settingsRead.error };
  if (settingsRead.settings === undefined) return {};
  const settings = settingsRead.settings;
  const catalog = await readCatalog(vfs);
  const provider = catalog.providers.find((entry) => entry.id === settings.provider);
  const model = provider?.models.find((entry) => entry.id === settings.model);
  if (provider === undefined) {
    return { settings, error: [...catalog.errors, `models.json 里没有 provider ${settings.provider}`].join("；") };
  }
  if (model === undefined) {
    return { settings, error: [...catalog.errors, `provider ${provider.id} 里没有 model ${settings.model}`].join("；") };
  }
  const parsed = parseModelProfile(buildProfile(provider, model, settings.thinkingLevel ?? "auto"));
  if (!parsed.ok) return { settings, error: parsed.errors.join("；") };
  return { profile: parsed.profile, settings };
}

// ---------- cell config.json ----------

export type CellConfig = {
  model?: Record<string, unknown>;
  maxFailures?: MaxFailuresSetting;
};

export function parseMaxFailures(value: unknown): MaxFailuresSetting | undefined {
  if (value === "off") return "off";
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value;
  return undefined;
}

export async function readCellConfig(vfs: Vfs): Promise<CellConfig> {
  const read = await readJsonObject(vfs, "config.json");
  if (!read.ok) return {};
  const model = read.value.model;
  const maxFailures = parseMaxFailures(read.value.maxFailures);
  return {
    ...(isRecord(model) ? { model } : {}),
    ...(maxFailures === undefined ? {} : { maxFailures })
  };
}

export type ProfileResolution = {
  profile: ModelProfile;
  source: "cell" | "machine" | "code";
  error?: string;
};

export function resolveCellProfile(config: CellConfig, machine: MachineDefault): ProfileResolution {
  const pinned = config.model;
  if (pinned !== undefined) {
    if (typeof pinned.provider !== "string" || typeof pinned.baseURL !== "string" || typeof pinned.model !== "string") {
      return {
        profile: DEFAULT_MODEL_PROFILE,
        source: "code",
        error: "config.json 的 model 不是完整 profile：需要 provider、baseURL 和 model"
      };
    }
    const parsed = parseModelProfile({ ...DEFAULT_MODEL_PROFILE, ...pinned });
    if (!parsed.ok) {
      return { profile: DEFAULT_MODEL_PROFILE, source: "code", error: `config.json 的 model 无效：${parsed.errors.join("；")}` };
    }
    return { profile: parsed.profile, source: "cell" };
  }
  if (machine.error !== undefined) return { profile: DEFAULT_MODEL_PROFILE, source: "code", error: machine.error };
  if (machine.profile !== undefined) return { profile: machine.profile, source: "machine" };
  return { profile: DEFAULT_MODEL_PROFILE, source: "code" };
}

export async function patchCellConfig(vfs: Vfs, patch: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  const read = await readJsonObject(vfs, "config.json");
  const current = read.ok ? read.value : {};
  await vfs.writeText("config.json", `${JSON.stringify(patch(current), null, 2)}\n`);
}

// ---------- views for the shell ----------

export type CellConfigView = {
  config: Config;
  profile: ModelProfile;
  credential: ResolvedCredential;
  cellConfig: CellConfig;
  machine: MachineDefault;
};

export async function viewConfig(
  vfs: Vfs,
  env: { id: string; name: string }
): Promise<CellConfigView> {
  const cellConfig = await readCellConfig(vfs);
  const machine = await readMachineDefault(vfs);
  const resolution = resolveCellProfile(cellConfig, machine);
  const credentials = await readCredentials(vfs);
  const credential = resolveCredential(resolution.profile, credentials);
  const key: KeyState = {
    status: credential.status,
    source: credential.source,
    ...(credential.name === undefined ? {} : { name: credential.name }),
    ...(credential.message === undefined ? {} : { message: credential.message })
  };
  const config: Config = {
    id: env.id,
    name: env.name,
    profile: resolution.profile,
    modelSource: resolution.source,
    key,
    ...(machine.settings === undefined ? {} : { defaults: machine.settings }),
    ...(resolution.error === undefined ? {} : { error: resolution.error }),
    maxFailures: cellConfig.maxFailures ?? DEFAULT_MAX_FAILURES,
    ...(resolution.profile.contextWindow === undefined ? {} : { contextWindow: resolution.profile.contextWindow })
  };
  return { config, profile: resolution.profile, credential, cellConfig, machine };
}

export async function viewCatalog(vfs: Vfs): Promise<Catalog> {
  const catalog = await readCatalog(vfs);
  const credentials = await readCredentials(vfs);
  const settingsRead = await readSettings(vfs);
  const providers: CatalogProvider[] = catalog.providers.map((provider) => {
    const credential = resolveCredential({ apiKeyEnv: provider.apiKeyEnv, baseURL: provider.baseURL }, credentials);
    return {
      ...provider,
      key: {
        status: credential.status,
        source: credential.source,
        ...(credential.name === undefined ? {} : { name: credential.name })
      }
    };
  });
  const errors = [...catalog.errors, ...(settingsRead.error === undefined ? [] : [settingsRead.error])];
  const settings = settingsRead.settings;
  const fallback = providers[0];
  const defaultChoice: Defaults | undefined =
    settings !== undefined
      ? { provider: settings.provider, model: settings.model, ...(settings.thinkingLevel === undefined ? {} : { thinkingLevel: settings.thinkingLevel }) }
      : fallback !== undefined
        ? { provider: fallback.id, model: fallback.models[0]?.id ?? "" }
        : undefined;
  return {
    providers,
    ...(defaultChoice === undefined ? {} : { default: defaultChoice }),
    ...(errors.length === 0 ? {} : { error: errors.join("；") })
  };
}
