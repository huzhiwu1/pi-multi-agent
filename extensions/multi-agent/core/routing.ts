/**
 * 派发选路中的**用户配置**部分（`agents.json` 的 `routing` 段）。
 *
 * 为什么单独成文件：提示词只能陈述事实（"本机注册了哪些账户"），不能替模型判断"该用谁"；
 * 但"我有三个 qoder 账户、想把额度用起来"是**用户的运营目标**，不是模型的判断。
 * 把它做成配置 + 确定性代码，用户一次设定长期生效，也不必每轮靠措辞碰运气。
 *
 * 边界：这里只读配置、算默认值，不探测额度、不改磁盘状态。
 * 不配置时行为与以前完全一致（agent 默认 codex、profile 用该 agent 的 defaults）。
 */
import type { AgentName } from "./types.js";

export interface RoutingConfig {
	/** 不指定 `agent` 时用哪个 CLI（用户设定；不设则 codex） */
	prefer?: AgentName;
	/** 不指定 `profile` 时在这些账户里挑「最近用得最少」的一个（用户设定；不设则不轮转） */
	rotate?: string[];
	/** 给用户自己看的备注，会原样注入选路小节（可选） */
	note?: string;
	/**
	 * true：显式指定了别的 agent 也改成 `prefer`（派发时改写，并在回执里说明）。
	 * 为什么需要它：模型有很强的"沿用前几轮"惯性——实测一个跑了 10 小时的会话里，
	 * 即便提示词已经写着「优先用 qoder」，它仍连续 4 次显式传 `agent:"codex"`。
	 * 只靠措辞改不动长期会话的惯性，所以给一个确定性的开关，由用户决定要不要强制。
	 * 逃生舱：调用方传 `force: true` 时不再改写。
	 */
	enforce?: boolean;
}

/** 显式请求优先；否则用户配置的 prefer；再否则 codex（历史默认）。 */
export function resolveAgent(requested: string | undefined, routing?: RoutingConfig): AgentName {
	const preferred = routing?.prefer === "qoder" || routing?.prefer === "codex" ? routing.prefer : undefined;
	if (requested === "qoder" || requested === "codex") {
		// enforce：连显式请求也改（用户为了用完某个订阅额度时用）；force 由调用方在边界处理。
		if (routing?.enforce && preferred && requested !== preferred) return preferred;
		return requested;
	}
	return preferred ?? "codex";
}

/**
 * 「本轮没按用户配置走」的提示文案（不阻断派发）。
 *
 * 为什么需要它：工具 schema 在会话开始时冻结、提示词在同一条长会话里也会被历史惯性压过——
 * 实测用户配了 `prefer: qoder`，模型仍连续四次显式传 `agent:"codex"`。
 * **工具结果是每轮都新鲜的**，所以把"你这次没按配置走、怎么按配置走"放在结果里，
 * 是唯一既不强制、又能真正到达模型的位置。
 */
export function preferMismatchNote(actual: AgentName, routing?: RoutingConfig): string | undefined {
	if (!routing?.prefer || routing.enforce || actual === routing.prefer) return undefined;
	return `本机配置 routing.prefer=${routing.prefer}，本轮实际用了 ${actual}；要按配置走请传 agent:"${routing.prefer}"（或让用户开启 routing.enforce）。`;
}

/** 改写是否发生（用于在回执里如实说明"配置覆盖了你的选择"）。 */
export function agentOverride(requested: string | undefined, routing?: RoutingConfig): AgentName | undefined {
	if (!routing?.enforce || !routing.prefer) return undefined;
	return requested === "qoder" || requested === "codex" ? (requested === routing.prefer ? undefined : routing.prefer) : undefined;
}

/**
 * 在 `rotate` 里挑最近用得最少的账户。
 *
 * 为什么用「用量最少」而不是自增计数器：进程会重启、任务会并行，计数器要么丢状态
 * 要么得加锁；而每个 run 的 `attempt.json` 本身就是一份现成的台账，读它即可。
 * 用量相同则按配置顺序取第一个——顺序是用户写的，可预测。
 */
export function nextProfile(rotate: string[] | undefined, usage: Record<string, number> = {}): string | undefined {
	if (!rotate?.length) return undefined;
	let best = rotate[0];
	for (const name of rotate.slice(1)) if ((usage[name] ?? 0) < (usage[best] ?? 0)) best = name;
	return best;
}

/**
 * 额度冷却期把"显式写了 codex"的派发救回 `prefer`（I-034）。
 *
 * 为什么需要：模型会把 `agent:"codex"` 写死（会话开始时冻结的 schema 文案、历史惯性），
 * 而代码的"显式请求优先"照办，于是先撞一次额度墙才回落。规则故意做窄——
 * 只在"用户配了 prefer + 目标 agent 默认账户已知在冷却 + 非 force"三条同时成立时才改写，
 * 否则一律不动（不能替模型做所有选路决定）。
 */
export function preferRescue(input: {
	agent: AgentName;
	routing?: RoutingConfig;
	force?: boolean;
	/** 目标 agent 默认账户的额度冷却到期时间（无冷却传 undefined） */
	coolingUntil?: number;
}): { agent: AgentName; note?: string } {
	const { routing } = input;
	if (input.force || !routing?.prefer || input.agent === routing.prefer) return { agent: input.agent };
	if (!input.coolingUntil) return { agent: input.agent };
	return {
		agent: routing.prefer,
		note: `${input.agent} 的默认账户额度冷却中（至 ${new Date(input.coolingUntil).toLocaleString()}），按 routing.prefer 改走 ${routing.prefer}`,
	};
}
