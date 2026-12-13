import assert from "node:assert/strict";
import { test } from "node:test";
import {
	findOrphanDaemons,
	isReloadedChildDaemon,
	orphansFromRecords,
	reapOrphanDaemons,
	type ProcessFacts,
	type ProcRow,
} from "./reap-daemons.js";
import { REGISTRY_INSTANCE_ID, type DaemonRecord } from "./daemon-registry.js";

test("年龄门槛生效：没有跑那么久的孤儿就不返回（不会误杀刚起的 daemon）", () => {
	assert.deepEqual(findOrphanDaemons(Number.MAX_SAFE_INTEGER), []);
});

test("dry-run 只统计不 kill", () => {
	const dry = reapOrphanDaemons(true);
	assert.equal(dry.killed, 0);
	assert.ok(dry.skipped >= 0);
});

test("真实回收：只碰 ppid==1 的 qoderclicn，返回值自洽", () => {
	const before = findOrphanDaemons(3600);
	const result = reapOrphanDaemons(false);
	assert.equal(result.killed + result.skipped, before.length);
	assert.ok(result.freedMb >= 0);
});

// ---- /reload 遗留（I-078 P3）----
/** 摆一条登记 + 一份"这个 pid 还活着"的进程事实；只有 instanceId 变化，用来区分两种"owner 活着"。 */
function record(overrides: Partial<DaemonRecord> = {}): DaemonRecord {
	return {
		pid: 4321,
		processStart: "start-4321",
		profile: "qoder-agent",
		configDir: "/tmp/agent",
		ownerPid: process.pid,
		ownerProcessStart: "owner-start",
		startedAt: 1,
		...overrides,
	};
}
const aliveFacts: ProcessFacts = {
	start: (pid) => (pid === 4321 ? "start-4321" : "owner-start"),
	alive: () => true,
	row: () => ({ ppid: 1, rssMb: 100, elapsedSec: 7200, bare: true }),
};

test("本进程上一个模块实例（/reload）遗留的 daemon：owner 还活着也必须可回收", () => {
	const previous = orphansFromRecords([record({ instanceId: "previous-instance" })], 600, aliveFacts);
	assert.equal(previous.length, 1, "/reload 遗留不回收 = 同一进程无限堆 daemon（现场 19 个）");
	assert.equal(previous[0].autoReapable, true);
	assert.match(previous[0].reason, /reload/);
	// 老记录没有 instanceId：只有本进程会写 ownerPid=自己，所以缺省同样归"上一个实例"
	assert.equal(orphansFromRecords([record()], 600, aliveFacts).length, 1);
});

test("反向：当前实例自己的 daemon 不许回收", () => {
	assert.deepEqual(
		orphansFromRecords([record({ instanceId: REGISTRY_INSTANCE_ID })], 600, aliveFacts),
		[],
		"当前实例还活着并可能正在跑任务，回收它等于自断派发",
	);
});

test("反向：另一个仍活着的 Pi 的 daemon 绝不许碰（它的 owner pid 活着且不是本进程）", () => {
	const other = record({ ownerPid: process.pid + 1, instanceId: "another-pi-instance" });
	assert.deepEqual(orphansFromRecords([other], 600, aliveFacts), [], "跨 Pi 误杀是本修复最危险的回归面");
});

test("/reload 遗留的子 daemon（连登记都没有）：本进程的子进程 + 未登记当前实例 → 可回收", () => {
	const row = (over: Partial<ProcRow> = {}) => ({ ppid: process.pid, rssMb: 200, elapsedSec: 7200, bare: true, ...over });
	assert.equal(isReloadedChildDaemon(row(), 4321, new Set()), true, "两档都够不到的残留必须有一条判据");
	// 反向：刚起的（注册竞态窗口）、当前实例登记过的、别人的子进程、非裸 daemon 都不许动
	assert.equal(isReloadedChildDaemon(row({ elapsedSec: 5 }), 4321, new Set()), false);
	assert.equal(isReloadedChildDaemon(row(), 4321, new Set([4321])), false);
	assert.equal(isReloadedChildDaemon(row({ ppid: 1 }), 4321, new Set()), false);
	assert.equal(isReloadedChildDaemon(row({ bare: false }), 4321, new Set()), false);
});
