import { readReceipt } from "../store/receipt.js";

/**
 * 合并门禁：外部 agent 没有自报 completed 时，默认拒绝把补丁并回主工作区。
 *
 * 为什么放在 core 而不是内联进 slash command：门禁规则要能被单测直接钉住。
 * 业界通行做法是「红了不进主干」——一次错误合并的人工回滚成本，远高于让 agent 再来一轮。
 * `force` 是唯一例外：partial 常常只是「本机跑不了验证」，那种情况人确认后仍应允许合并。
 */
export function mergeRefusal(input: {
	declared: string;
	runDir: string;
	ref?: string;
	blocker?: string;
	/** `status` 的来源（回执 `reportIndex.statusSource`）：`prose` 的 completed 不自动放行。 */
	statusSource?: "structured" | "prose";
	planOnly?: boolean;
	force?: boolean;
}): string | undefined {
	// 读不到**任何**证据时不能默认"这是实现任务"：那等于把"无法确认"当成"可以合并"。
	// 真实场景：run 目录被清、回执写了一半、或人指错了 runDir。
	// 证据来源（meta 退役 C1）：回执的 evidence.planOnly；老 run 没有回执则直接拒绝。
	if (input.planOnly === undefined) {
		let receipt: ReturnType<typeof readReceipt>;
		try {
			receipt = readReceipt(input.runDir);
		} catch (error) {
			return `不合并：无法读取 ${input.runDir}/receipt.json（${error instanceof Error ? error.message : error}），先确认这次 run 是计划还是实现。`;
		}
		// 读不到回执 = 无法确认 → 拒绝（这一条必须留着：run 目录被清、人指错目录都在这里挡住）。
		if (!receipt) return `不合并：${input.runDir} 没有回执（无法确认这是计划还是实现）。先确认 run 目录，或去 /codex runs 按名字找。`;
		// C2（meta 退役）之后，回执只在**计划任务**里写 `evidence.planOnly`；实现任务没有这个字段。
		// 所以"回执在、字段缺"必须按 **false（实现）** 处理，否则每份新回执都会被判成"证据缺失"而
		// 拒绝合并——2026-12-13 实测：worktree run 全部合不进来，报的就是那句话。
		input = { ...input, planOnly: receipt.evidence?.planOnly === true };
	}
	const planOnly = input.planOnly;
	if (planOnly) return "不合并：这是计划；去合实现那一步，或用 resume 继续实现。";
	if (input.force) return undefined;
	const declared = String(input.declared ?? "").trim();
	// 散文兜底的 `completed` 是我们从正文**合成**的（`proseFallback`）：正文里说"我卡住了""需要你定"
	// 也会被合成为 completed，直接放行等于把 blocked 当成功合入主干。要合就显式 --force。
	if (declared === "completed" && input.statusSource === "prose")
		return (
			`不合并：这次 run 的终态是**从散文合成的 completed**（不是它的结构化声明），无法据此判断它有没有卡住。
` + `先读 ${input.runDir}/report.md；确认要合就用 /codex merge ${String(input.ref ?? "").trim() || "latest"} --force（验证门禁仍然生效）。`
		);
	if (declared === "completed") return undefined;
	const blocker = String(input.blocker ?? "").trim();
	const ref = String(input.ref ?? "").trim() || "latest";
	return (
		`不合并：这次 run 自报 status=${declared || "未知"}${blocker ? `（blocker：${blocker}）` : ""}。\n` +
		`先读 ${input.runDir}/report.md 决定下一步；确认要合就用 /codex merge ${ref} --force（会跳过本门禁，验证门禁仍然生效）。`
	);
}
