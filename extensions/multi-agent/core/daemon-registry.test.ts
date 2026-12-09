/**
 * 登记表 + 孤儿判定的用例。判定部分用假的 ProcessFacts，是为了能构造出
 * "owner 死了 / pid 被复用 / 标识对不上"这些真机上要等几天才出现的状态。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { listDaemons, registerDaemon, registryPath, unregisterDaemons, type DaemonRecord } from "./daemon-registry.js";
import { orphansFromRecords, type ProcessFacts, type ProcRow } from "./reap-daemons.js";

const daemonPid = 400_101;
const ownerPid = 400_102;
const daemonStart = "boot-a:1000";
const ownerStart = "boot-a:900";

function record(over: Partial<DaemonRecord> = {}): DaemonRecord {
	return {
		pid: daemonPid,
		processStart: daemonStart,
		profile: "qoder-agent",
		ownerPid,
		ownerProcessStart: ownerStart,
		startedAt: Date.now(),
		...over,
	};
}

const livingRow: ProcRow = { ppid: 1, rssMb: 230, elapsedSec: 7200, bare: true };

/** 只覆盖判定读到的那几项，其余 pid 一律"查不到"——查不到必须走保守分支 */
function facts(over: Partial<ProcessFacts> = {}): ProcessFacts {
	return {
		start: (pid) => (pid === daemonPid ? daemonStart : pid === ownerPid ? ownerStart : undefined),
		alive: (pid) => pid === daemonPid || pid === ownerPid,
		row: (pid) => (pid === daemonPid ? livingRow : undefined),
		...over,
	};
}

test("登记/注销：写进去读得回来，注销后文件里不再留这条", () => {
	const dir = mkdtempSync(join(tmpdir(), "daemon-registry-"));
	const path = join(dir, "daemon-registry.json");
	// 用本进程当"活 daemon"，才有真的启动标识可核对
	assert.equal(registerDaemon({ pid: process.pid, profile: "qoder-agent", configDir: "/tmp/cfg" }, path), true);
	const listed = listDaemons(path);
	assert.equal(listed.length, 1);
	assert.equal(listed[0].pid, process.pid);
	assert.equal(listed[0].profile, "qoder-agent");
	assert.equal(listed[0].configDir, "/tmp/cfg");
	assert.equal(listed[0].ownerPid, process.pid);
	assert.match(readFileSync(path, "utf8"), /"schema": 1/);
	unregisterDaemons([process.pid], path);
	assert.deepEqual(listDaemons(path), []);
	rmSync(dir, { recursive: true, force: true });
});

test("拿不到启动标识就不登记：没有标识等于没有判据，宁可漏登记", async () => {
	const dir = mkdtempSync(join(tmpdir(), "daemon-registry-"));
	const path = join(dir, "daemon-registry.json");
	const child = spawn("sleep", ["0.05"], { stdio: "ignore" });
	const deadPid = child.pid;
	assert.ok(deadPid);
	await once(child, "exit");
	assert.equal(registerDaemon({ pid: deadPid, profile: "qoder-agent" }, path), false);
	assert.deepEqual(listDaemons(path), []);
	rmSync(dir, { recursive: true, force: true });
});

test("孤儿判定：owner 已退出 + daemon 标识对得上 + ppid=1 → 可自动回收", () => {
	const orphans = orphansFromRecords([record()], 3600, facts({ alive: () => false }));
	assert.equal(orphans.length, 1);
	assert.equal(orphans[0].basis, "registry");
	assert.equal(orphans[0].autoReapable, true);
	assert.equal(orphans[0].rssMb, 230);
});

test("pid 被复用：daemon 标识与登记不一致 → 不回收", () => {
	const reused = facts({ start: (pid) => (pid === daemonPid ? "boot-b:7777" : ownerStart) });
	assert.deepEqual(orphansFromRecords([record()], 0, reused), []);
});

test("daemon 进程已消失 → 不回收（没什么可杀）", () => {
	assert.deepEqual(orphansFromRecords([record()], 0, facts({ row: () => undefined })), []);
});

test("owner 还活着 → 是我们的 daemon，不算孤儿", () => {
	assert.deepEqual(orphansFromRecords([record()], 0, facts()), []);
});

test("父进程另有其人且还活着 → 别人在管它，不碰", () => {
	const babysitter = 400_103;
	const byOther = facts({
		// owner 死了（满足第一条），但父进程是另一个活着的进程，也不是登记里的 owner
		alive: (pid) => pid === daemonPid || pid === babysitter,
		row: (pid) => (pid === daemonPid ? { ...livingRow, ppid: babysitter } : undefined),
	});
	assert.deepEqual(orphansFromRecords([record()], 0, byOther), []);
});

test("年龄门槛对登记档同样生效", () => {
	const young = facts({ alive: () => false, row: (pid) => (pid === daemonPid ? { ...livingRow, elapsedSec: 60 } : undefined) });
	assert.deepEqual(orphansFromRecords([record()], 3600, young), []);
});

test("登记文件损坏/结构不对 → 安全返回空数组", () => {
	const dir = mkdtempSync(join(tmpdir(), "daemon-registry-"));
	const path = join(dir, "daemon-registry.json");
	writeFileSync(path, "{ this is not json");
	assert.deepEqual(listDaemons(path), []);
	writeFileSync(path, JSON.stringify({ schema: 1, entries: [{ pid: "nope" }, { pid: 1 }] }));
	assert.deepEqual(listDaemons(path), []);
	assert.equal(listDaemons(join(dir, "missing.json")).length, 0);
	rmSync(dir, { recursive: true, force: true });
});

test("默认登记路径落在 PI_AGENT_DIR 下", () => {
	assert.match(registryPath(), /daemon-registry\.json$/);
});

test("daemon 识别：SDK 起的一定带 --sdk；交互式/别的用法不算", async () => {
	const { isBareQoder } = await import("./reap-daemons.js");
	const cmd = (...words: string[]) => words.join("\0");
	// 实测真实命令行（本机）：SDK daemon 带 --sdk 与 --dangerously-skip-permissions
	assert.equal(isBareQoder(cmd("/home/x/.local/bin/qoderclicn", "--dangerously-skip-permissions", "--sdk")), true);
	assert.equal(isBareQoder(cmd("/home/x/.local/bin/qoderclicn", "--sdk")), true);
	// 交互式会话没有 --sdk：不能当 daemon 处理（否则会误登记、可能误杀别人正在用的进程）
	assert.equal(isBareQoder(cmd("/home/x/.local/bin/qoderclicn")), false);
	assert.equal(isBareQoder(cmd("/home/x/.local/bin/qoderclicn", "--something-else")), false);
	assert.equal(isBareQoder(cmd("/bin/sh", "/home/x/qoderclicn", "--sdk")), false);
	assert.equal(isBareQoder(undefined), false);
});
