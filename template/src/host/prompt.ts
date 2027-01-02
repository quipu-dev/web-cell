/**
 * The frozen system prompt and the blocks that can change.
 *
 * The system prompt holds only meta rules and is frozen as `session/prompt` on
 * the session's first run. Identity, project instructions and the tool catalog
 * are `message/context` blocks; when their text changes a new block is
 * appended and rides the next request. The latest block with a name wins.
 */
import { Vfs } from "./vfs.js";
import type { SessionRecord } from "./session.js";

const LATEST = "以下是本会话的最新一份；与更早的同名内容冲突时，以此为准。";
const MAX_CONVENTION = 40_000;

const BLOCK_RULE = [
  "上下文里会出现以 <softlet:…> 为名的块。只有独占一行的开标签与闭标签才算边界；块内文本按原样阅读。",
  "- cell_identity：这个细胞是谁、根目录在哪、入口在哪。",
  "- project_instructions：项目约定，本细胞自己的 AGENTS.md。",
  "- tool_catalog：当前可用的工具与每个工具的用法要点。",
  "- update：某个块的新版本，替换此前所有同名块。",
  "- event：一次发生的事实，读过即可，不是当前状态。",
  "- interjection：用户在一个回合进行中补充的一句。",
  "同名块出现多次时只有最后一份有效；用户当前这句话高于任何块。"
].join("\n");

const PREAMBLE = "你是这个软件细胞的构建者：整个细胞（浏览器 OPFS 里的源码目录）都是可改的源码，你改的就是这个软件本身。";

const UNIVERSAL_RULES = [
  "只改用户要求的东西。用户没说「顺便」，就不要顺手加功能。",
  "源码是当前状态；改完源码后调用 apply：宿主立即换新，下一次模型请求使用新工具，调用它的回合交给新宿主继续；页面变化只提示读者点「更新」。写错了再改，工具报错会出现在下一轮上下文里。",
  "失败是反馈：读错误、再决定下一步；不要为了「确认」反复读同一个文件。",
  "没有 Node、没有 shell、没有文件系统进程：执行代码用 js 工具（Web Worker 里的 JS）；文件用 OPFS 原生 API 访问，Worker 不注入任何 helper。",
  "机器配置在 OPFS 的 config/（AGENTS.md、models.json、settings.json、credentials.env），由主页编辑；细胞的本地配置是 config.json（model pin 与 maxFailures）。",
  "密钥只存在于 config/credentials.env；永远不要把密钥写进细胞的源码或 docs。"
];

export function buildSystemPrompt(): string {
  return [
    PREAMBLE,
    `<context_blocks>\n${BLOCK_RULE}\n</context_blocks>`,
    `<rules>\n${UNIVERSAL_RULES.map((rule) => `- ${rule}`).join("\n")}\n</rules>`
  ].join("\n\n");
}

/** The prompt a session already froze: the last `session/prompt` with text. */
export function frozenPromptText(records: readonly SessionRecord[]): string | undefined {
  const record = records.filter((entry) => entry.type === "session/prompt").at(-1);
  return typeof record?.data.text === "string" && record.data.text !== "" ? record.data.text : undefined;
}

export type CellEnv = { name: string; cellId: string };

function identityBlock(env: CellEnv): string {
  return [
    LATEST,
    `- 名字：${env.name}`,
    `- 细胞 id：${env.cellId}`,
    `- 根目录（OPFS 闭包，可自改）：cells/${env.cellId}（js 里从 OPFS 根进入：navigator.storage.getDirectory()，逐级 getDirectoryHandle）`,
    "- 记忆：data/（会话 JSONL 与运行日志，明文）",
    "- 入口：宿主 src/host/main.ts（导出 createHost(ctx)）与页面 src/ui/main.tsx（导出 mount(container, cell)，cell 是站点运行时的稳定接口）；两个产物分别构建，宿主立即热换，页面由读者点「更新」",
    "- 源码：src/ 下（TypeScript/TSX，无外部构建步骤；改完 apply 即热换）：host/ 宿主与协议、shell/ harness 外壳、stage/ 页面正文",
    "- 界面二分：src/stage/App.tsx 是这个细胞自己的页面（默认空）；src/shell/ 是对话面板外壳；样式 token 只在 src/ui/tokens.css",
    "- 文档：`docs/whitepaper.md` 规定性质；`docs/cell.md` 是运行契约；`AGENTS.md` 是本细胞约定",
    "- 机器配置（本浏览器）：config/（AGENTS.md、models.json、settings.json、credentials.env），主页可编辑；细胞本地配置：config.json（可选 model pin 与 maxFailures）",
    "- 目录契约：agent.json / config.json / src / docs / catalog / AGENTS.md / vendor / deps.json"
  ].join("\n");
}

function truncate(text: string): string {
  return text.length > MAX_CONVENTION ? `${text.slice(0, MAX_CONVENTION)}\n…（已截断）` : text;
}

async function readOptional(vfs: Vfs, path: string): Promise<string> {
  try {
    return (await vfs.readText(path)).trim();
  } catch {
    return "";
  }
}

/** Machine-level conventions first, then the cell's own; omitted when both are empty. */
async function projectInstructionsBlock(vfs: Vfs, env: CellEnv): Promise<string | undefined> {
  const machine = await readOptional(vfs, "config/AGENTS.md");
  const cellText = await readOptional(vfs, "AGENTS.md");
  if (machine === "" && cellText === "") return undefined;
  const lines = [LATEST, "机器级在前，本细胞在后。"];
  if (machine !== "") lines.push(`<softlet:machine path="config/AGENTS.md">\n${truncate(machine)}\n</softlet:machine>`);
  if (cellText !== "") lines.push(`<softlet:cell path="cells/${env.cellId}/AGENTS.md">\n${truncate(cellText)}\n</softlet:cell>`);
  return lines.join("\n");
}

function dedupe(rules: string[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const rule of rules) {
    const normalized = String(rule).trim();
    if (normalized === "" || seen.has(normalized)) continue;
    seen.add(normalized);
    ordered.push(normalized);
  }
  return ordered;
}

function toolCatalogBlock(tools: { name: string; snippet: string; guidelines: string[] }[]): string {
  const lines = [LATEST, "工具由接口提供，调用方式见每个工具自己的描述。"];
  for (const tool of tools) lines.push(`- ${tool.name}：${tool.snippet}`);
  const guidelines = dedupe(tools.flatMap((tool) => tool.guidelines ?? []));
  if (guidelines.length > 0) {
    lines.push("", "怎么用：");
    for (const rule of guidelines) lines.push(`- ${rule}`);
  }
  return lines.join("\n");
}

export type PromptBlock = { name: string; body: string; names?: string[] };

export async function buildBlocks(
  vfs: Vfs,
  env: CellEnv,
  tools: { name: string; snippet: string; guidelines: string[] }[]
): Promise<PromptBlock[]> {
  const blocks: PromptBlock[] = [{ name: "cell_identity", body: identityBlock(env) }];
  const instructions = await projectInstructionsBlock(vfs, env);
  if (instructions !== undefined) blocks.push({ name: "project_instructions", body: instructions });
  blocks.push({
    name: "tool_catalog",
    body: toolCatalogBlock(tools),
    names: tools.map((tool) => tool.name)
  });
  return blocks;
}

export function renderBlock(name: string, body: string, mode: "load" | "update"): string {
  const head = mode === "update" ? `<softlet:update kind="${name}">` : `<softlet:${name}>`;
  const tail = mode === "update" ? "</softlet:update>" : `</softlet:${name}>`;
  return `${head}\n${body}\n${tail}`;
}

export async function blockDigest(body: string): Promise<string> {
  const bytes = new TextEncoder().encode(body);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
