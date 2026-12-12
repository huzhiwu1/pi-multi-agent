/**
 * 把"这次尝试的执行参数"映射成 `buildArgv` 的入参（B3 第二刀 · 第一小刀）。
 *
 * 为什么单独一个函数：这段是**纯映射**——决定 sandbox 键、要不要 fork、repair 是否只读，
 * 全是无副作用的布尔组合。留在 spawnOne 里会跟"起进程"的副作用混在一起，
 * 改动时最容易出错的地方（sandbox 降级、repair 不允许 fork）也最难被看见。
 *
 * 边界：只做映射，不读环境、不落盘、不判断策略合法性（那是 permissions/argv-guard 的事）。
 */
import type { AgentName } from "../../core/types.js";

export interface ArgvArgsInput {
	readonly agent: AgentName;
	readonly repairing: boolean;
	readonly mcpConfigPath: string | undefined;
	readonly roots: string[] | undefined;
	readonly runCwd: string;
	readonly sandboxMode: "read-only" | "workspace" | string;
	readonly hasWorktree: boolean;
	readonly preparedSandboxKey: string;
	readonly resumeThread: string | undefined;
	readonly forkFrom: string | undefined;
	readonly planOnly: boolean | undefined;
	readonly model: string | undefined;
	readonly effort: string | undefined;
	readonly contextWindow: number | undefined;
	readonly attemptDir: string;
	readonly attemptPrompt: string;
	readonly configDir: string | undefined;
	readonly outputSchema: string | undefined;
	/** `SANDBOX.read`：repair 尝试必须只读（不能改工作区）。 */
	readonly readSandbox: string;
}

export function argvArgsFor(input: ArgvArgsInput) {
	return {
		mountedMcpConfig: input.mcpConfigPath,
		roots: input.roots,
		cwd: input.runCwd,
		// repair 一律降级只读：它只重写报告，不该碰工作区
		sandboxKey: input.repairing
			? "read"
			: input.sandboxMode === "read-only"
				? "read"
				: input.hasWorktree
					? "workspace"
					: input.preparedSandboxKey,
		sandboxMode: input.repairing ? input.readSandbox : input.sandboxMode,
		resumeThread: input.resumeThread,
		// repair 需要原会话重写报告，所以不允许 fork
		forkFrom: input.repairing ? undefined : input.forkFrom,
		// Codex forks plan-only continuations to keep planning out of the source thread's history.
		planOnly: input.repairing ? false : input.planOnly,
		model: input.model,
		effort: input.effort,
		contextWindow: input.contextWindow,
		runDir: input.attemptDir,
		prompt: input.attemptPrompt,
		worktree: input.repairing ? false : input.hasWorktree,
		configDir: input.agent === "qoder" ? input.configDir : undefined,
		outputSchema: input.outputSchema,
	};
}
