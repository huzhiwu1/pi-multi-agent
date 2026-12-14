/**
 * 唤醒回执的契约（I-091）：三种投递模式都要留痕，且**记录失败不许阻断收尾**。
 *
 * 现场：作业 15:04 结束，报告十几分钟后才进上下文，磁盘上没有任何证据说明为什么。
 * 这条用例锁三件事：按时写、缺目录不炸、写失败不抛。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordWake, type WakeRecord } from "./wake-receipt.js";

test("给存在的 run 目录写回执；不存在的目录静默跳过", (t) => {
	const root = mkdtempSync(join(tmpdir(), "wake-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const missing = join(root, "run-a");
	const exists = join(root, "run-b");
	mkdirSync(exists);
	const record: WakeRecord = { at: 1_700_000_000_000, jobId: "job-1", mode: "followUp", idle: false, delivered: true };
	assert.doesNotThrow(() => recordWake([missing, exists], record), "缺目录不许抛");
	assert.deepEqual(JSON.parse(readFileSync(join(exists, "wake.json"), "utf8")), record);
});

test("记录失败不阻断收尾：不可写路径也不抛", () => {
	assert.doesNotThrow(() =>
		recordWake(["/proc/definitely-not-writable/run"], {
			at: Date.now(),
			jobId: "job-2",
			mode: "triggerTurn",
			idle: true,
			delivered: false,
			error: "boom",
		}),
	);
});

test("四种模式都写得进、读得出（triggerTurn / followUp / nextTurn / skipped）", (t) => {
	const root = mkdtempSync(join(tmpdir(), "wake-modes-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const mode of ["triggerTurn", "followUp", "nextTurn", "skipped"] as const) {
		const dir = join(root, mode);
		mkdirSync(dir);
		recordWake([dir], { at: 1, jobId: "j", mode, idle: true, delivered: true });
		assert.equal(JSON.parse(readFileSync(join(dir, "wake.json"), "utf8")).mode, mode);
	}
});
