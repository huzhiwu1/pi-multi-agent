import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdmissionError, createScheduler, failureFeedback, retryAfterMs } from "./scheduler.js";
import { createExtensionState } from "../app/state.js";
import { createOrchestrator } from "./orchestrator.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
function gate() {
	let release!: () => void;
	const promise = new Promise<void>((r) => {
		release = r;
	});
	return { promise, release };
}

test("shared admission bounds active work, rejects ninth waiter, cancels and releases on throw", async () => {
	const scheduler = createScheduler();
	const hold = gate();
	const active = [scheduler.run({ quotaGroup: "a" }, () => hold.promise), scheduler.run({ quotaGroup: "b" }, () => hold.promise)];
	const controllers = Array.from({ length: 8 }, () => new AbortController());
	const queued = controllers.map((c) =>
		scheduler
			.run({ quotaGroup: "a", signal: c.signal }, async () => {
				throw new Error("must not run");
			})
			.catch((e) => e.code),
	);
	assert.deepEqual(scheduler.snapshot(), { active: 2, queued: 8, effective: 2, ceiling: 3, stopped: false });
	await assert.rejects(
		scheduler.run({ quotaGroup: "b" }, async () => {}),
		(e: unknown) => e instanceof AdmissionError && e.code === "queue-full",
	);
	controllers.forEach((c) => c.abort());
	assert.deepEqual(await Promise.all(queued), Array(8).fill("aborted"));
	hold.release();
	await Promise.all(active);
	await assert.rejects(
		scheduler.run({ quotaGroup: "a" }, async () => {
			throw new Error("work failed");
		}),
		/work failed/,
	);
	assert.equal(scheduler.snapshot().active, 0);
});

test("round robin across quota groups, FIFO within group, and thread exclusion", async () => {
	const scheduler = createScheduler({ maxParallel: 1 });
	const hold = gate(),
		order: string[] = [];
	const first = scheduler.run({ quotaGroup: "a" }, () => hold.promise);
	const waiting = [
		["a", "a1"],
		["a", "a2"],
		["b", "b1"],
		["b", "b2"],
	].map(([quotaGroup, label]) =>
		scheduler.run({ quotaGroup }, async () => {
			order.push(label);
		}),
	);
	hold.release();
	await Promise.all([first, ...waiting]);
	assert.deepEqual(order, ["b1", "a1", "b2", "a2"]);
	const shared = createScheduler(),
		lock = gate();
	const one = shared.run({ quotaGroup: "a", threadKey: "thread" }, () => lock.promise);
	let started = false;
	const two = shared.run({ quotaGroup: "b", threadKey: "thread" }, async () => {
		started = true;
	});
	await turn();
	assert.equal(started, false);
	assert.equal(shared.snapshot().queued, 1);
	lock.release();
	await Promise.all([one, two]);
	assert.equal(started, true);
});

test("429 honors Retry-After, other groups run, and ten clean completions restore one slot", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	const scheduler = createScheduler({ random: () => 0 });
	scheduler.observe("a", { status: "failed" }, { rateLimited: true, retryAfterMs: 7000 });
	assert.equal(scheduler.snapshot().effective, 1);
	let started = false;
	const delayed = scheduler.run({ quotaGroup: "a" }, async () => {
		started = true;
	});
	await scheduler.run({ quotaGroup: "b" }, async () => {});
	t.mock.timers.tick(6999);
	await turn();
	assert.equal(started, false);
	t.mock.timers.tick(1);
	await delayed;
	assert.equal(started, true);
	for (let i = 0; i < 9; i++) scheduler.observe("a", { status: "completed" });
	assert.equal(scheduler.snapshot().effective, 1);
	scheduler.observe("a", { status: "completed" });
	assert.equal(scheduler.snapshot().effective, 2);
	for (let i = 0; i < 10; i++) scheduler.observe("a", { status: "completed" });
	assert.equal(scheduler.snapshot().effective, 3);
});

test("two consecutive explicit transport failures halve concurrency; backoff escalates 5/10/20s with jitter", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	const scheduler = createScheduler({ random: () => 0.5 });
	scheduler.observe("a", { status: "failed" }, { transport: true });
	assert.equal(scheduler.snapshot().effective, 2);
	scheduler.observe("a", { status: "failed" }, { transport: true });
	assert.equal(scheduler.snapshot().effective, 1);
	for (const delay of [5500, 11000, 22000]) {
		let started = false;
		const work = scheduler.run({ quotaGroup: "a" }, async () => {
			started = true;
		});
		t.mock.timers.tick(delay - 1);
		await turn();
		assert.equal(started, false);
		t.mock.timers.tick(1);
		await work;
		scheduler.observe("a", { status: "failed" }, { rateLimited: true });
	}
	scheduler.stop();
});

test("queue timeout is separate; quota exhaustion and stop never bypass admission", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	const scheduler = createScheduler();
	scheduler.observe("a", { status: "failed" }, { quotaExhausted: true });
	const queued = scheduler.run({ quotaGroup: "a", queueTimeoutMs: 100 }, async () => assert.fail("quota exhausted"));
	const rejected = assert.rejects(queued, /queue-timeout/);
	t.mock.timers.tick(100);
	await rejected;
	const pending = scheduler.run({ quotaGroup: "a" }, async () => assert.fail("stopped"));
	const stopped = assert.rejects(pending, /scheduler-stopped/);
	scheduler.stop();
	await stopped;
	await assert.rejects(
		scheduler.run({ quotaGroup: "b" }, async () => {}),
		/scheduler-stopped/,
	);
	assert.equal(scheduler.snapshot().queued, 0);
});

test("feedback uses explicit errors and parses numeric and HTTP-date Retry-After", () => {
	assert.equal(retryAfterMs("3"), 3000);
	assert.equal(retryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:00 GMT")), 60_000);
	assert.equal(retryAfterMs("unknown"), undefined);
	assert.equal(failureFeedback([{ error: { message: "HTTP 429", headers: { "retry-after": "9" } } }]).retryAfterMs, 9000);
	assert.equal(failureFeedback("no final answer").transport, false);
	assert.equal(failureFeedback("ENOENT").transport, false);
	assert.equal(failureFeedback("fetch failed ECONNRESET").transport, true);
	assert.equal(failureFeedback("insufficient_quota").quotaExhausted, true);
});

test("two orchestrators share admission for detached batches, command-like task and chain", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bridge-admission-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// 验收恒开：任务 cwd 在仓库子目录，git 顶层必须是 baseCwd，否则 captureWorkspace 判 diff-unavailable。
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd: dir }).status, 0);
	// 活动日志必须放在**仓库外**：写在仓库里会被验收判成"未自报的改动"（changed-files-mismatch），
	// 而这条用例要测的是并发准入，不是验收。
	const log = join(mkdtempSync(join(tmpdir(), "admission-log-")), "activity.jsonl"),
		bin = join(dir, "fake-codex");
	writeFileSync(
		bin,
		`#!${process.execPath}\n${APP_SERVER_FIXTURE_PRELUDE}\nconst { appendFileSync, writeFileSync } = require('node:fs');\nconst log = ${JSON.stringify(log)};\nappendFileSync(log, JSON.stringify({pid:process.pid,delta:1})+'\\n');\nconst args=process.argv.slice(2);writeFileSync(args[args.indexOf('-o')+1],${JSON.stringify(JSON.stringify({ status: "completed", summary: "done", report: "evidence", changedFiles: [], tests: "", blocker: "", nextStep: "" }))});\nprocess.stdin.resume();\nsetTimeout(() => { appendFileSync(log, JSON.stringify({pid:process.pid,delta:-1})+'\\n'); console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,output_tokens:2}})); process.exit(0); }, 50);\n}
`,
		{ mode: 0o755 },
	);
	// .mjs shebang wrapper keeps the fake CLI independent of package boundaries.
	writeFileSync(join(dir, "package.json"), "{}");
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	state.scheduler = createScheduler();
	const a = createOrchestrator(state.board, state),
		b = createOrchestrator(state.board, state);
	const spec = (name: string) => {
		const taskCwd = join(dir, `cwd-${name}`);
		mkdirSync(taskCwd, { recursive: true });
		return {
			task: "read task",
			transport: "app-server" as const,
			name,
			cwd: taskCwd,
			sandbox: "read",
			structured: false,
			binPath: bin,
		};
	};
	const results = await Promise.all([
		a.runBatch({ tasks: [spec("detach-a1"), spec("detach-a2")], jobId: "detach-a", baseCwd: dir }),
		a.runBatch({ tasks: [spec("detach-b1"), spec("detach-b2")], jobId: "detach-b", baseCwd: dir }),
		b.runBatch({ task: spec("command"), baseCwd: dir }),
		b.runBatch({ chain: [spec("chain-1"), spec("chain-2")], baseCwd: dir }),
	]);
	assert.equal(results.flat().length, 7);
	assert.ok(
		results.flat().every((r) => r.status === "completed"),
		JSON.stringify(results),
	);
	let active = 0,
		max = 0;
	for (const line of readFileSync(log, "utf8").trim().split("\n")) {
		active += JSON.parse(line).delta;
		max = Math.max(max, active);
	}
	assert.equal(max, 2);
	assert.equal(active, 0);
	assert.equal(state.scheduler.snapshot().active, 0);
});

test("queue-full returns retryable skipped result without a started callback", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "bridge-queue-full-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const state = createExtensionState();
	state.scheduler = createScheduler();
	const hold = gate();
	const busy = Array.from({ length: 10 }, () => state.scheduler!.run({ quotaGroup: "default" }, () => hold.promise).catch(() => {}));
	let started = 0;
	const [result] = await createOrchestrator(state.board, state).runBatch({
		task: { task: "read", sandbox: "read" },
		baseCwd: dir,
		onStarted: () => started++,
	});
	assert.equal(result.admissionCode, "queue-full");
	assert.equal(result.retryable, true);
	assert.equal(started, 0);
	state.scheduler.stop();
	hold.release();
	await Promise.all(busy);
});

test("额度耗尽只封锁到冷却期结束，不会永久卡死这个进程", async () => {
	let clock = 0;
	const scheduler = createScheduler({ now: () => clock, maxParallel: 1 });
	const first = await scheduler.run({ quotaGroup: "codex", cwd: "/tmp" }, async () => {
		scheduler.observe("codex", { status: "failed" }, { quotaExhausted: true, retryAfterMs: 1000 });
		return "done";
	});
	assert.equal(first, "done");
	// 冷却中：排队直到超时
	await assert.rejects(
		scheduler.run({ quotaGroup: "codex", cwd: "/tmp", queueTimeoutMs: 20 }, async () => "never"),
		(error) => (error as AdmissionError).code === "queue-timeout",
	);
	// 过了冷却期：必须能重新派发（旧实现会永久 blocked，只能重启）
	clock = 2000;
	assert.equal(await scheduler.run({ quotaGroup: "codex", cwd: "/tmp", queueTimeoutMs: 50 }, async () => "recovered"), "recovered");
});

/**
 * 两家的额度措辞不同：OpenAI 说 `usage limit`，qoder 说 `quota exceeded: used …`。
 * 只认前者会让 qoder 的额度失败被当成普通失败——于是照旧重试三次，每次都白花一轮。
 */
test("failureFeedback 同时识别 OpenAI 与 qoder 的额度措辞", async () => {
	const { failureFeedback } = await import("./scheduler.js");
	assert.equal(failureFeedback("You've hit your usage limit. Upgrade to Pro").quotaExhausted, true);
	assert.equal(failureFeedback("quota exceeded: used 40000/40000").quotaExhausted, true);
	assert.equal(failureFeedback("Weekly quota included").quotaExhausted, true);
	// 反向：普通失败不该被当成额度问题（否则会把正常任务放进冷却）
	assert.equal(failureFeedback("tests failed: 3 assertions").quotaExhausted, false);
});

test("后台作业排队不限时：queueTimeoutMs=0 时等再久也不抛 queue-timeout", async () => {
	const scheduler = createScheduler({ maxParallel: 1 });
	let release = () => {};
	const blocker = scheduler.run({ cwd: "/tmp", quotaGroup: "default" }, () => new Promise<void>((resolve) => (release = resolve)));
	const queued = scheduler.run({ cwd: "/tmp", quotaGroup: "default", queueTimeoutMs: 0 }, async () => "ok");
	// 超过默认 300s 的墙钟不该影响判定：这里只验证"0 = 不设定时器"，用 30ms 代表任意等待
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(scheduler.snapshot().queued, 1, "排队中，且没有被超时移除");
	release();
	assert.equal(await blocker, undefined);
	assert.equal(await queued, "ok");
	scheduler.stop();
});

test("前台仍按墙钟超时（0 才是例外）", async () => {
	const scheduler = createScheduler({ maxParallel: 1 });
	let release = () => {};
	void scheduler.run({ cwd: "/tmp", quotaGroup: "default" }, () => new Promise<void>((resolve) => (release = resolve)));
	await assert.rejects(
		scheduler.run({ cwd: "/tmp", quotaGroup: "default", queueTimeoutMs: 5 }, async () => "never"),
		/queue-timeout/,
	);
	release();
	scheduler.stop();
});
