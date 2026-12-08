import { readFileSync } from "node:fs";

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
	planOnly?: boolean;
	force?: boolean;
}): string | undefined {
	let planOnly = input.planOnly;
	if (!planOnly) {
		try {
			planOnly = Boolean(JSON.parse(readFileSync(`${input.runDir}/meta.json`, "utf8")).planOnly);
		} catch {}
	}
	if (planOnly) return "不合并：这是计划；去合实现那一步，或用 resume 继续实现。";
	if (input.force) return undefined;
	const declared = String(input.declared ?? "").trim();
	if (declared === "completed") return undefined;
	const blocker = String(input.blocker ?? "").trim();
	const ref = String(input.ref ?? "").trim() || "latest";
	return (
		`不合并：这次 run 自报 status=${declared || "未知"}${blocker ? `（blocker：${blocker}）` : ""}。\n` +
		`先读 ${input.runDir}/report.md 决定下一步；确认要合就用 /codex-merge ${ref} --force（会跳过本门禁，验证门禁仍然生效）。`
	);
}
