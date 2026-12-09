/**
 * Keeps optional prompt sections within each layer’s budget while preserving the layer contract.
 * Whole-section removal gives callers a readable prompt and a diagnostic for every omission.
 */
import type { PromptLayer, PromptSection } from "./types.js";

export const PROMPT_CHARACTER_BUDGETS: Record<PromptLayer["name"], number> = {
	global: 6_000,
	profile: 2_000,
	role: 4_000,
	skills: 3_000,
	task: 12_000,
	runtime: 12_000,
};

export type BudgetResult = { text: string; trims: string[] };

function sectionLabel(section: PromptSection, index: number): string {
	return section.label ?? `section ${index + 1}`;
}

export function applyLayerBudget(layer: PromptLayer, budget = PROMPT_CHARACTER_BUDGETS[layer.name]): BudgetResult {
	if (!Number.isFinite(budget) || budget < 0) throw new Error(`Invalid character budget for ${layer.name}: ${budget}`);
	const sections = layer.sections?.length ? layer.sections.map((section) => ({ ...section })) : [];
	const assemble = () => [layer.text, ...sections.map((section) => section.text)].filter(Boolean).join("\n");
	let text = assemble();
	const trims: string[] = [];
	if (text.length <= budget) return { text, trims };
	// Drop lower priorities first and use input order for ties so trim diagnostics are reproducible.
	const candidates = sections
		.map((section, index) => ({ section, index }))
		.filter(({ section }) => !section.protected)
		.sort((left, right) => (left.section.priority ?? 0) - (right.section.priority ?? 0) || left.index - right.index);
	for (const { section, index } of candidates) {
		section.text = "";
		trims.push(`${layer.name}: trimmed ${sectionLabel(section, index)}`);
		text = assemble();
		if (text.length <= budget) break;
	}
	// Required layer text and protected sections can exceed the budget even after every optional section is gone.
	return { text, trims };
}
