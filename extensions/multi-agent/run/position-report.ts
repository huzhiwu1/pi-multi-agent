/**
 * 参与方报告 → 立场：优先结构化 JSON，其次 json 代码块，最后保留未解析原文。
 *
 * 独立成模块是因为讨论编排文件已超过行数上限；这里只处理不可信报告文本，不读盘、不派发。
 * `unparsed` 与传输失败的 `failed` 分开：前者确实有报告，裁判应能读到它说了什么。
 */
import type { Position } from "../core/discussion.js";

function jsonObjectAt(text: string, start: number): string | undefined {
	let depth = 0;
	let inString = false;
	for (let index = start; index < text.length; index++) {
		const character = text[index];
		if (inString) {
			if (character === "\\") index++;
			else if (character === '"') inString = false;
			continue;
		}
		if (character === '"') inString = true;
		else if (character === "{") depth++;
		else if (character === "}" && --depth === 0) return text.slice(start, index + 1);
	}
	return undefined;
}

/**
 * 取最后一个带 claim 的立场对象：结论通常在报告末尾，前面的同形对象往往只是格式示例。
 *
 * 也要认得**报告信封**：外部 agent 的结构化输出永远是 `{status,summary,report,…}`，
 * 立场常常被塞在 `report` 里（对象）或 `report` 字符串里（qoder 会把 q1/q2 写成散文再夹一段 JSON）。
 * 实测 2026-12-13：两个参与方都答对了却被判 unparsed / 抛错，整场讨论降为 no-decision。
 */
function structuredPosition(text: string, depth = 0): Position | undefined {
	let found: Position | undefined;
	for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
		const candidate = jsonObjectAt(text, start);
		if (candidate === undefined) continue;
		try {
			const value: unknown = JSON.parse(candidate);
			if (typeof value !== "object" || value === null) continue;
			// 类型系统表达不了"JSON.parse 的结果里有字符串 claim"这个运行时判断，所以在判断之后才收窄类型。
			const outer = value as { claim?: unknown; report?: unknown };
			// 空 claim 不是立场：与下面嵌套分支的 `&& inner.claim` 同口径（评审 set3 low）。
			if (typeof outer.claim === "string" && outer.claim.trim()) found = value as Position;
			// 信封里的立场：`report` 是对象就直接取，是字符串就再扫一层（最多两层，避免自引用文本无限递归）。
			else if (depth < 2 && outer.report !== undefined) {
				const inner =
					typeof outer.report === "string"
						? structuredPosition(outer.report, depth + 1)
						: structuredPosition(JSON.stringify(outer.report), depth + 1);
				if (inner && typeof inner.claim === "string" && inner.claim) found = inner;
			}
		} catch {
			/* 花括号片段不是 JSON（比如报告里的代码示例）：跳过 */
		}
	}
	return found;
}

/** 原文最多 800 字符：足够裁判理解立场，又不让失控输出淹没后续轮次与 L1 纪要。 */
export function parsePositionReport(text: string): Position {
	const direct = structuredPosition(text);
	if (direct) return direct;
	// 直接扫描通常已能命中代码块；显式 fallback 锁住 ```json 这一兼容契约，防止扫描策略调整时悄悄退化。
	for (const match of text.matchAll(/```json\s*([\s\S]*?)```/gi)) {
		const fenced = structuredPosition(match[1]);
		if (fenced) return fenced;
	}
	return {
		agentId: "",
		round: 0,
		claim: "",
		evidence: [],
		risks: [],
		verdict: "uncertain",
		confidence: 0,
		answered: [],
		status: "unparsed",
		reason: "报告里没有找到带 claim 的立场 JSON",
		rawText: text.slice(0, 800),
	};
}
