export type PromptLayerName = "global" | "profile" | "role" | "skills" | "task" | "runtime";

export type PromptSection = {
	text: string;
	/** Protected content is retained even when its layer exceeds the character budget. */
	protected?: boolean;
	/** Lower values are removed first when a layer exceeds its budget. */
	priority?: number;
	label?: string;
};

export type PromptLayer = {
	name: PromptLayerName;
	stable: boolean;
	text: string;
	source: string;
	sections?: PromptSection[];
	fields?: Record<string, unknown>;
};

export type CompiledPrompt = {
	text: string;
	stablePrefix: string;
	layerHashes: Record<string, string>;
	layerBytes?: Record<string, number>;
	bytes: number;
	trims: string[];
};

export type RoleDefinition = {
	name: string;
	description: string;
	version: number;
	responsibilities: string[];
	stance: "worker" | "reviewer" | "adversarial" | "recon";
	defaultSandbox: "read" | "workspace" | "full";
	defaultModel?: string;
	defaultEffort?: string;
	allowedSkills: string[];
	/** 提示词层面的工具约束（**不是**强制）：外部 CLI 没有 --tools flag，只能写进 brief。 */
	allowedTools?: string[];
	forbiddenActions: string[];
	outputContract?: Record<string, unknown>;
	routing?: { tags: string[]; intent: "read" | "write"; languages?: string[] };
	allowedPaths?: string[];
};

export type PromptBudgetName = PromptLayerName;
