import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_RUN_BYTES } from "../core/config.js";
import { writeRunEvent, type EventLogContext } from "./event-log.js";

/**
 * 事件日志是**排障的唯一证据**：旧行为到上限就停写（一次 900s 超时的 run 后半段证据全没了）。
 * 现在改成滚动分段，所以这里锁三件契约：到上限就轮转、单行超限要截断并留标记、段数超限删最老
 * 并留一条可检索的 `pi.truncated`。
 */
function fixture(t: { after: (fn: () => void) => void }): { dir: string; context: () => EventLogContext } {
	const dir = mkdtempSync(join(tmpdir(), "event-log-"));
	mkdirSync(dir, { recursive: true });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return {
		dir,
		context: () => ({ a: { runDir: dir }, result: {}, eventBytes: 0, eventSegments: 0 }) as unknown as EventLogContext,
	};
}
const segments = (dir: string) =>
	readdirSync(dir)
		.filter((name) => /^events\.\d+\.jsonl$/.test(name))
		.sort();

test("正常追加到 events.jsonl", (t) => {
	const f = fixture(t);
	const ctx = f.context();
	writeRunEvent(ctx, '{"type":"a"}');
	writeRunEvent(ctx, '{"type":"b"}');
	assert.equal(readFileSync(join(f.dir, "events.jsonl"), "utf8").trim().split("\n").length, 2);
	assert.equal(segments(f.dir).length, 0);
});

test("写到上限就轮转成 events.1.jsonl 并继续写新段（不再停写）", (t) => {
	const f = fixture(t);
	const ctx = f.context();
	// 顶到上限附近（留出下一行会超的余量 + 落盘时注入 `ts` 的余量），但不触发单行截断
	const big = `{"pad":"${"x".repeat(MAX_RUN_BYTES - 60)}"}`;
	writeRunEvent(ctx, big);
	assert.ok(ctx.eventBytes > 0);
	writeRunEvent(ctx, '{"type":"after-limit"}');
	assert.deepEqual(segments(f.dir), ["events.1.jsonl"], "第一个满了要改名成 events.1");
	assert.match(readFileSync(join(f.dir, "events.jsonl"), "utf8"), /after-limit/, "新段继续写，不是停写");
	assert.ok(ctx.eventBytes < MAX_RUN_BYTES, "轮转后计数归零重算");
});

test("复用同一个 runDir 时，段号从盘上已有的继续（不许覆盖上一次的 events.1.jsonl）", (t) => {
	const f = fixture(t);
	// 模拟"上一次 attempt 已经轮转过一次"
	writeFileSync(join(f.dir, "events.1.jsonl"), "previous-attempt\n");
	const ctx = f.context();
	const big = `{"pad":"${"x".repeat(MAX_RUN_BYTES - 60)}"}`;
	writeRunEvent(ctx, big);
	writeRunEvent(ctx, '{"type":"second"}');
	// 盘上已有 1 段 → 新段从 2 开始（不是从 1 重数）
	assert.deepEqual(segments(f.dir), ["events.1.jsonl", "events.2.jsonl"]);
	assert.equal(
		readFileSync(join(f.dir, "events.1.jsonl"), "utf8"),
		"previous-attempt\n",
		"上一次的分段必须原样保留（评审 set4 medium：段号从 0 重数会覆盖它）",
	);
});

test("单行本身超上限：按字节截断 + 写 pi.truncated 标记", (t) => {
	const f = fixture(t);
	const ctx = f.context();
	writeRunEvent(ctx, `{"huge":"${"y".repeat(MAX_RUN_BYTES + 1_000)}"}`);
	assert.equal(ctx.result.truncated, true, "必须标记截断，否则看日志的人会以为到此为止");
	const text = readFileSync(join(f.dir, "events.jsonl"), "utf8");
	assert.match(text, /pi\.truncated/);
	assert.ok(Buffer.byteLength(text) <= MAX_RUN_BYTES + 200, `落盘不该远超上限，实际 ${Buffer.byteLength(text)}`);
	// 标记后不再写
	writeRunEvent(ctx, '{"type":"never"}');
	assert.doesNotMatch(readFileSync(join(f.dir, "events.jsonl"), "utf8"), /never/);
});

test("段数超限：删最老的分段，并在当前段留一条可检索标记", (t) => {
	const f = fixture(t);
	const ctx = f.context();
	// 伪造已有 8 段（等于上限），再触发一次轮转
	for (let i = 1; i <= 8; i++) writeFileSync(join(f.dir, `events.${i}.jsonl`), "{}\n");
	writeFileSync(join(f.dir, "events.jsonl"), "{}\n");
	ctx.eventSegments = 8;
	ctx.eventBytes = MAX_RUN_BYTES - 10;
	writeRunEvent(ctx, '{"trigger":"rotate"}');
	assert.ok(!existsSync(join(f.dir, "events.1.jsonl")), "最老的段要被删掉");
	assert.deepEqual(
		segments(f.dir),
		[
			"events.2.jsonl",
			"events.3.jsonl",
			"events.4.jsonl",
			"events.5.jsonl",
			"events.6.jsonl",
			"events.7.jsonl",
			"events.8.jsonl",
			"events.9.jsonl",
		].filter((n) => existsSync(join(f.dir, n))),
	);
	assert.match(readFileSync(join(f.dir, "events.jsonl"), "utf8"), /pi\.truncated/, "丢段必须留标记");
});
