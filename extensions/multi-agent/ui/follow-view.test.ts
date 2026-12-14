import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { IDLE_STALL_SEC } from "../core/config.js";
import type { Job } from "../core/types.js";
import { registerFollowCommand } from "./follow-view.js";
import {
	ATTEMPT_CEILING,
	createFollowController,
	createFollowTracker,
	createIncrementalLineReader,
	describeJobLoad,
	FOLLOW_EVENT_ROWS,
	FOLLOW_IDLE_STOP_MS,
	FOLLOW_MAX_LINES,
	FOLLOW_REFRESH_MS,
	resolveFollowRunDir,
	summarizeProgressLines,
	type FollowClock,
} from "./follow-view.js";

function dir(t: { after: (fn: () => void) => void }): string {
	const created = mkdtempSync(join(tmpdir(), "follow-view-"));
	t.after(() => rmSync(created, { recursive: true, force: true }));
	return created;
}

/** widget 在 TTY 下带颜色；断言前把转义序列去掉，否则用例只在某一种终端下成立。 */
function plain(text: string): string {
	// eslint-disable-next-line no-control-regex -- 目的就是匹配 ANSI 转义（0x1b），不是误用控制字符
	return text.replace(/\u001B\[[0-9;]*m/g, "");
}

function beat(runDir: string, phase: string, at: number): void {
	writeFileSync(join(runDir, "heartbeat.json"), JSON.stringify({ phase, at, pid: process.pid }));
}

function eventLines(list: unknown[]): string {
	return `${list.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

/** mtime 决定「哪个 run 最新」：显式拉开，否则同一瞬间建的两个目录会退化成 readdir 顺序。 */
function touch(path: string, seconds: number): void {
	utimesSync(path, seconds, seconds);
}

/** 假时钟：把「排了几帧、每帧多久」变成可断言的事实，不用真等 250ms。 */
function fakeClock() {
	const scheduled: { callback: () => void; ms: number; handle: { unref: () => void } }[] = [];
	const clock: FollowClock = {
		setTimeout(callback, ms) {
			const handle = { unref: () => {} };
			scheduled.push({ callback, ms, handle });
			return handle;
		},
		clearTimeout(handle) {
			const index = scheduled.findIndex((item) => item.handle === handle);
			if (index >= 0) scheduled.splice(index, 1);
		},
	};
	return { clock, scheduled };
}

test("增量读：追加一行只读新增字节，没有新增时一个字节都不读", (t) => {
	const path = join(dir(t), "events.jsonl");
	const first = eventLines([{ kind: "tool.call", id: "t1", name: "Read", summary: "src/a.ts" }]);
	writeFileSync(path, first);
	const reader = createIncrementalLineReader(path);
	assert.equal(reader.takeNewLines().length, 1);
	assert.equal(reader.readBytes, Buffer.byteLength(first));

	const second = eventLines([{ kind: "tool.result", id: "t1", ok: true }]);
	appendFileSync(path, second);
	assert.equal(reader.takeNewLines().length, 1, "只该拿到新追加的那一行");
	assert.equal(reader.readBytes - Buffer.byteLength(first), Buffer.byteLength(second), "第二帧只读新增字节");

	const before = reader.readBytes;
	assert.deepEqual(reader.takeNewLines(), []);
	assert.equal(reader.readBytes, before, "没有新增就不该再读盘");
});

test("文件变小（event-log 轮转后重建）→ 重置 offset，从头读到新行", (t) => {
	const path = join(dir(t), "events.jsonl");
	writeFileSync(path, "aaaaaaaaaaaaaaaa\nbbbbbbbbbbbbbbbb\n");
	const reader = createIncrementalLineReader(path);
	assert.equal(reader.takeNewLines().length, 2);
	writeFileSync(path, "cc\n");
	assert.deepEqual(reader.takeNewLines(), ["cc"], "变小后必须重置，否则永远读不到新行");
});

test("半行留在 carry：下一帧补完才解析，不当成坏行丢掉", (t) => {
	const path = join(dir(t), "events.jsonl");
	const reader = createIncrementalLineReader(path);
	writeFileSync(path, '{"kind":"tool.call","id":"t1","name":"Re');
	assert.deepEqual(reader.takeNewLines(), []);
	appendFileSync(path, 'ad"}\n');
	assert.deepEqual(reader.takeNewLines(), ['{"kind":"tool.call","id":"t1","name":"Read"}']);
});

test("渲染 ≤12 行，告警行紧跟在固定头部下面", (t) => {
	const runDir = dir(t);
	const now = 1_700_000_000_000;
	const calls = Array.from({ length: 20 }, (_, index) => ({
		kind: "tool.call",
		id: `t${index}`,
		name: "Read",
		summary: `src/file-${index}.ts`,
	}));
	writeFileSync(join(runDir, "events.jsonl"), eventLines([...calls, { kind: "thinking.delta" }]));
	const progress = "[10:00:00] [automatic retry 1] 传输抖动\n[10:00:01] [continuation 2] 续跑同一 thread abc\n";
	writeFileSync(join(runDir, "progress.log"), progress);
	beat(runDir, "tool", now - 4000);

	const frame = createFollowTracker(runDir).snapshot(now);
	assert.ok(frame.lines.length <= FOLLOW_MAX_LINES, `实际 ${frame.lines.length} 行`);
	assert.equal(plain(frame.lines[0]), `阶段 tool · 空闲 4s · attempt 2/${ATTEMPT_CEILING} · 距空闲上限 ${IDLE_STALL_SEC - 4}s`);
	assert.match(plain(frame.lines[1]), /^⚠ 上游上限已续跑 2 次 · ⚠ 传输自动重试 1 次/, "告警必须是第二行");
	assert.equal(frame.toolRows.length, FOLLOW_EVENT_ROWS, "中间区只留最近 8 条");
	assert.match(plain(frame.lines[frame.lines.length - 1]), /^思考 /, "最后一行是思考片段");
});

test("思考片段截到 60 字：widget 一行放不下更多", (t) => {
	const runDir = dir(t);
	const now = 1_700_000_000_000;
	// exec 路径的思考正文在 reasoning item 里；SDK 的 thinking.delta 不带正文（另一条用例覆盖）
	const item = { type: "item.completed", item: { type: "reasoning", text: [{ text: "想".repeat(200) }] } };
	writeFileSync(join(runDir, "events.jsonl"), eventLines([item]));
	beat(runDir, "thinking", now);
	const frame = createFollowTracker(runDir).snapshot(now);
	const last = plain(frame.lines[frame.lines.length - 1]);
	assert.match(last, /^思考 想+$/);
	assert.ok(last.length <= 63, `实际 ${last.length} 字`);
});

test("半截 JSON 不许抛，也不许把整帧毁掉", (t) => {
	const runDir = dir(t);
	const now = 1_700_000_000_000;
	const events = '{"kind":"tool.call","id":"t1","name":"Re\n{"kind":"tool.call","id":"t2","name":"Read","summary":"src/b.ts"}\n';
	writeFileSync(join(runDir, "events.jsonl"), events);
	beat(runDir, "tool", now);
	const frame = createFollowTracker(runDir).snapshot(now);
	const text = plain(frame.lines.join("\n"));
	assert.match(text, /Read src\/b\.ts/, "坏行后面那条好行仍然要显示");
	assert.doesNotMatch(text, /undefined/, "解析失败的行不许漏出 undefined");
});

test("空闲 30s 没有新数据 → 停定时器，不再排下一帧", (t) => {
	const runDir = dir(t);
	let now = 1_700_000_000_000;
	writeFileSync(join(runDir, "events.jsonl"), eventLines([{ kind: "tool.call", id: "t1", name: "Read" }]));
	beat(runDir, "tool", now);
	const { clock, scheduled } = fakeClock();
	const notes: string[] = [];
	const controller = createFollowController({
		setWidget: () => {},
		notify: (text) => notes.push(text),
		clock,
		now: () => now,
	});

	controller.follow(runDir);
	assert.equal(controller.ticking, true, "有数据时必须继续跳帧");
	assert.equal(scheduled.length, 1);
	assert.equal(scheduled[0].ms, FOLLOW_REFRESH_MS);

	now += FOLLOW_IDLE_STOP_MS;
	controller.redraw();
	assert.equal(controller.ticking, false, "空闲到阈值就该停");
	assert.equal(scheduled.length, 1, "停下来之后不许再排下一帧");
	assert.match(notes.join("\n"), /没有新数据/, "自动停必须告知用户，否则会被当成跟随坏了");
});

test("run 已终结 → 停定时器；status=running 不许被误判成终结（反向断言）", (t) => {
	const runDir = dir(t);
	const now = 1_700_000_000_000;
	beat(runDir, "tool", now);
	// 终态判据改为 attempt.json（meta.json 正在退役）：running = 未终结
	writeFileSync(join(runDir, "attempt.json"), JSON.stringify({ status: "running" }));
	const { clock } = fakeClock();
	const controller = createFollowController({ setWidget: () => {}, clock, now: () => now });

	controller.follow(runDir);
	assert.equal(controller.ticking, true, "还在跑的 run 必须继续跟");
	assert.equal(createFollowTracker(runDir).snapshot(now).terminated, false);

	writeFileSync(join(runDir, "attempt.json"), JSON.stringify({ status: "done" }));
	controller.redraw();
	assert.equal(controller.ticking, false, "终态之后不许再空转");
});

test("stop 收起 widget；resolveFollowRunDir 无前缀时取最新一个", (t) => {
	const root = dir(t);
	const older = join(root, "20261201-000000-old");
	const newer = join(root, "20261212-000000-new");
	mkdirSync(older);
	mkdirSync(newer);
	// mtime 决定「取最新」：同一瞬间建的两个目录会退化成 readdir 顺序，所以显式拉开
	touch(older, 1_700_000_000);
	touch(newer, 1_800_000_000);
	assert.equal(resolveFollowRunDir(root, undefined), newer);
	assert.equal(resolveFollowRunDir(root, "old"), older);
	assert.equal(resolveFollowRunDir(join(root, "missing"), undefined), undefined);

	let cleared = 0;
	const { clock } = fakeClock();
	const controller = createFollowController({
		setWidget: (lines) => {
			if (lines === undefined) cleared += 1;
		},
		clock,
		now: () => 1_800_000_000_000,
	});
	controller.follow(newer);
	controller.stop();
	assert.equal(cleared, 1, "off 必须把 widget 收起来");
	assert.equal(controller.following, undefined);
});

test("progress.log 的两个计数：retry 算 attempt，continuation 单独算", () => {
	assert.deepEqual(summarizeProgressLines(["[10:00:00] [automatic retry 2] 抖动"]), { attempts: 3, continuations: 0 });
	assert.deepEqual(summarizeProgressLines(["[10:00:01] [continuation 4] 续跑同一 thread x"]), { attempts: 1, continuations: 4 });
	assert.deepEqual(summarizeProgressLines(["[10:00:00] 普通进度行"]), { attempts: 1, continuations: 0 });
});

test("/codex jobs 的三列：在跑的 run 给剩余秒数，收工的 run 给破折号", (t) => {
	const root = dir(t);
	const now = 1_700_000_000_000;
	mkdirSync(join(root, "live"));
	mkdirSync(join(root, "done"));
	const progress = "[10:00:00] [automatic retry 1] 抖动\n[10:00:02] [continuation 3] 续跑\n";
	writeFileSync(join(root, "live", "progress.log"), progress);
	beat(join(root, "live"), "tool", now - 5000);
	beat(join(root, "done"), "ended", now - 5000);

	// runDirs 在旧快照里是目录名（不是绝对路径）：这一列必须两种都读得到
	const running: Job = { id: "j1", label: "任务", status: "running", startedAt: now, results: [], runDirs: ["live"] };
	assert.equal(describeJobLoad(running, root, now), `a2/${ATTEMPT_CEILING} 续3 空闲剩${IDLE_STALL_SEC - 5}s`);

	const finished: Job = { id: "j2", label: "任务", status: "done", startedAt: now, results: [], runDirs: ["done"] };
	assert.equal(describeJobLoad(finished, root, now), `a1/${ATTEMPT_CEILING} 续0 空闲剩—`, "已收工的心跳不该参与剩余秒数");
});

test("/codex focus：alt+w 被终端吃掉时的命令侧入口，无在跑任务时也要给回话", async () => {
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> | void }>();
	const shortcuts: string[] = [];
	const pi = { registerShortcut: (key: string) => void shortcuts.push(key), registerCommand: () => {} } as never;
	const router = { addCommand: (name: string, def: never) => void commands.set(name, def as never), register: () => {} } as never;
	const state = { runsDir: mkdtempSync(join(tmpdir(), "follow-focus-")), boardRows: new Map() } as never;
	const notices: string[] = [];
	const ctx = { ui: { notify: (text: string) => void notices.push(text), setWidget: () => {} } };
	registerFollowCommand(pi, router, state);
	// 键盘与命令必须都在（终端吞键时人还有一条路）
	assert.ok(shortcuts.includes("alt+w"), shortcuts.join(","));
	assert.ok(commands.has("focus"), [...commands.keys()].join(","));
	await commands.get("focus")!.handler("", ctx);
	assert.match(notices.join("\n"), /没有在跑的 agent/);
	rmSync((state as { runsDir: string }).runsDir, { recursive: true, force: true });
});

test("follow preserves call and failed result order and clips at 96 characters", (context) => {
	const runDir = dir(context);
	writeFileSync(
		join(runDir, "events.jsonl"),
		eventLines([
			{ kind: "tool.call", id: "c1", name: "Bash", summary: "rg --files" },
			{ kind: "tool.result", id: "c1", ok: false, summary: "一整段文件内容" },
			{ kind: "message.delta", text: "助手正文" },
			{ kind: "thinking.delta" },
			{ kind: "tool.call", id: "c2", name: "Read", summary: "README.md " + "长".repeat(200) },
		]),
	);
	const frame = createFollowTracker(runDir).snapshot(Date.now());
	assert.deepEqual(frame.lines.filter((line) => /Bash|Read/.test(line)).map(plain), [
		"Bash rg --files → 失败 一整段文件内容",
		"Read README.md " + "长".repeat(81) + "…",
	]);
	assert.equal(frame.toolRows[0]?.failed, true);
	assert.match(plain(frame.lines.at(-1)!), /^思考 .*助手正文/);
});
