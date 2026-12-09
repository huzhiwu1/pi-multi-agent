/**
 * 提示词分层编译：把 global/profile/role/skills/task/runtime 六层合成一次派发的 prompt。
 *
 * 两条不变量（改这里之前先读）：
 * 1. **稳定层在前、可变层在后**——stablePrefix 的哈希只覆盖稳定层，缓存命中与否全看它；
 *    把 task 混进稳定层会让每次派发都冷启动，成本直接翻倍。
 * 2. **同名层的字段不许冲突**：同一层名来自不同来源时，只有字段值一致才允许合并；
 *    否则静默取后者会让"角色说只读、技能说可写"这种矛盾悄悄生效。
 */
import { createHash } from "node:crypto";
import { applyLayerBudget, PROMPT_CHARACTER_BUDGETS } from "./budget.js";
import type { CompiledPrompt, PromptLayer, PromptLayerName } from "./types.js";

// 渲染顺序即语义顺序：越靠前越稳定，越容易被上游缓存复用。
const LAYER_ORDER: PromptLayerName[] = ["global", "profile", "role", "skills", "task", "runtime"];
// 只有这几层参与 stablePrefix 哈希。runtime 层含时间/cwd，绝不能进来。
const STABLE_LAYERS = new Set<PromptLayerName>(["global", "profile", "role", "skills"]);

export type CompileDelegationPromptOptions = {
	budgets?: Partial<Record<PromptLayerName, number>>;
	preserveText?: boolean;
};

export function normalizePromptText(text: string): string {
	const normalized = text
		.replace(/\r\n?/g, "\n")
		.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/g, "<TIMESTAMP>")
		.replace(/\b(?:run|job|task|session)[-_ ]?(?:id)?[:= ]+[a-f0-9]{8}-[a-f0-9-]{20,}\b/gi, "<RANDOM_ID>")
		.replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, "<RANDOM_ID>")
		.replace(/(?:\/private)?\/(?:tmp|var\/folders)\/[^\s"'`]+/g, "<TEMP_PATH>");
	const lines = normalized.split("\n");
	const output: string[] = [];
	for (let index = 0; index < lines.length;) {
		if (/^\s*[-*+]\s+/.test(lines[index]!)) {
			let end = index + 1;
			while (end < lines.length && /^\s*[-*+]\s+/.test(lines[end]!)) end++;
			output.push(...lines.slice(index, end).sort((left, right) => left.localeCompare(right)));
			index = end;
		} else {
			output.push(lines[index]!);
			index++;
		}
	}
	return output
		.join("\n")
		.trim()
		.replace(/\n{3,}/g, "\n\n");
}

function hash(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function validateLayerFields(layers: PromptLayer[]): void {
	for (const layer of layers) {
		if (!layer.fields) continue;
		for (const other of layers) {
			if (other === layer || other.name !== layer.name || !other.fields) continue;
			for (const [field, value] of Object.entries(layer.fields)) {
				if (Object.hasOwn(other.fields, field) && JSON.stringify(value) !== JSON.stringify(other.fields[field])) {
					throw new Error(`Conflicting field ${layer.name}.${field} from ${layer.source} and ${other.source}`);
				}
			}
		}
	}
}

export function compileDelegationPrompt(layers: PromptLayer[], options: CompileDelegationPromptOptions = {}): CompiledPrompt {
	validateLayerFields(layers);
	const ordered = [...layers].sort((left, right) => LAYER_ORDER.indexOf(left.name) - LAYER_ORDER.indexOf(right.name));
	const layerHashes: Record<string, string> = {};
	const layerBytes: Record<string, number> = {};
	const stableParts: string[] = [];
	const promptParts: string[] = [];
	const trims: string[] = [];
	for (const layer of ordered) {
		const budget = options.budgets?.[layer.name] ?? PROMPT_CHARACTER_BUDGETS[layer.name];
		const budgeted = applyLayerBudget(layer, budget);
		const normalized = normalizePromptText(budgeted.text);
		trims.push(...budgeted.trims);
		layerHashes[layer.name] = hash(normalized);
		layerBytes[layer.name] = Buffer.byteLength(normalized, "utf8");
		const text = options.preserveText ? budgeted.text : normalized;
		if (!text) continue;
		const rendered = `## ${layer.name}\n${text}`;
		promptParts.push(rendered);
		if (layer.stable && STABLE_LAYERS.has(layer.name)) stableParts.push(rendered);
	}
	const stablePrefix = stableParts.join("\n\n");
	const text = promptParts.join("\n\n");
	return { text, stablePrefix, layerHashes, layerBytes, bytes: Buffer.byteLength(text, "utf8"), trims };
}
