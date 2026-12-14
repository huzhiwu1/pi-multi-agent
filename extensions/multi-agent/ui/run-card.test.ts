/**
 * 运行卡（会话里的诊断视图）的纯渲染契约。
 *
 * 为什么要这些用例：这张卡的唯一价值是"人能看出它一条条在干什么"，
 * 所以断言必须落在**折叠/展开**与**事件抽取**上，而不是"能渲染出字符串"。
 *
 * 两类容易退化、必须有断言的地方：① 事件流只有 message.delta 时折叠视图不能是空的（那是骗人）；
 * ② 解析缓存不能让卡片"停止跟着跑"（追加事件后必须看到新行）。
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	AUTO_CARDS_PER_BATCH,
	appendRunCard,
	CARD_COLLAPSED_ITEMS,
	createCardInserter,
	createRunCardComponent,
	describeEvent,
	formatRunCard,
	readCardEvents,
	readCardHeader,
	type CardEvent,
	type CardHeader,
} from "./run-card.js";
import { fileVersionOf, readTailLines } from "../core/tail-read.js";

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

test("折叠兜底：事件流只有 message.delta 时，折叠视图要能看出「它正在说什么」", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-msg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "events.jsonl"),
		[
			'{"kind":"message.delta","text":"我先读一下 "}',
			'{"kind":"thinking.delta","text":"嗯……这段挺绕的"}',
			'{"kind":"message.delta","text":"run-card.ts 的实现"}',
		].join("\n"),
	);
	const events = readCardEvents(join(dir, "events.jsonl"));
	const collapsed = formatRunCard(header, events, false, theme).join("\n");
	assert.ok(collapsed.includes("run-card.ts 的实现"), `纯回答类任务也要有内容：${collapsed}`);
	assert.ok(!collapsed.includes("还没有事件"), "明明在说话时不许说没事件");
	assert.ok(!collapsed.includes("嗯……"), "思考片段仍然不进卡片");

	// 兜底只补 message：结果行是整段文件内容，混进来会把「它正在说什么」淹掉
	const mixed: CardEvent[] = [
		{ kind: "message", text: "我确认一下这个导出" },
		{ kind: "tool-result", text: "128 export function foo() { return 1 }" },
	];
	const mixedCollapsed = formatRunCard(header, mixed, false, theme).join("\n");
	assert.ok(mixedCollapsed.includes("我确认一下这个导出"));
	assert.ok(!mixedCollapsed.includes("export function foo"), "兜底不许把结果行带进折叠视图");
});

test("真空态：事件文件是空的，仍然说「还没有事件」", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-empty-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "events.jsonl"), "");
	const lines = formatRunCard(header, readCardEvents(join(dir, "events.jsonl")), false, theme);
	assert.ok(lines.some((line) => line.includes("还没有事件")));
});

test("自动插卡上限：一批只插 3 张（6 路并行全插会把对话刷满）", () => {
	assert.equal(AUTO_CARDS_PER_BATCH, 3);
});

test("上限按常量判定：填满预算后一张都不再插，后续派发靠手动补卡", () => {
	const calls: string[] = [];
	const pi = { appendEntry: (customType: string) => void calls.push(customType) };
	const budget = { count: 0 };
	const runs = Array.from({ length: AUTO_CARDS_PER_BATCH + 2 }, (_, index) => ({
		runId: `run-${index}`,
		runDir: `/tmp/pma-cards/${index}`,
	}));
	const inserted = runs.filter((run) => appendRunCard(pi, budget, run));
	assert.equal(inserted.length, AUTO_CARDS_PER_BATCH, "预算内每张 run 各插一次");
	assert.equal(calls.length, AUTO_CARDS_PER_BATCH);
	assert.equal(calls[0], "agent-run", "条目类型是渲染器注册的那个 customType");
	assert.equal(appendRunCard(pi, budget, runs[0]), false, "超限必须返回 false，调用方好判断");
	assert.equal(calls.length, AUTO_CARDS_PER_BATCH, "超限时不许静默多插一张");
});

test("开关：PI_CODEX_CARDS=0 时 appendRunCard 返 false 且不插条目", (t) => {
	const previous = process.env.PI_CODEX_CARDS;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODEX_CARDS;
		else process.env.PI_CODEX_CARDS = previous;
	});
	const calls: string[] = [];
	const pi = { appendEntry: (customType: string) => void calls.push(customType) };
	process.env.PI_CODEX_CARDS = "0";
	assert.equal(appendRunCard(pi, { count: 0 }, { runId: "run-off", runDir: "/tmp/pma-cards/off" }), false);
	assert.deepEqual(calls, [], "关掉之后一条都不许插");
	// 开关是**每次调用现读**的（不是模块加载快照）：同一进程里改回来必须立即生效，
	// 否则用户"先关再开"时会以为开关失灵。
	delete process.env.PI_CODEX_CARDS;
	assert.equal(appendRunCard(pi, { count: 0 }, { runId: "run-on", runDir: "/tmp/pma-cards/on" }), true);
	assert.deepEqual(calls, ["agent-run"]);
});

test("inserter 持有一批的预算：同一批共享计数，超出上限后安静地不插", (t) => {
	const previous = process.env.PI_CODEX_CARDS;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODEX_CARDS;
		else process.env.PI_CODEX_CARDS = previous;
	});
	delete process.env.PI_CODEX_CARDS;
	const calls: string[] = [];
	const insertCard = createCardInserter({ appendEntry: (customType: string) => void calls.push(customType) });
	for (let index = 0; index < AUTO_CARDS_PER_BATCH + 2; index++) insertCard({ runId: `run-${index}`, runDir: `/tmp/pma-cards/${index}` });
	assert.equal(calls.length, AUTO_CARDS_PER_BATCH, "一批里最多插 AUTO_CARDS_PER_BATCH 张");
});

test("组件按事件文件版本缓存：没变时两次渲染一致，追加后能看到新行", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-cache-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const eventsPath = join(dir, "events.jsonl");
	writeFileSync(eventsPath, '{"kind":"tool.call","name":"Read","summary":"a.ts"}\n');
	const card = createRunCardComponent(dir, "cache-run", false, theme);
	const first = card.render(80).join("\n");
	const second = card.render(80).join("\n");
	assert.equal(second, first, "事件流没变时两次渲染必须一致");
	assert.ok(first.includes("Read a.ts"), `首帧就要有内容：${first}`);

	// 追加后 size/mtime 都变 → 必须重读，否则缓存会把运行卡变成一张定格的截图
	appendFileSync(eventsPath, '{"kind":"tool.call","name":"Bash","summary":"npm test"}\n');
	const third = card.render(80).join("\n");
	assert.ok(third.includes("Bash npm test"), `追加事件后下一次 render 必须看到新行：${third}`);
	assert.ok(!third.includes("还没有事件"));
});

test("组件缓存不许骗人：事件文件从不存在变成有内容时也要跟上", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-late-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const card = createRunCardComponent(dir, "late-run", false, theme);
	assert.ok(card.render(80).join("\n").includes("还没有事件"), "文件还没创建时是空态");
	writeFileSync(join(dir, "events.jsonl"), '{"kind":"tool.call","name":"Bash","summary":"ls -la"}\n');
	assert.ok(card.render(80).join("\n").includes("Bash ls -la"), "事件文件出现后必须读到");
});

test("缓存真的短路：size+mtime 没变时绝不重读（删掉缓存这条会红）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-frozen-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const eventsPath = join(dir, "events.jsonl");
	// 把 mtime 钉在整秒上，才能构造"内容变了、版本键却没变"——这是同一毫秒内两次 append 的极端形态，
	// 也是唯一能观察"命中时不 read"的手段（否则只能测到"结果一样"，删掉缓存照样绿）。
	const freeze = () => utimesSync(eventsPath, 1_700_000_000, 1_700_000_000);
	writeFileSync(eventsPath, '{"kind":"tool.call","name":"Read","summary":"a.ts"}\n');
	freeze();
	const card = createRunCardComponent(dir, "frozen-run", false, theme);
	assert.ok(card.render(80).join("\n").includes("Read a.ts"), "首帧照常读");
	writeFileSync(eventsPath, '{"kind":"tool.call","name":"Read","summary":"b.ts"}\n'); // 同字节长度
	freeze();
	const frozen = card.render(80).join("\n");
	assert.ok(frozen.includes("Read a.ts"), `版本没变就必须用上次的解析结果：${frozen}`);
	assert.ok(!frozen.includes("b.ts"), "这一帧不该重读");
});

test("动作摘要压成一行：带换行的 shell 命令不能把卡片撑成 10 行", () => {
	const event = describeEvent(
		JSON.stringify({ kind: "tool.call", name: "Bash", summary: "set -o pipefail\nfind . -type d | while read d; do\n  echo $d\ndone" }),
	);
	// 契约更新（2026-12-14）：`set -o pipefail` 是执行器外壳，不算动作的一部分，现在会被剥掉
	assert.equal(event?.text, "Bash find . -type d | while read d; do echo $d done");
	assert.ok(!event?.text.includes("\n"));
});

test("省略行只数可见集合：300 条 message.delta 不算「earlier items」", () => {
	const events: CardEvent[] = [
		...Array.from({ length: 300 }, () => ({ kind: "message" as const, text: "它正在说话" })),
		{ kind: "tool" as const, text: "Bash rg" },
		{ kind: "tool" as const, text: "Read a.ts" },
	];
	const lines = formatRunCard({ runId: "r", status: "running" }, events, false, theme);
	// 折叠视图里动作只有 2 条 → 不显示省略行，也不该提示展开（没东西可展开）
	assert.ok(!lines.some((line) => line.includes("earlier items")), lines.join("\n"));
	assert.ok(!lines.some((line) => line.includes("Ctrl+O to expand")));
});

test('头行身份：attempt.json 没记 agent 时回落到回执的 agent（不能只写 "agent"）', (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-head-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "attempt.json"), JSON.stringify({ status: "running", startedAt: Date.now() }));
	writeFileSync(join(dir, "receipt.json"), JSON.stringify({ status: "done", agent: "codex", durationMs: 1000 }));
	const header = readCardHeader(dir, "run-head");
	assert.equal(header.agent, "codex");
	const lines = formatRunCard(header, [], false, theme);
	assert.ok(!lines[0].endsWith("· agent"), `头行不该是裸 agent：${lines[0]}`);
});

test("头行必须报告实际模型：attempt.json 记了 model/effort 就不许回落到 CLI 默认值", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-model-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "attempt.json"),
		JSON.stringify({ status: "running", startedAt: Date.now(), agent: "codex", profile: "codex", model: "gpt-6.2-sol", effort: "low" }),
	);
	const header = readCardHeader(dir, "run-model");
	assert.equal(header.model, "gpt-6.2-sol");
	assert.equal(header.effort, "low");
	const head = formatRunCard(header, [], false, theme)[0];
	assert.match(head, /gpt-6\.2-sol/, `头行应显示实际模型：${head}`);
	assert.match(head, /effort low/);
});

test("模型回退时不编造：头行写「未知（已回退服务端默认）」，绝不回落到 CLI 默认模型", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-fallback-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, "attempt.json"),
		JSON.stringify({ status: "running", agent: "codex", profile: "codex", modelFallback: "模型目录不可见，已回退服务端默认" }),
	);
	const header = readCardHeader(dir, "run-fb");
	assert.equal(header.model, undefined, "回退后 model 必须是未知，不能是请求值");
	assert.equal(header.modelFallback !== undefined, true);
	const head = formatRunCard(header, [], false, theme)[0];
	assert.match(head, /模型未知（已回退服务端默认）/);
});

test("占位结果不插卡：id=n/a / runDir 为空时不消耗预算", (t) => {
	const previous = process.env.PI_CODEX_CARDS;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODEX_CARDS;
		else process.env.PI_CODEX_CARDS = previous;
	});
	delete process.env.PI_CODEX_CARDS;
	const calls: string[] = [];
	const pi = { appendEntry: (customType: string) => void calls.push(customType) };
	const budget = { count: 0 };
	assert.equal(appendRunCard(pi, budget, { runId: "n/a", runDir: "" }), false);
	assert.equal(appendRunCard(pi, budget, { runId: "run-x", runDir: "" }), false);
	assert.equal(budget.count, 0, "占位结果不许吃掉预算");
	assert.deepEqual(calls, []);
});

test("card preserves view-specific event order and clips at 160 characters", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "card-mixed-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "events.jsonl");
	writeFileSync(
		path,
		[
			{ kind: "tool.call", id: "c1", name: "Bash", summary: "rg --files" },
			{ kind: "tool.result", id: "c1", ok: false, summary: "一整段文件内容" },
			{ kind: "message.delta", text: "助手正文" },
			{ kind: "thinking.delta" },
			{ kind: "tool.call", id: "c2", name: "Read", summary: "README.md " + "长".repeat(200) },
		]
			.map((event) => JSON.stringify(event))
			.join("\n"),
	);
	const events = readCardEvents(path);
	const action = "→ Read README.md " + "长".repeat(145) + "…";
	const body = (expanded: boolean) =>
		formatRunCard(header, events, expanded, theme).filter((line) => /Bash|Read|一整段文件内容|助手正文/.test(line));
	assert.deepEqual(body(false), ["→ Bash rg --files", action]);
	assert.deepEqual(body(true), ["→ Bash rg --files", "  一整段文件内容", "  助手正文", action]);
});

test("card reads each header file once across 200 renders", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "card-header-count-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "attempt.json"), '{"agent":"codex","model":"test-model"}');
	writeFileSync(join(dir, "receipt.json"), '{"status":"done"}');
	const reads: string[] = [];
	const card = createRunCardComponent(dir, "run", false, theme, (path) => {
		reads.push(path);
		return readFileSync(path, "utf8");
	});
	for (let frame = 0; frame < 200; frame++) card.render(100);
	assert.deepEqual(
		reads,
		["attempt.json", "receipt.json"].map((name) => join(dir, name)),
	);
	context.diagnostic(`headerReads=${reads.length}`);
});

test("card refreshes when the receipt arrives", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "card-receipt-late-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "attempt.json"), '{"agent":"codex","model":"test-model"}');
	const card = createRunCardComponent(dir, "run", false, theme);
	assert.match(card.render(100).join("\n"), /⏳/);
	writeFileSync(join(dir, "receipt.json"), '{"status":"done","evidence":{"name":"已结算"}}');
	assert.match(card.render(100).join("\n"), /✓.*已结算/);
});

test("card refreshes only the replaced header file when size is unchanged", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "card-receipt-replaced-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const attempt = join(dir, "attempt.json");
	const receipt = join(dir, "receipt.json");
	const replacement = join(dir, "replacement.json");
	writeFileSync(attempt, '{"agent":"codex","model":"test-model"}');
	writeFileSync(receipt, '{"status":"done","evidence":{"name":"before"}}');
	const reads: string[] = [];
	const card = createRunCardComponent(dir, "run", false, theme, (path) => {
		reads.push(path);
		return readFileSync(path, "utf8");
	});
	assert.match(card.render(100).join("\n"), /before/);
	writeFileSync(replacement, '{"status":"done","evidence":{"name":"edited"}}');
	utimesSync(replacement, 1700000000, 1700000000);
	renameSync(replacement, receipt);
	assert.match(card.render(100).join("\n"), /edited/);
	assert.deepEqual(reads, [attempt, receipt, receipt]);
});

test("不完整的读不许推进版本：一次短读之后文件恢复可读，下一帧必须重读（评审 R1）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-partial-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const eventsPath = join(dir, "events.jsonl");
	writeFileSync(eventsPath, '{"kind":"tool.call","name":"Bash","summary":"echo hi"}\n');
	let mode: "short" | "full" = "short";
	const card = createRunCardComponent(dir, "partial", false, theme, undefined, (path) =>
		mode === "short" ? { lines: [], readBytes: 0, version: "v1", complete: false } : readTailLines(path),
	);
	// 第一帧：短读 → 不显示动作，且**不缓存这个版本**
	assert.ok(!card.render(80).join("\n").includes("echo hi"));
	mode = "full";
	// 同一版本（文件根本没动）也必须重读，否则短读结果会被永久缓存
	assert.match(card.render(80).join("\n"), /echo hi/, "文件恢复可读后必须看到内容");
});

test("动作行去壳：codex 的 /bin/zsh -lc 包装与 pipefail 前缀不许出现在卡片上", () => {
	const event = describeEvent(
		JSON.stringify({
			kind: "tool.call",
			name: "Bash",
			summary: `set -o pipefail\n/bin/zsh -lc 'rg --files -g "*.ts" extensions | wc -l'`,
		}),
	);
	assert.equal(event?.text, `Bash rg --files -g "*.ts" extensions | wc -l`);
	assert.ok(!event?.text.includes("/bin/zsh"), "外壳不许漏到卡片上");
});

test("版本预检命中时一次都不读；追加后重读；预检≠快照时用快照版本写键", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "run-card-lock-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const eventsPath = join(dir, "events.jsonl");
	writeFileSync(eventsPath, '{"kind":"tool.call","name":"Bash","summary":"echo one"}\n');
	let reads = 0;
	let versions = 0;
	let forcedVersion: string | undefined;
	const card = createRunCardComponent(
		dir,
		"lock",
		false,
		theme,
		undefined,
		(path) => {
			reads += 1;
			return readTailLines(path);
		},
		(path) => {
			versions += 1;
			return forcedVersion ?? fileVersionOf(path);
		},
	);
	// 200 帧：版本预检 200 次，尾读只发生首帧 1 次
	for (let i = 0; i < 200; i += 1) card.render(80);
	assert.equal(versions, 200, "每帧一次预检 statSync");
	assert.equal(reads, 1, "命中时不许读");

	// 追加一行：下一次必然重读，且能看到新动作
	appendFileSync(eventsPath, '{"kind":"tool.call","name":"Bash","summary":"echo two"}\n');
	assert.match(card.render(80).join("\n"), /echo two/);
	assert.equal(reads, 2);

	// 预检版本与快照版本不一致（轮转竞态）：写键用快照版本；下一帧预检等于快照版本时跳过读
	const snapshotVersion = fileVersionOf(eventsPath);
	forcedVersion = "9999:0:0:0"; // 预检看到另一个版本 → 触发读
	card.render(80);
	const readsAfterRace = reads;
	forcedVersion = snapshotVersion; // 下一帧预检 = 快照版本 → 不许再读
	card.render(80);
	assert.equal(reads, readsAfterRace, "预检等于快照版本时必须跳过尾读");
});

test("折叠回落不显示 JSON 尾部碎片：`]`/`}` 换成 summary 或第一句", () => {
	const events: CardEvent[] = [
		{ kind: "message", text: "]" },
		{ kind: "message", text: "}" },
		{ kind: "message", text: JSON.stringify({ status: "completed", summary: "结论：两条债都修了" }) },
	];
	const lines = formatRunCard({ runId: "r", status: "done", agent: "codex", model: "gpt-6.2-sol" }, events, false, theme);
	const body = lines.join("\n");
	assert.ok(!/^\s*[\]}]\s*$/mu.test(body), body);
	assert.match(body, /结论：两条债都修了/);
});

test("头行缺模型时写「模型未记录」，不许回落到 CLI 默认值（那是另一个模型）", () => {
	const head = formatRunCard({ runId: "r", status: "running", agent: "codex", profile: "codex" }, [], false, theme)[0];
	assert.match(head, /模型未记录/);
	assert.ok(!head.includes("gpt-"), `不许编造模型名：${head}`);
});
