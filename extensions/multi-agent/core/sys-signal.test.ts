import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { processAlive, processStart, signalProcessGroupVerified } from "./sys.js";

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
