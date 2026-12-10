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
}

/** 显式请求优先；否则用户配置的 prefer；再否则 codex（历史默认）。 */
export function resolveAgent(requested: string | undefined, routing?: RoutingConfig): AgentName {
	if (requested === "qoder" || requested === "codex") return requested;
	return routing?.prefer === "qoder" || routing?.prefer === "codex" ? routing.prefer : "codex";
}

/**
 * 在 `rotate` 里挑最近用得最少的账户。
 *
 * 为什么用「用量最少」而不是自增计数器：进程会重启、任务会并行，计数器要么丢状态
 * 要么得加锁；而每个 run 的 `meta.json` 本身就是一份现成的台账，读它即可。
 * 用量相同则按配置顺序取第一个——顺序是用户写的，可预测。
 */
export function nextProfile(rotate: string[] | undefined, usage: Record<string, number> = {}): string | undefined {
	if (!rotate?.length) return undefined;
	let best = rotate[0];
	for (const name of rotate.slice(1)) if ((usage[name] ?? 0) < (usage[best] ?? 0)) best = name;
	return best;
}
