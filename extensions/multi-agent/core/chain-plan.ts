/** chain 的一步（只保留这里需要的字段，避免把内部字段带出去）。 */
export interface ChainStep {
	name?: string;
	task: string;
	plan?: boolean;
	planOnly?: boolean;
	sandbox?: string;
}

const PLAN_DIRECTIVE = [
	"先只出计划，不改任何文件。",
	"产出必须能直接照做：按执行顺序列出步骤，每步写 `文件:行 — 动作 — 怎么验证`。",
	"必须给出：涉及的既有函数/类型全名、需要新增的标识符全名与用途、以及 2~3 处风险（回归面、并发/时序、跨机器差异）。",
	"有需要人拍板的分叉就写进 blocker。",
].join("\n");

/**
 * 把 chain 变成「先计划、再实现」两步链。
 *
 * 为什么放在纯函数里：chain 的语义（谁跑在哪个 thread、{previous} 怎么注入）已经在
 * orchestrator 里实现，这里只生成步骤数组，能直接单测「计划步是只读的」「实现步拿得到计划」。
 *
 * 实现步自动补 `{previous}`：否则 `planFirst: true` 只多花一轮，计划却不会被用到——
 * 那是最典型的“看着聪明其实白花钱”。
 */
export function withPlanFirst(steps: ChainStep[], options: { name?: string; planFirst?: boolean } = {}): ChainStep[] {
	const list = Array.isArray(steps) ? steps.filter((step) => step && typeof step.task === "string") : [];
	if (!options.planFirst || list.length === 0) return list;
	const [first, ...rest] = list;
	const planStep: ChainStep = {
		name: `${options.name?.trim() || "chain"}-plan`,
		task: `${PLAN_DIRECTIVE}\n\n## 要计划的目标\n${first.task.trim()}`,
		planOnly: true,
	};
	const implementationStep: ChainStep = {
		...first,
		task: /\{previous\}/.test(first.task)
			? first.task
			: `${first.task.trim()}\n\n## 已确认的计划（照着实现，别重新规划）\n{previous}`,
	};
	return [planStep, implementationStep, ...rest];
}
