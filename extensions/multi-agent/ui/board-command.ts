/**
 * `/codex board` —— **明细快照**，不是"再看一遍底部那行"。
 *
 * 产品判断（2026-12-13 用户指出重复）：底部 widget 与页脚已经回答"谁在跑、多久、有没有动静"，
 * 所以这个命令再做一份同样的行就是噪音。它要补的是**底部做不到的三件事**：
 * 1. 全量（widget 只留 5 行、完成行 8 秒后消失）——收尾那一刻最需要"刚才那个到底怎么了"；
 * 2. 可操作（每行带 runId，能直接复制去 `/codex follow`；带成本与工具数，回答"这钱花在哪"）；
 * 3. 可留存（落在对话里，能回滚上下文/贴进 issue；widget 会随会话消失）。
 *
 * 边界：只读内存里的 boardRows；不读盘、不改任务状态、**不动 bottom widget**。
 * 想看某个 run 的完整事件流用 `/codex follow <runId>`；想看作业列表用 `/codex jobs`。
 */
import type { ExtensionState } from "../core/types.js";
import type { CostVector } from "../store/cost.js";
import type { CommandRegistrar } from "./command-router.js";

/** 明细最多列多少行：再多就该去 `/codex runs` 看台账，而不是把对话刷满。 */
const MAX_ROWS = 20;

function paint(kind: "ok" | "warn" | "fail" | "run" | "dim", text: string): string {
	if (process.env.NO_COLOR || process.stdout?.isTTY === false) return text;
	const code = { ok: "32", warn: "33", fail: "31", run: "36", dim: "2" }[kind];
	return `\x1b[${code}m${text}\x1b[0m`;
}

function usage(cost?: CostVector): string {
	if (!cost) return "";
	const parts: string[] = [];
	const tokens = (cost.tokens?.input ?? 0) + (cost.tokens?.output ?? 0);
	if (tokens) parts.push(`${Math.round(tokens / 1000)}k tok`);
	if (cost.credits) parts.push(`${cost.credits} cr`);
	return parts.join(" / ");
}

export function registerBoardCommand(router: CommandRegistrar, state: ExtensionState): void {
	router.addCommand("board", {
		description: "展开所有 agent 的明细（全量 + runId + 成本）：/codex board",
		handler: async (args, ctx) => {
			const now = Date.now();
			const rows = [...state.boardRows.values()].sort((left, right) => right.startedAt - left.startedAt);
			const running = rows.filter((row) => !row.done).length;
			const finished = rows.length - running;
			const head = [
				paint(running ? "run" : "dim", `${running} 个在跑`),
				finished ? paint("dim", `${finished} 个已结算`) : "",
				rows.length > MAX_ROWS ? paint("dim", `只列最近 ${MAX_ROWS} 个，其余见 /codex runs`) : "",
			]
				.filter(Boolean)
				.join(paint("dim", " · "));
			if (!rows.length)
				return ctx.ui.notify(
					"现在没有 agent 记录。派发后用 `/codex board` 能在这里看到：runId · 账户/模型 · 任务 · 耗时 · 工具数 · 令牌/credits · 最后动作。",
					"info",
				);
			const lines = rows.slice(0, MAX_ROWS).map((row) => {
				const who = row.target ?? row.agent;
				// 状态符号与 widget 同一套语义：● 在跑 / ✓ 完成 / ✗ 失败 / ◐ 等回答；
				// 与 widget 的区别是这里**不删完成行**，也不截断动作文本。
				const done = row.done;
				const status = !done
					? paint(row.waiting ? "warn" : "run", row.waiting ? "◐" : "●")
					: done.status === "completed"
						? paint("ok", "✓")
						: done.status === "awaiting"
							? paint("warn", "◐")
							: paint("fail", "✗");
				const ms = done?.ms ?? now - row.startedAt;
				const bits = [
					status,
					// runId 不截断：这一行的价值就是"能复制去 /codex follow"。
					paint("dim", row.id),
					who,
					row.label,
					paint("dim", `${(ms / 1000).toFixed(0)}s`),
					row.tools ? paint("dim", `${row.tools} 工具`) : "",
					usage(done?.cost),
					done && done.status !== "completed" ? paint("fail", done.status) : "",
					!done && row.lastAction ? paint("dim", row.lastAction.replace(/\s+/gu, " ").trim().slice(0, 60)) : "",
				].filter(Boolean);
				return bits.join(" · ");
			});
			ctx.ui.notify(
				[head, ...lines, paint("dim", "看某个的完整事件流：/codex follow <runId>；作业列表：/codex jobs")].join("\n"),
				"info",
			);
		},
	});
}
