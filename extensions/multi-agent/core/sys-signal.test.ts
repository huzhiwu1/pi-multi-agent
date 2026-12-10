import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { identityAlive, processAlive, processStart, signalProcessGroupVerified } from "./sys.js";

/** 起一个独立进程组的睡觉进程，模拟"我们派发出去的 agent" */
function spawnGrouped(): { pid: number; kill: () => void } {
	const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
	return { pid: child.pid!, kill: () => child.kill("SIGKILL") };
}

test("组长身份一致时能按组发信号（正常清理路径）", async () => {
	const { pid, kill } = spawnGrouped();
	try {
		const leader = processStart(pid);
		assert.ok(leader, "应能读到组长启动标识");
		assert.equal(signalProcessGroupVerified(pid, "SIGTERM", leader!), true);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.notEqual(processAlive(pid), true, "进程应已退出");
	} finally {
		kill();
	}
});

test("组长身份不匹配时拒绝发信号（迟到的 kill(-pgid) 会误杀终端进程组）", async () => {
	const { pid, kill } = spawnGrouped();
	try {
		// 用一个不可能匹配的启动标识：模拟组长已退出、pgid 可能被复用的情况
		assert.equal(signalProcessGroupVerified(pid, "SIGKILL", "bootid:1"), false);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(processAlive(pid), true, "身份不符时绝不能打到别人身上");
	} finally {
		kill();
	}
});

/**
 * 最后一道护栏：绝不向**本进程所在的进程组**发信号。
 *
 * 现场（I-004 的同源风险）：子进程若没有 detached，pgid 计算一旦出错，`kill(-pgid)` 打中的
 * 就是终端自己那一组——用户看到"终端被关掉"，不可恢复。这条护栏比"能不能清理干净"更优先：
 * 残留子进程会随管道关闭自行退出，误杀别的组不会自己恢复。
 */
test("pgid 等于本进程组时直接拒绝（即使组长身份对得上）", { skip: process.platform !== "linux" }, () => {
	const pgrp = (() => {
		const stat = readFileSync("/proc/self/stat", "utf8");
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return Number(fields[2]);
	})();
	const start = processStart(pgrp) ?? "";
	assert.equal(signalProcessGroupVerified(pgrp, "SIGTERM", start), false, "自己的进程组绝不允许被 signal");
});

test("identityAlive：pid 活着但启动标识不匹配 → 判死（pid 复用）", () => {
	assert.equal(identityAlive({ pid: process.pid, processStart: "definitely-wrong" }), false);
	assert.equal(identityAlive({ pid: process.pid, processStart: processStart(process.pid)! }), true);
	assert.equal(identityAlive({ pid: 99_999_999, processStart: "x" }), false, "不存在的 pid 直接 false");
});
