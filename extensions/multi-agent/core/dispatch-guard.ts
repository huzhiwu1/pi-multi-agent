/**
 * 同名任务重复派发的拒绝语；没有重复就返回 undefined。
 *
 * 实测代价：同一天对同一目标重复派发两次，第二次又花 5.6 分钟、166 万输入 token
 * 换来同样的结论。派发前查台账比事后读两份报告便宜得多。
 */
export function duplicateRunWarning(
	label: string,
	runs: { name: string; runDir: string; startedAt: number; status?: string }[],
): string | undefined {
	const wanted = String(label ?? "").trim();
	if (!wanted) return undefined;
	const hit = runs.find((run) => String(run.name ?? "").trim() === wanted);
	if (!hit) return undefined;
	const minutes = Math.max(1, Math.round((Date.now() - hit.startedAt) / 60_000));
	return `同名任务「${wanted}」${minutes} 分钟前已派发（${hit.runDir}，状态 ${hit.status ?? "未知"}）。先读它的报告；要继续同一会话用 resume:"${wanted}"，确实要重跑就换 name 或传 force:true。`;
}
