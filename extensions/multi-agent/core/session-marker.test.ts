import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeUncleanExit, markSessionEnd, markSessionStart, readExitMarker } from "./session-marker.js";

const withDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "session-marker-"));
	return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
};

test("首次启动没有标记时不报异常，并写下进行中状态", () => {
	const f = withDir();
	try {
		assert.deepEqual(markSessionStart(1000, 111, f.dir), {});
		const marker = readExitMarker(f.dir);
		assert.equal(marker?.clean, false);
		assert.equal(marker?.pid, 111);
		assert.match(readFileSync(join(f.dir, "last-exit.json"), "utf8"), /"clean":false/);
	} finally {
		f.done();
	}
});

test("上一次没走完关闭流程 → 判为非正常退出（带时间与 pid）", () => {
	const f = withDir();
	try {
		markSessionStart(1000, 111, f.dir); // 上一次：进行中，没等到 clean
		// 判活必须显式注入：111 在本机可能是真实进程（PID 111 常是内核/系统进程），
		// 直接依赖 processAlive 会让这条用例随机器而红（实测在本机就是红的）。
		const { unclean } = markSessionStart(2000, 222, f.dir, () => false); // 新进程
		assert.equal(unclean?.pid, 111);
		assert.match(describeUncleanExit(unclean!, 9000), /上次非正常退出/);
		assert.match(describeUncleanExit(unclean!, 9000), /pid=111/);
	} finally {
		f.done();
	}
});

test("正常关闭后不报；同一进程重载也不算异常", () => {
	const f = withDir();
	try {
		markSessionStart(1000, 111, f.dir);
		markSessionEnd(1500, 111, f.dir);
		assert.equal(readExitMarker(f.dir)?.clean, true);
		assert.deepEqual(markSessionStart(2000, 222, f.dir), {}, "上次干净退出就不该提示");

		// 同一 pid 的 /reload：标记是 clean=false，但那是同进程重载，不该吓用户
		markSessionStart(3000, 333, f.dir);
		assert.deepEqual(markSessionStart(4000, 333, f.dir), {});
	} finally {
		f.done();
	}
});

test("退出时中止过任务 → 记录在标记里，下次启动能说清为什么需要续跑", async () => {
	const { describeInterrupted, markSessionEnd } = await import("./session-marker.js");
	const f = withDir();
	try {
		markSessionStart(1000, 111, f.dir);
		markSessionEnd(2000, 111, f.dir, [{ runId: "run-a", agent: "codex", resume: "thread-1" }]);
		const marker = readExitMarker(f.dir);
		assert.equal(marker?.interrupted?.length, 1);
		assert.equal(marker?.interrupted?.[0].resume, "thread-1");
		assert.match(describeInterrupted(marker!.interrupted!), /上次退出中止了 1 个任务/);
		assert.match(describeInterrupted(marker!.interrupted!), /\/codex resume/);
	} finally {
		f.done();
	}
});

test("上一个 Pi 还活着：不算非正常退出（多实例同时跑的情况）", async () => {
	const f = withDir();
	try {
		markSessionStart(1000, 111, f.dir);
		// 111 还活着 → 变成 other，而不是 unclean
		const { unclean, other } = markSessionStart(2000, 222, f.dir, (pid) => pid === 111);
		assert.equal(unclean, undefined, "另一个实例活着时不能报'非正常退出'");
		assert.equal(other?.pid, 111);
		// 111 已死 → 仍按非正常退出处理
		const dead = markSessionStart(3000, 333, f.dir, () => false);
		assert.equal(dead.unclean?.pid, 222);
	} finally {
		f.done();
	}
});
