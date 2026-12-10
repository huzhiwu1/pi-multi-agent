/**
 * 交互层：怎么把「待答问题」变成一次答复（选择器 → 输入框 → 派发）。
 *
 * 为什么不放在 questions.ts：那里是**数据契约**（createQuestions / consume / finish，
 * 以及 codex_answer / ask_user 两个工具）。人机交互是另一件事——它依赖 ctx.ui，
 * 且只有命令与快捷键两条入口。两者混在一个文件里会同时越过 450 行上限并让改动互相牵连。
 *
 * 契约：本文件只调用 questions.ts 导出的 answerQuestion / Questions 类型，
 * 不直接读写 questions.json。
 */
import type { CommandRegistrar } from "./command-router.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExtensionState, RunResult, TaskSpec } from "../core/types.js";
import { answerQuestion, type Question, type Questions } from "./questions.js";

/** 「等了多久」比时间戳有用：人回来时只关心这问题压了几天。 */
function waitedFor(createdAt: number, now = Date.now()): string {
	const mins = Math.floor((now - createdAt) / 60_000);
	if (mins < 1) return "刚刚";
	if (mins < 60) return `${mins} 分钟前`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours} 小时前`;
	return `${Math.floor(hours / 24)} 天前`;
}

/**
 * 选一个待答问题。
 *
 * 交互顺序是「先看清、再作答」：一个就直接展示完整问题，多个先列摘要（含等待时长）
 * 再展示详情——不让人靠 20 位哈希或半句摘要猜是哪一个。
 */
async function pickOpenQuestion(questions: Questions, ctx: ExtensionContext): Promise<Question | undefined> {
	const open = questions.open();
	if (!open.length) {
		ctx.ui.notify("没有待回答的问题", "info");
		return undefined;
	}
	if (open.length === 1) return open[0];
	const labels = open.map((q) => `${waitedFor(q.createdAt)} · ${q.runId.slice(0, 14)} · ${q.question.replace(/\s+/g, " ").slice(0, 44)}`);
	const picked = await ctx.ui.select(`选择要回答的问题（共 ${open.length} 个，最早的在最前）`, labels);
	const index = picked ? labels.indexOf(picked) : -1;
	if (index < 0) {
		ctx.ui.notify("已取消，问题仍保留", "info");
		return undefined;
	}
	return open[index];
}

/**
 * 交互式作答：选问题 → 看完整原文 → 输入答复 → 派发。
 *
 * 命令与快捷键共用这一段：两条入口的行为必须一致，否则用户按 ctrl+q 和敲命令
 * 会得到不同的取消语义（一边保留问题、另一边把它消费掉）。
 */
export async function answerInteractive(
	questions: Questions,
	state: ExtensionState,
	ctx: ExtensionContext,
	launch: (spec: TaskSpec, cwd: string) => Promise<RunResult | { kind: "detached"; jobId: string }>,
): Promise<void> {
	questions.recover();
	const target = await pickOpenQuestion(questions, ctx);
	if (!target) return;
	const typed = await ctx.ui.input(
		`${target.question}\n\n下一步：${target.nextStep}\n（${target.agent} · ${target.runId.slice(0, 14)} · ${waitedFor(target.createdAt)}发起）`,
		"输入答复，回车提交（Esc 取消）",
	);
	if (!typed?.trim()) return ctx.ui.notify("已取消，问题仍保留", "info");
	const answered = await answerQuestion(questions, state, target.questionId, typed.trim(), ctx.cwd ?? process.cwd(), launch);
	// 答完立刻重绘：待答数、board 行的「等回答」标记都要跟着变。
	state.refreshAgentStatus?.(ctx);
	if ("kind" in answered && answered.kind === "detached") {
		// 后台继续：不阻塞 UI，完成时由 detach-job 主动唤醒。
		ctx.ui.notify(`已答复，后台继续：job ${answered.jobId}（完成会通知你）`, "info");
		return;
	}
	// 走到这里的 `answered` 一定是 RunResult（上面已经把 detached 分支 return 掉了），
	// 但 TS 认不出这个收窄（联合里的 "kind" 只在一边），这里显式收窄一次。
	const settled = answered as RunResult;
	ctx.ui.notify(
		settled.status === "awaiting"
			? `已答复，${settled.id} 再次提问：${settled.structured?.blocker ?? ""}`
			: `${settled.id}: ${settled.status}`,
		settled.status === "failed" ? "error" : "info",
	);
}

/**
 * 快捷键入口。**注册两个键**，因为 `ctrl+q` 在很多终端/tmux 里是 XON 流控（0x11），
 * 按键根本到不了 Pi —— 用户按了"没反应"，而页脚还写着 ctrl+q（实测反馈）。
 * `alt+q` 走 ESC 序列，终端不会拦；两个都注册，谁先到算谁。
 */
/** 页脚提示用的主键：选终端不会吃掉的 `alt+q`（ctrl+q 在很多终端是 XON 流控）。 */
export const ANSWER_SHORTCUT_HINT = "alt+q";
export const ANSWER_SHORTCUTS = ["alt+q", "ctrl+q"] as const;

export function registerAnswerShortcut(
	pi: ExtensionAPI,
	state: ExtensionState,
	launch: (spec: TaskSpec, cwd: string) => Promise<RunResult | { kind: "detached"; jobId: string }>,
) {
	const questions = state.questions;
	if (!questions) return;
	const handler = async (ctx: ExtensionContext) => {
		state.lastCtx = ctx;
		state.uiCtx = ctx;
		try {
			await answerInteractive(questions, state, ctx, launch);
		} catch (error) {
			// 静默失败最糟：用户按了键、什么也没发生，只会以为功能坏了。
			ctx.ui.notify(`回答失败：${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	};
	for (const key of ANSWER_SHORTCUTS) {
		try {
			pi.registerShortcut(key, { description: "回答外部 agent 的提问（有 awaiting 时）", handler });
		} catch {
			/* 某个键被别的扩展占了不影响另一个 */
		}
	}
}

export function registerAnswerCommand(
	router: CommandRegistrar,
	state: ExtensionState,
	launch: (spec: TaskSpec, cwd: string) => Promise<RunResult | { kind: "detached"; jobId: string }>,
) {
	const questions = state.questions;
	if (!questions) return;
	router.addCommand("answer", {
		description: "列待答问题或回答：/codex answer <questionId|runId> <answer...>",
		handler: async (args, ctx: ExtensionContext) => {
			state.lastCtx = ctx;
			state.uiCtx = ctx;
			try {
				const match = (args ?? "").trim().match(/^(\S+)\s+([\s\S]+)$/);
				if (!match) return answerInteractive(questions, state, ctx, launch);
				const answered = await answerQuestion(questions, state, match[1], match[2], ctx.cwd ?? process.cwd(), launch);
				if ("kind" in answered && answered.kind === "detached")
					return ctx.ui.notify(`已答复，后台继续：job ${answered.jobId}（完成会通知你）`, "info");
				// 上面已 return 掉 detached 分支；TS 认不出联合收窄，这里显式收窄一次。
				const result = answered as RunResult;
				const notice = questions.claimNotifications([result]);
				ctx.ui.notify(
					notice || `${result.id}: ${result.status}\n${result.error ?? result.structured?.summary ?? ""}`,
					result.status === "failed" ? "error" : "info",
				);
			} catch (error) {
				ctx.ui.notify(String(error), "warning");
			}
		},
	});
}
