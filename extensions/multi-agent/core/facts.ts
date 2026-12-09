/**
 * 事实摘录（facts）：把"主 agent 说的事实"换成**原文**。
 *
 * 为什么需要：派单里最常错的一类不是格式，而是**凭记忆复述规范**——
 * 例如把 L1/L2 的定义说反、把字段名写成旧名。JSON Schema 只能校验形状，
 * 管不了"这句话对不对"。这里的做法是：主 agent 只给 路径 + 行号，
 * 由系统读取原文嵌入 brief，并记 sha256；它想改写也没有机会。
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { FactRef } from "./types.js";

/** 单条摘录上限：事实要小到能核对，大到能把 brief 撑爆就没意义了。 */
export const FACT_MAX_LINES = 120;
export const FACT_MAX_BYTES = 16 * 1024;
export const FACT_MAX_COUNT = 5;

export interface RenderedFact {
	ref: FactRef;
	/** 实际使用的行区间（缺省时取文件头 FACT_MAX_LINES 行） */
	lines: [number, number];
	text: string;
	sha256: string;
}

export interface FactResult {
	facts: RenderedFact[];
	errors: string[];
}

export function collectFacts(cwd: string, refs: readonly FactRef[] | undefined): FactResult {
	const facts: RenderedFact[] = [];
	const errors: string[] = [];
	if (!refs?.length) return { facts, errors };
	if (refs.length > FACT_MAX_COUNT) errors.push(`facts 最多 ${FACT_MAX_COUNT} 条，收到 ${refs.length} 条`);
	for (const [index, ref] of refs.entries()) {
		const field = `facts[${index}]`;
		const path = isAbsolute(ref.path) ? ref.path : resolve(cwd, ref.path);
		let body: string;
		try {
			if (!statSync(path).isFile()) throw new Error("不是文件");
			body = readFileSync(path, "utf8");
		} catch {
			errors.push(`${field}: ${ref.path} 不存在或不可读`);
			continue;
		}
		const all = body.split("\n");
		const start = Math.max(1, ref.lines?.[0] ?? 1);
		const end = ref.lines?.[1] ?? Math.min(all.length, start + FACT_MAX_LINES - 1);
		if (end < start) {
			errors.push(`${field}: 行区间 ${start}-${end} 不合法`);
			continue;
		}
		const text = all.slice(start - 1, end).join("\n");
		if (Buffer.byteLength(text) > FACT_MAX_BYTES) {
			errors.push(`${field}: ${ref.path}:${start}-${end} 超过 ${FACT_MAX_BYTES} 字节，请缩小行区间`);
			continue;
		}
		facts.push({
			ref: { path: ref.path, lines: [start, end] },
			lines: [start, end],
			text,
			sha256: createHash("sha256").update(text).digest("hex"),
		});
		if (facts.length > FACT_MAX_COUNT) break;
	}
	return { facts, errors };
}

/** 渲染成 brief 的一节：明确标注"原文，勿改写"。 */
export function renderFacts(facts: readonly RenderedFact[]): string {
	if (!facts.length) return "";
	const blocks = facts.map((fact) =>
		[
			`### ${fact.ref.path}:${fact.lines[0]}-${fact.lines[1]}（sha256 ${fact.sha256.slice(0, 12)}）`,
			"```",
			fact.text,
			"```",
		].join("\n"),
	);
	return ["## 5.1 事实摘录（原文，勿改写）", "以下内容由 Pi 按行号读取，**不是**它的转述；以此为唯一口径。", "", ...blocks].join("\n");
}
