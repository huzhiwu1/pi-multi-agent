/**
 * 派发隔离决策（G13 跨进程并发协商）。
 *
 * 解决什么：`writers` 只数**本批**任务，于是两个 Pi 各派 1 个写任务时，双方都算出"1 个写者"、
 * 都不开 worktree，最后在同一个 cwd 上互相覆盖——而且谁也看不见谁（只能靠
 * `changed-files-mismatch` / `base-drift` 事后发现）。这里把"别的进程正在同仓库写"
 * （`run/presence.ts` 的在场标记）也算进竞争面。
 *
 * 为什么用在场标记而不是共享租约：租约是**准入闸门**，启用就会把 qoder 挡在门外
 * （`bridge/transport.ts` 明确要求 qoder 未绑定租约）。拿闸门当探测器，代价是关掉一条传输。
 *
 * 边界：纯函数，只做判断；真正的 worktree 创建与并发上限由编排层执行。
 * 退化：非 git 仓库无处隔离 → 本批退化为串行（limit=1），跨进程串行做不到就照旧放开，
 * 让验证器兜底（这与"不误判"的取舍一致：宁可让验证器报冲突，也不要无谓拒绝派发）。
 */
export interface IsolationInput {
	/** 本批要派的任务；只关心 `sandbox`（只读写不了盘）与显式 `worktree`。 */
	specs: { sandbox?: string; worktree?: boolean }[];
	/** 同仓库的**外来**写者数（在场标记，不含本进程）。 */
	foreignWriters: number;
	/** baseCwd 是不是 git 仓库：非 git 无处隔离，只能串行。 */
	gitRepo: boolean;
	/** 调用方显式要求串行（例如 scheduler 关闭时的兜底）。 */
	serialize: boolean;
	maxParallel: number;
}

export interface IsolationDecision {
	contended: boolean;
	/** 是否给写任务开 worktree（读任务永远不开）。 */
	useWorktree: boolean;
	/** 本批并发上限。 */
	limit: number;
}

export function decideIsolation(input: IsolationInput): IsolationDecision {
	const writes = input.specs.filter((spec) => (spec.sandbox ?? "workspace") !== "read").length;
	// 跨进程也算竞争：本批 1 个写者 + 外面还有人在写，就是两个写者。
	const contended = writes > 1 || (writes > 0 && input.foreignWriters > 0);
	const useWorktree = !input.serialize && contended && input.gitRepo;
	return {
		contended,
		useWorktree,
		limit: input.serialize ? 1 : contended ? (useWorktree ? input.maxParallel : 1) : input.maxParallel,
	};
}
