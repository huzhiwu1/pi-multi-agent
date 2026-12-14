/**
 * 完成通知合批的契约（对标上游 completion-outbox）。
 *
 * 判据不是"合并后字符串对不对"，而是三件事：
 * 单条**原样**发（文案不变）、多条只发一次、wake.json 每条都写（审计不能因为合并而少一条）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createNotifyOutbox, type NoticeItem, type NoticeMessage } from "./notify-outbox.js";

function item(jobId: string, runDir: string, deliver: NoticeItem["deliver"] = "wake"): NoticeItem {
	const message: NoticeMessage = {
		customType: "codex-job",
		display: true,
		content: [{ type: "text", text: `${jobId} 完成` }],
		details: { jobId },
	};
	return { message, runDirs: [runDir], jobId, deliver };
}

test("单条：窗口结束原样发出，文案不被改写", (t) => {
	const runs = mkdtempSync(join(tmpdir(), "outbox-one-"));
	t.after(() => rmSync(runs, { recursive: true, force: true }));
	const sent: string[] = [];
	const box = createNotifyOutbox({
		send: (message) => sent.push(message.content[0].text),
		isIdle: () => true,
		holdMs: 100_000, // 用手动 flush 替代等待
	});
	box.enqueue(item("job-a", runs));
	assert.equal(sent.length, 0, "持窗内不许立刻发");
	box.flush();
	assert.deepEqual(sent, ["job-a 完成"]);
});

test("两条同时收工：只发一次，正文合并，wake.json 两条都在", (t) => {
	const runs = mkdtempSync(join(tmpdir(), "outbox-two-"));
	t.after(() => rmSync(runs, { recursive: true, force: true }));
	const a = join(runs, "run-a");
	const b = join(runs, "run-b");
	for (const dir of [a, b]) mkdirSync(dir);
	const sent: string[] = [];
	const box = createNotifyOutbox({ send: (message) => sent.push(message.content[0].text), isIdle: () => false, holdMs: 100_000 });
	box.enqueue(item("job-a", a));
	box.enqueue(item("job-b", b));
	box.flush();
	assert.equal(sent.length, 1, "两条必须合成一次投递");
	assert.match(sent[0], /2 个作业结束/);
	assert.match(sent[0], /job-a 完成/);
	assert.match(sent[0], /job-b 完成/);
	for (const dir of [a, b]) {
		const wake = JSON.parse(readFileSync(join(dir, "wake.json"), "utf8"));
		assert.equal(wake.delivered, true);
		assert.equal(wake.mode, "followUp", "忙时走 followUp（与 isIdle=false 一致）");
	}
});

test("wake 与 nextTurn 分组：不唤醒的那条不许跟唤醒的混在一条里", (t) => {
	const runs = mkdtempSync(join(tmpdir(), "outbox-group-"));
	t.after(() => rmSync(runs, { recursive: true, force: true }));
	const dirs = ["w1", "n1"].map((name) => join(runs, name));
	for (const dir of dirs) mkdirSync(dir);
	const calls: Array<{ text: string; opts: unknown }> = [];
	const box = createNotifyOutbox({
		send: (message, options) => calls.push({ text: message.content[0].text, opts: options }),
		isIdle: () => true,
		holdMs: 100_000,
	});
	box.enqueue(item("job-w", dirs[0], "wake"));
	box.enqueue(item("job-n", dirs[1], "nextTurn"));
	box.flush();
	assert.equal(calls.length, 2, "两种投递语义必须分开发");
	assert.equal(calls[0].opts && (calls[0].opts as { triggerTurn?: boolean }).triggerTurn, true);
	assert.equal((calls[1].opts as { deliverAs?: string }).deliverAs, "nextTurn");
});

test("投递抛错：记 delivered=false，且不把通知静默吞掉", (t) => {
	const runs = mkdtempSync(join(tmpdir(), "outbox-fail-"));
	t.after(() => rmSync(runs, { recursive: true, force: true }));
	const dir = join(runs, "run-x");
	mkdirSync(dir);
	let attempts = 0;
	const box = createNotifyOutbox({
		send: () => {
			attempts += 1;
			throw new Error("sendMessage unavailable");
		},
		isIdle: () => true,
		holdMs: 100_000,
	});
	box.enqueue(item("job-x", dir));
	assert.doesNotThrow(() => box.flush(), "投递失败不许把收尾流程打穿");
	assert.equal(attempts, 2, "先 triggerTurn 再兜底 followUp");
	const wake = JSON.parse(readFileSync(join(dir, "wake.json"), "utf8"));
	assert.equal(wake.delivered, false);
	assert.match(String(wake.error), /sendMessage unavailable/);
});

test("定时器路径：holdMs 到期自动 flush，且不会重复发", async () => {
	const runs = mkdtempSync(join(tmpdir(), "outbox-timer-"));
	try {
		const dir = join(runs, "run-t");
		mkdirSync(dir);
		const sent: string[] = [];
		const box = createNotifyOutbox({ send: (message) => sent.push(message.content[0].text), isIdle: () => true, holdMs: 10 });
		box.enqueue(item("job-t", dir));
		assert.equal(box.size(), 1);
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(sent.length, 1, "定时器必须真的触发（否则退出前的通知只能靠手动 flush）");
		assert.equal(box.size(), 0, "发完必须清空队列");
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(sent.length, 1, "定时器不许重复触发");
	} finally {
		rmSync(runs, { recursive: true, force: true });
	}
});
