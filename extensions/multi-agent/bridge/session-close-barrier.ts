/**
 * 「这条会话还在关」的跨调用屏障。
 *
 * 为什么必须有：qoder SDK 只对 `state === "closing"` 的会话排队（`claimSessionId` 的 waiters），
 * 而我们自己的收尾有一段它覆盖不到的竞态——`run/orchestrator/sdk-attempt.ts` 用
 * `Promise.race([cancelSession(), 5s])` 收尾：超时后 cancel 仍在飞、会话槽还是 `open`，
 * 紧接着的续跑 resume 就会撞 `SESSION_ALREADY_OPEN`（I-078 P1，独立评审核对的正是这一处）。
 *
 * 边界：只登记"关闭中的 promise"与"resume 前等它"，不碰会话状态机；等待有上限，
 * 宁可让调用方看到一次真实的打开态冲突，也不让一轮派发挂死。
 */
const closing = new Map<string, Promise<unknown>>();
/** 等关闭的上限：关一条会话是秒级，15s 足够，又不至于让一轮派发挂死。 */
const BARRIER_MS = 15_000;

/** 登记一次正在进行的关闭；同一会话多次关闭以最后一次为准（都指向同一份槽位释放）。 */
export function trackSessionClose(sessionId: string | undefined, work: Promise<unknown>): void {
	if (!sessionId) return;
	// 必须把**派生出来的**那条 promise 存进 map 并拿它比较：上一版比较的是原始 `work`，
	// 与 map 里存的 finally 链永远不相等，于是条目永不删除（评审 set3 medium，实测可复现）。
	const tracked = work
		.catch(() => undefined)
		.finally(() => {
			// 只有仍是自己那一条时才删，避免后一次关闭被前一次删掉
			if (closing.get(sessionId) === tracked) closing.delete(sessionId);
		});
	closing.set(sessionId, tracked);
}

/** resume 之前等这条会话关完（没有人在关就是 no-op）。 */
export async function waitForSessionClose(sessionId: string | undefined): Promise<void> {
	const pending = sessionId ? closing.get(sessionId) : undefined;
	if (!pending) return;
	await Promise.race([pending.catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, BARRIER_MS).unref?.())]);
}

/** 测试用：清空登记，避免用例之间互相影响（生产不会调用）。 */
export function resetSessionCloseBarrierForTest(): void {
	closing.clear();
}
