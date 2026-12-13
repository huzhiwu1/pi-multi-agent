/**
 * 运行卡（会话里的诊断视图）的纯渲染契约。
 *
 * 为什么要这些用例：这张卡的唯一价值是"人能看出它一条条在干什么"，
 * 所以断言必须落在**折叠/展开**与**事件抽取**上，而不是"能渲染出字符串"。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CARD_COLLAPSED_ITEMS, describeEvent, formatRunCard, readCardEvents, type CardEvent, type CardHeader } from "./run-card.js";

const theme = { bold: (text: string) => text, fg: (_color: string, text: string) => text };
const header: CardHeader = { runId: "mxm0ugn1-state-machine", agent: "qoder", profile: "qoder-agent", status: "running" };

function events(count: number): CardEvent[] {
	return Array.from({ length: count }, (_, index) => ({ kind: "tool", text: `Read file-${index}.ts` }));
}

test("折叠视图：只留最近 N 条 + 「… N earlier items」+ Ctrl+O 提示", () => {
	const lines = formatRunCard(header, events(20), false, theme);
	const skipped = 20 - CARD_COLLAPSED_ITEMS;
	assert.ok(
		lines.some((line) => line.includes(`… ${skipped} earlier items`)),
		"要告诉人前面还有多少条",
	);
	assert.ok(
		lines.some((line) => line.includes("file-19.ts")),
		"最近的条目必须在",
	);
	assert.ok(!lines.some((line) => line.includes("file-0.ts")), "最早的条目折叠时应隐藏");
	assert.ok(
		lines.some((line) => line.includes("Ctrl+O")),
		"必须提示怎么展开",
	);
});

test("展开视图：全量显示、不再提示 Ctrl+O", () => {
	const lines = formatRunCard(header, events(20), true, theme);
	assert.ok(
		lines.some((line) => line.includes("file-0.ts")),
		"展开后最早那条也要在",
	);
	assert.ok(!lines.some((line) => line.includes("Ctrl+O")));
});

test("没有事件时说清楚，而不是画一张空白卡", () => {
	const lines = formatRunCard(header, [], false, theme);
	assert.ok(lines.some((line) => line.includes("还没有事件")));
});

test("事件抽取：命令/工具名要能读成「它做了什么」，思考片段不进卡片", () => {
	assert.deepEqual(describeEvent('{"kind":"tool.call","name":"Bash","summary":"npm test"}'), {
		kind: "tool",
		text: "Bash npm test",
	});
	assert.deepEqual(describeEvent('{"kind":"command","command":"git status"}'), { kind: "command", text: "git status" });
	assert.equal(describeEvent('{"kind":"thinking.delta","text":"嗯……"}'), undefined, "思考片段量最大、信息最少");
	assert.equal(describeEvent("not json"), undefined, "坏行跳过，不许让卡片崩");
});

test("读事件流尾部：坏行跳过，保留可读条目（真实 run 目录形态）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "events.jsonl"),
		[
			'{"kind":"session.started","id":"abc","ts":1}',
			'{"kind":"tool.call","name":"Read","summary":"a.ts","ts":2}',
			"half-a-line-from-rotation",
			'{"kind":"tool.result","summary":"ok","ts":3}',
		].join("\n"),
	);
	const events = readCardEvents(join(dir, "events.jsonl"));
	assert.deepEqual(
		events.map((event) => event.kind),
		["tool", "tool-result"],
	);
});

test("终态用回执时长，不用 attempt.startedAt（否则会显示 12 万秒这种假数）", () => {
	const finished: CardHeader = {
		...header,
		receiptStatus: "done",
		durationMs: 402_000,
		startedAt: Date.now() - 121_648_000, // 上一次 attempt 的残留
	};
	const lines = formatRunCard(finished, [], false, theme);
	assert.ok(
		lines.some((line) => line.includes("402s")),
		`要显示回执里的真实时长：${lines.join(" | ")}`,
	);
	assert.ok(!lines.some((line) => line.includes("121648s")), "不许拿残留 startedAt 算终态时长");
});

test("折叠视图只留动作，不把工具输出的整段文件内容刷进来", () => {
	const mixed: CardEvent[] = [
		{ kind: "tool", text: "Read a.ts" },
		{ kind: "tool-result", text: "1 export function foo() {…}".repeat(20) },
		{ kind: "tool", text: "Bash npm test" },
	];
	const collapsed = formatRunCard(header, mixed, false, theme).join("\n");
	assert.match(collapsed, /→ Read a.ts/);
	assert.ok(!collapsed.includes("export function foo"), "折叠时结果行必须隐藏");
	const expanded = formatRunCard(header, mixed, true, theme).join("\n");
	assert.ok(expanded.includes("export function foo"), "展开时才显示结果");
});

test("头部：任务名优先，未知账户不再显示两遍 agent", () => {
	const lines = formatRunCard({ ...header, name: "config-lazy-budget", profile: "agent", agent: "agent" }, [], false, theme);
	assert.match(lines[0], /config-lazy-budget/, "任务名比 runId 更像人话");
	assert.equal(lines[0].match(/agent/g)?.length, 1, "同名账户不许写两遍");
});
