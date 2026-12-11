/**
 * 讨论转录的只读查看入口：按轮渲染结构化立场，并为未解析报告保留可读原文。
 *
 * 这里不重新计算收敛或裁决，只读 store/discussion-files.ts 已落盘的真相；
 * `/codex discuss` 只负责选 run 与展示，避免 UI 再长出一套讨论状态机。
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionState } from "../core/types.js";
import { readDecision, readDiscussionManifest, readRoundPositions } from "../store/discussion-files.js";
import type { CommandRegistrar } from "./command-router.js";

/** 按创建时间选最新讨论；runId 是随机短号，按目录名排序会把旧讨论误当最新。 */
export function resolveDiscussionRun(runsDir: string, reference = "latest"): string | undefined {
	if (!existsSync(runsDir)) return undefined;
	const candidates = readdirSync(runsDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && (reference === "latest" || entry.name.includes(reference)))
		.map((entry) => join(runsDir, entry.name))
		.filter((runDir) => existsSync(join(runDir, "discussion", "manifest.json")));
	let latest: { runDir: string; createdAt: number } | undefined;
	for (const runDir of candidates) {
		const manifest = readDiscussionManifest(join(runDir, "discussion"));
		if (manifest && (!latest || manifest.createdAt > latest.createdAt)) latest = { runDir, createdAt: manifest.createdAt };
	}
	return latest?.runDir;
}

export function renderDiscussion(runDir: string): string {
	const dir = join(runDir, "discussion");
	const manifest = readDiscussionManifest(dir);
	if (!manifest) return `还没有可查看的讨论：${dir} 下没有 manifest.json。先调用 discuss 工具发起一场讨论。`;
	const lines = [
		`讨论 ${manifest.runId} · 状态 ${manifest.state} · 第 ${manifest.round}/${manifest.limits.maxRounds} 轮`,
		`问题：${manifest.agenda.problem}`,
		`目录：${dir}`,
	];
	for (let round = 1; round <= manifest.round; round += 1) {
		const transcript = join(dir, `r${round}.jsonl`);
		lines.push("", `第 ${round} 轮 · 转录 ${transcript}${existsSync(transcript) ? "" : "（尚未生成）"}`);
		const positions = readRoundPositions(dir, round);
		if (!positions.length) {
			lines.push("（本轮还没有立场落盘）");
			continue;
		}
		for (const position of positions) {
			const parseState = position.status === "unparsed" ? "未解析" : position.status === "failed" ? "失败" : "已解析";
			lines.push(`- ${position.agentId} · 解析状态：${parseState}`);
			lines.push(`  立场：${position.claim || "（没有结构化立场）"} · 结论：${position.verdict} · 置信度：${position.confidence}`);
			lines.push(`  依据：${position.evidence.join("、") || "无"}`);
			lines.push(`  风险：${position.risks.join("；") || "无"}`);
			if (position.reason) lines.push(`  原因：${position.reason}`);
			if (position.rawText) lines.push(`  原文片段：${position.rawText}`);
		}
	}
	const decision = readDecision(dir);
	if (decision) lines.push("", `裁决：${decision.decision}`, `裁决来源：${decision.decidedBy} · ${decision.decisionSource}`);
	return lines.join("\n");
}

export function registerDiscussCommand(router: CommandRegistrar, state: ExtensionState): void {
	router.addCommand("discuss", {
		description: "查看多 agent 讨论的逐轮立场与原文（默认最新一场）",
		handler: async (args, ctx) => {
			const reference = args.trim() || "latest";
			try {
				const runDir = resolveDiscussionRun(state.runsDir, reference);
				if (!runDir) {
					ctx.ui.notify(
						reference === "latest"
							? "还没有任何讨论。先调用 discuss 工具发起一场，再用 /codex discuss 查看。"
							: `找不到讨论 ${reference}。用 /codex discuss latest 查看最新一场。`,
						"warning",
					);
					return;
				}
				ctx.ui.notify(renderDiscussion(runDir), "info");
			} catch (error) {
				ctx.ui.notify(`讨论转录读取失败：${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
