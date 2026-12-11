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

/** 取最后一个带 claim 的对象：结论通常在报告末尾，前面的同形对象往往只是格式示例。 */
function structuredPosition(text: string): Position | undefined {
	let found: Position | undefined;
	for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
		const candidate = jsonObjectAt(text, start);
		if (candidate === undefined) continue;
		try {
			const value: unknown = JSON.parse(candidate);
			// 类型系统表达不了"JSON.parse 的结果里有字符串 claim"这个运行时判断，所以在判断之后才收窄类型。
			if (typeof value === "object" && value !== null && typeof (value as { claim?: unknown }).claim === "string")
				found = value as Position;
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
