/**
 * Owns the run metadata writes used by dispatch and settlement.
 * Field order and JSON serialization are shared with recovery and existing disk readers.
 * Recovery still owns orphan detection because it has the complete job snapshot.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicJson } from "../core/sys.js";
import type { Lease, SpawnArgs } from "../core/types.js";

export function leaseMeta(lease?: Lease, startedAt?: number): Record<string, unknown> {
	return lease
		? { ownerPid: lease.owner.pid, ownerStart: lease.owner.processStart, hostname: lease.hostname, leaseId: lease.id, startedAt }
		: {};
}
export function writeRunningMeta(a: SpawnArgs, id: string, questions: boolean): void {
	const meta = {
		id,
		name: a.label,
		agent: a.agent,
		profile: a.profileName,
		jobId: a.jobId,
		planOnly: Boolean(a.planOnly),
		configDir: a.configDir,
		status: "running",
		...(questions ? { ownerPid: process.pid, threadId: a.questionTask?.resume } : {}),
		...leaseMeta(a.lease),
		startedAt: Date.now(),
		cwd: a.cwd,
		argv: a.argv.map((x: string) => (x.length > 200 ? `${x.slice(0, 200)}…` : x)),
	};
	const path = join(a.runDir, "meta.json");
	// Shared-lease readers need atomic publication while older sessions keep their existing write path.
	if (a.lease) atomicJson(path, meta);
	else writeFileSync(path, JSON.stringify(meta, null, 2));
}

/**
 * 合并写 meta.json 的指定字段。
 *
 * 两条评审修正（2026-12-11）：
 * 1. 写盘改**原子替换**（temp+rename）：原来是 read-modify-write + 直写，中途崩溃会留下损坏的
 *    meta.json——readIdentity 读不出身份 → fencing 失明（P1）。
 * 2. 失败**不再静默**：调用方要么拿到 false 自己决定（例如身份登记失败就该拒绝派发），
 *    要么由 updateMeta 打一行 warn。吞掉一切错误会让"身份没登记上"变成不可见的定时炸弹。
 */
export function updateMeta(runDir: string, extra: Record<string, unknown>): boolean {
	try {
		// run 目录可能还没建（身份登记发生在写 brief 之前）：先建，否则写身份必然失败，
		// fencing 会把"新目录"误判成"写不进去"而拒绝派发（实测三个 await 用例全红）。
		mkdirSync(runDir, { recursive: true });
		const p = join(runDir, "meta.json");
		// meta.json 可能还不存在（首次派发）：那不是失败，从空对象起。
		const cur = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
		const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
		writeFileSync(tmp, JSON.stringify({ ...cur, ...extra }, null, 2));
		renameSync(tmp, p);
		return true;
	} catch (error) {
		// 元信息写不进去不该替代 runner 的结论，但必须留一行证据。
		console.warn(`[pi-multi-agent] meta.json 更新失败（${runDir}）：${error instanceof Error ? error.message : String(error)}`);
		return false;
	}
}
