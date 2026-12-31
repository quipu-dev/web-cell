/** Moving existing entries between directories with conflict policies. */

import * as opfs from "../opfs.js";
import { choiceDialog } from "../ui.js";
import { isAncestor, joinPath } from "./paths.js";
import { planMove } from "./plan.js";

export function createMover(ctx) {
  const { page, isBusy, isAborted, beginBusy, endBusy } = ctx;

  function conflictSummary(conflicts) {
    const names = conflicts.slice(0, 6).map((conflict) => {
      const suffix = conflict.incomingKind === "dir" || conflict.existingKind === "dir" ? "（文件夹）" : "";
      return `${conflict.name}${suffix}`;
    });
    if (conflicts.length > 6) names.push(`等 ${conflicts.length} 个`);
    return names.join("、");
  }

  async function moveItemsToDir(sourceCwd, items, targetDir) {
    if (isBusy() || items.length === 0) return { moved: 0, failed: items };
    if (sourceCwd === targetDir) {
      ctx.showMessage("目标就是当前目录，没有移动任何条目。", "info");
      return { moved: 0, failed: [] };
    }
    for (const item of items) {
      const sourcePath = joinPath(sourceCwd, item.name);
      if (item.kind === "dir" && (targetDir === sourcePath || isAncestor(sourcePath, targetDir))) {
        ctx.showMessage("不能把文件夹移动到它自己或它的子目录里。", "error");
        return { moved: 0, failed: items };
      }
    }
    beginBusy("move", "正在移动…");
    const failures = [];
    const skippedItems = [];
    let keepClipboard = false;
    let moved = 0;
    try {
      const existing = new Map((await opfs.list(targetDir)).map((entry) => [entry.name, entry.kind]));
      let plan = planMove(items, "keep-both", existing);
      if (plan.conflicts.length > 0) {
        const policy = await choiceDialog(page, {
          title: `移动到 ${ctx.displayPath(targetDir)}`,
          message: `目标位置已有同名条目：${conflictSummary(plan.conflicts)}。`,
          options: [
            { value: "keep-both", label: "保留两者", hint: "移动过去的条目自动改名。" },
            { value: "skip", label: "跳过同名", hint: "只移动不冲突的条目。" }
          ],
          confirmLabel: "开始移动"
        });
        if (policy === null) return { moved: 0, failed: [], canceled: true };
        plan = planMove(items, policy, new Map((await opfs.list(targetDir)).map((entry) => [entry.name, entry.kind])));
      }
      for (const action of plan.actions) {
        if (isAborted()) break;
        if (action.op === "skip") {
          skippedItems.push({ name: action.name, kind: action.kind });
          continue;
        }
        if (action.op === "error") {
          failures.push({ item: { name: action.name, kind: action.kind }, error: new Error(action.error) });
          continue;
        }
        try {
          await opfs.moveAt(sourceCwd, action.sourceName, targetDir, action.name);
          moved += 1;
        } catch (error) {
          failures.push({ item: { name: action.sourceName, kind: action.kind }, error });
        }
      }
    } catch (error) {
      failures.push({ item: { name: "", kind: "file" }, error });
      keepClipboard = true;
    } finally {
      endBusy();
    }
    if (!isAborted()) await ctx.refreshAfterChange();
    if (moved > 0 && failures.length === 0 && skippedItems.length === 0) {
      ctx.showMessage(`已移动 ${moved} 项到 ${ctx.displayPath(targetDir)}。`, "success");
    } else if (failures.length > 0) {
      const detail = failures
        .slice(0, 5)
        .map((failure) => `${failure.item?.name || "移动"}：${ctx.describeError(failure.error)}`)
        .join("\n");
      ctx.showMessage(`移动到 ${ctx.displayPath(targetDir)}：成功 ${moved} 项，失败 ${failures.length} 项。\n${detail}`, "error");
    } else if (skippedItems.length > 0) {
      ctx.showMessage(`已移动 ${moved} 项到 ${ctx.displayPath(targetDir)}，跳过 ${skippedItems.length} 个同名条目。`, "info");
    } else if (moved === 0) {
      ctx.showMessage("没有移动任何条目。", "info");
    }
    return {
      moved,
      failed: failures.map((failure) => failure.item).filter((item) => item.name !== ""),
      skipped: skippedItems,
      keepClipboard
    };
  }

  return { moveItemsToDir };
}
