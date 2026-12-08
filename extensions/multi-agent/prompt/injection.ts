/**
 * 同一套注入决策供 brief 编译和派发记录使用，避免回执与实际注入策略分叉。
 * 预设只控制 Pi 组装的内容，运行器原生策略仍由对应适配器处理。
 * skills/MCP 需要传输支持，纯文本拼接无法替代该能力。
 */
export type InjectionPreset = "auto" | "minimal" | "review" | "code";
export interface InjectionOptions {
	prompt?: "full" | "task" | "review";
	system?: boolean;
	skills?: boolean;
	mcp?: boolean;
}
export type InjectionPolicy = InjectionPreset | InjectionOptions;
export interface ResolvedInjection extends Required<InjectionOptions> {
	preset: InjectionPreset | "custom";
}

const presets: Record<InjectionPreset, Required<InjectionOptions>> = {
	auto: { prompt: "full", system: true, skills: true, mcp: true },
	code: { prompt: "full", system: true, skills: true, mcp: true },
	minimal: { prompt: "task", system: false, skills: false, mcp: false },
	review: { prompt: "review", system: true, skills: false, mcp: false },
};

export interface BriefSections {
	task: string[];
	planPolicy?: string[];
	acceptance: string[];
	policy: string[];
}

export function resolveInjection(policy?: InjectionPolicy): ResolvedInjection {
	if (typeof policy === "object") return { preset: "custom", ...presets.auto, ...policy };
	const preset = policy ?? "auto";
	return { preset, ...presets[preset] };
}

export function applyInjection(sections: BriefSections, injection = resolveInjection()): BriefSections {
	// auto/code 沿用原章节对象，避免重排或重新序列化悄悄改变无配置派发的字节和快照哈希。
	if (injection.prompt === "full") return sections;
	return {
		task: sections.task,
		acceptance: injection.prompt === "review" ? sections.acceptance : [],
		policy: [],
	};
}

/** Role-provided skill lists are prompt text. CLI skills and MCP passthrough need adapter support. */
export function unsupportedInjection(policy: InjectionPolicy | undefined, agent: string): string | undefined {
	if (typeof policy !== "object") return undefined;
	// 静默降级会让调用者以为请求的工具和技能已经可用，直到任务运行时才暴露缺失。
	const requested = [policy.skills === true && "skills", policy.mcp === true && "MCP"].filter(Boolean);
	if (requested.length) return `该 agent 不支持 skills/MCP 透传（${agent}，请求 ${requested.join("、")}）`;
	return undefined;
}
