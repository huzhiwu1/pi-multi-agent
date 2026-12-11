/**
 * 原子写——从 cc-fleet 的 `internal/fileutil/atomic.go` 移植。
 *
 * 为什么需要（第三轮评审发现）：message-channel.ts 的 pushMessage 用
 * `existsSync + writeFileSync`，非原子，两个并发写者会撞 id 并静默丢消息。
 * cc-fleet 的做法是 **same-directory temp + rename**（同目录内 rename 是内核级原子），
 * 失败时 temp 被清理，旧文件完整保留——"写坏了绝不污染已有数据"。
 *
 * 与 cc-fleet 的 `AtomicWrite` 一致的三步：
 * 1. 在同目录建 temp（保证 rename 原子性）
 * 2. 写 temp → close
 * 3. rename(temp, target)（失败时 temp 被清理，target 不变）
 *
 * 边界：不处理 Windows 的"目标文件被另一个句柄打开导致 rename 失败"
 * （cc-fleet 的做法是 retry 50 次 / 10ms；我们当前优先保证 POSIX 上的正确性，
 * 因为本机场景（WSL）不触发这个竞争。Windows 场景以后补。）
 */
import { writeFileSync, linkSync, renameSync, rmSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * 原子写 data 到 path——**总是覆盖**（与 cc-fleet `AtomicWrite` 语义一致）。
 *
 * 为什么不带"已存在就不写"：那是**认领**语义，属于 `atomicClaim`（linkSync EEXIST）。
 * 混在一起会让"更新一份已存在的状态文件"变成静默 no-op——实测把 plan.json 的
 * 状态机卡死在 awaitingApproval：写 approved 时被当成重复写直接返回。
 */
export function atomicWrite(path: string, data: string): void {
	const dir = dirname(path);
	const tmp = join(dir, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	try {
		writeFileSync(tmp, data, "utf8");
		renameSync(tmp, path);
	} catch (e) {
		// temp 清理：rename 失败时 tmp 可能已写入——清掉。target 不受影响。
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* best effort */
		}
		throw e;
	}
}

/**
 * 原子写 JSON。等价于 `atomicWrite(path, JSON.stringify(obj, null, 2))`。
 */
export function atomicWriteJson(path: string, obj: unknown): void {
	atomicWrite(path, JSON.stringify(obj, null, 2));
}

/**
 * 原子认领——用 linkSync 做"首次写入"（对标 merge-queue queue-lock.ts:154-177）。
 *
 * linkSync 的语义是"目标不存在时才成功，已存在则抛 EEXIST"——这是内核级原子操作，
 * 不存在 existsSync+rename 的 TOCTOU 窗口。返回值 false = 已被别的写者抢占。
 *
 * 场景：两个并发推消息者算出同一个 id，atomicClaim 保证只有一个赢，输了的重试
 * （而不是静默丢弃——这正是第三轮评审发现的竞态）。
 */
export function atomicClaim(path: string, data: string): boolean {
	const dir = dirname(path);
	const tmp = join(dir, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	try {
		writeFileSync(tmp, data, "utf8");
		linkSync(tmp, path);
		return true;
	} catch (e: unknown) {
		if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw e;
	} finally {
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* best effort */
		}
	}
}
