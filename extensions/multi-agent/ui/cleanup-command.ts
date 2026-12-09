/**
 * `/agent-cleanup`：两件卫生工作放一起——孤儿 qoder daemon + 残留 worktree。
 *
 * 为什么单独一个文件：agent-commands.ts 已到 450 行上限（本仓库硬约束），
 * 而这条命令的判定逻辑（登记表/启发式/worktree 三档）本身够独立，适合拆出来。
 *
 * 共同原则：**默认只报告，`--yes` 才动手**。这台机器上有些 qoderclicn 是别的 bot 起的，
 * worktree 里也可能有还没合并的产物——静默删除的代价远大于留一堆目录。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import { WORKTREE_DIR } from "../core/config.js";
import { inspectWorktrees, reapCleanWorktrees } from "../core/worktree-reap.js";
import { findOrphanDaemons, reapOrphanDaemonsConfirming } from "../core/reap-daemons.js";

/**
 * 回收孤儿 qoder daemon：Pi 被强杀时 SDK daemon 没人收尾，会以 ppid=1 挂几天占内存。
 * 默认只报清单（含判定依据）；`--yes` 才真回收，走同一套判据。
 * 为什么默认不杀：这台机器上有些 qoderclicn 是别的 bot 起的，只有登记过的才敢确认主人已死。
 */
export function registerCleanupCommand(pi: ExtensionAPI, _state?: ExtensionState): void {
	pi.registerCommand("agent-cleanup", {
		description: "回收孤儿 qoder daemon（默认只报告，加 --yes 才杀）",
		handler: async (args, ctx) => {
			const yes = (args ?? "").includes("--yes");
			// worktree 卫生：并行写的副本会堆着。只清"无改动+无独立提交+run 已结束"的，
			// 有产物的列出来交给人判断——这条不做成自动静默删除，因为产物可能要合并。
			const repo = ctx?.cwd ?? process.cwd();
			const worktrees = inspectWorktrees({ worktreeDir: WORKTREE_DIR, repoCwd: repo });
			const safe = worktrees.filter((entry) => entry.state === "safe");
			const pending = worktrees.filter((entry) => entry.state !== "safe");
			if (yes && safe.length) reapCleanWorktrees({ worktreeDir: WORKTREE_DIR, repoCwd: repo });
			const worktreeReport = worktrees.length
				? [
						`worktree：${worktrees.length} 个副本，可安全清理 ${safe.length} 个，需人工判断 ${pending.length} 个`,
						...pending.slice(0, 5).map((entry) => `  [${entry.state}] ${entry.path} — ${entry.detail}`),
					].join("\n")
				: "worktree：没有残留副本";
			const orphans = findOrphanDaemons();
			if (!orphans.length) return ctx.ui.notify(`没有超过 1 小时的孤儿 qoder daemon。\n${worktreeReport}`, "info");
			const totalMb = orphans.reduce((sum, o) => sum + o.rssMb, 0);
			const lines = orphans.map(
				(o) =>
					`  pid=${o.pid}  ${o.rssMb}MB  已运行 ${Math.round(o.elapsedSec / 60)}min  [${o.autoReapable ? "登记确认" : "仅启发式"}] ${o.reason}`,
			);
			if (!yes) {
				return ctx.ui.notify(
					[
						`孤儿 qoder daemon ${orphans.length} 个，回收可释放约 ${totalMb}MB：`,
						...lines,
						worktreeReport,
						"确认回收：/agent-cleanup --yes",
					].join("\n"),
					"warning",
				);
			}
			const result = await reapOrphanDaemonsConfirming(false);
			ctx.ui.notify(
				`${worktreeReport}\n已回收 ${result.killed} 个孤儿 daemon，释放约 ${result.freedMb}MB` +
					`${result.forced ? `（其中 ${result.forced} 个 SIGTERM 没走、已 SIGKILL）` : ""}` +
					`${result.skipped ? `（${result.skipped} 个没杀成）` : ""}`,
				"info",
			);
		},
	});
}
