/** Names, defaults, and explanations for the four browser-level files. */

export const MACHINE_FILES = ["AGENTS.md", "models.json", "settings.json", "credentials.env"];

export const MACHINE_DEFAULTS = {
  "AGENTS.md": "# 机器级约定\n\n这里的约定会进入每个细胞的 project_instructions 块（机器级在前）。\n",
  "models.json": `${JSON.stringify(
    {
      providers: {
        official: {
          name: "DeepSeek 官方",
          baseURL: "https://api.deepseek.com",
          apiKeyEnv: "DEEPSEEK_API_KEY",
          models: [{ id: "deepseek-flash", reasoning: true }, { id: "deepseek-chat" }]
        }
      }
    },
    null,
    2
  )}\n`,
  "settings.json": `${JSON.stringify({ defaultProvider: "official", defaultModel: "deepseek-flash" }, null, 2)}\n`,
  "credentials.env": "DEEPSEEK_API_KEY=\n"
};

export const MACHINE_HINTS = {
  "AGENTS.md": "机器级约定：进入每个细胞的 project_instructions 块，排在细胞自己的 AGENTS.md 之前。",
  "models.json": "服务目录：providers.<id> 的 baseURL、apiKeyEnv、可选 sessionHeader 和 models 元数据；不含密钥。",
  "settings.json":
    "机器默认：defaultProvider / defaultModel / 可选 defaultThinkingLevel（auto/off/low/medium/high/max）。选不到时聊天会禁用并报错，不回落官方端点。",
  "credentials.env": "密钥：每行 NAME=value，供 models.json 的 apiKeyEnv 引用。不进细胞目录、不随导出包走。"
};

export const MACHINE_PURPOSES = {
  "AGENTS.md": "机器级约定，进入每个细胞的上下文",
  "models.json": "服务地址、密钥变量与可用模型",
  "settings.json": "默认服务、模型和思考级别",
  "credentials.env": "API Key，供 models.json 引用"
};

export function machineFileFromPath(path) {
  const match = /^config\/([^/]+)$/.exec(path);
  return match !== null && MACHINE_FILES.includes(match[1]) ? match[1] : null;
}

export function machineFilePath(name) {
  return `config/${name}`;
}
