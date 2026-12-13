import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createSharedLeases, processAlive, processStart, repositoryKey } from "./leases.js";
import { createScheduler } from "./scheduler.js";
import { createRunRecovery } from "../store/runs.js";
import { loadAgentsConfig, saveAgentsConfig } from "../core/agents-config.js";
import { AGENTS_FILE } from "../core/config.js";
import { createExtensionState } from "../app/state.js";
import { createOrchestrator } from "./orchestrator.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";
import { registerCommands } from "../ui/commands.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Job } from "../core/types.js";
import type { JournalRun } from "../orchestration/journal.js";

// Inject OS start tokens for lock tests: the macOS execution sandbox can deny ps.
const testStart = (pid: number) => `test-start-${pid}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 子进程是「先建文件、再写内容」，所以只轮询 existsSync 会读到半截 JSON（Unexpected end of JSON input）。
 * 这里等到「能解析」为止，并给一个明确的超时报错，而不是把偶发时序问题甩给下一次重跑。
 */
async function waitForParsableJson(path: string, timeoutMs = 5000): Promise<any> {
	let lastError: unknown;
	for (let waited = 0; waited < timeoutMs; waited += 10) {
		try {
			return JSON.parse(readFileSync(path, "utf8"));
		} catch (error) {
			lastError = error;
			await pause(10);
		}
	}
	throw new Error(`等待 ${path} 可解析超时：${lastError instanceof Error ? lastError.message : String(lastError)}`);
}
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "bridge-leases-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, leases: join(root, "leases"), runs: join(root, "runs"), jobs: join(root, "jobs") };
}
function flags(t: TestContext) {
	for (const [key, value] of Object.entries({
		PI_CODEX_SCHEDULER: "0",
		PI_CODEX_QUESTIONS: "0",
	})) {
		const old = process.env[key];
		process.env[key] = value;
		t.after(() => {
			if (old === undefined) delete process.env[key];
			else process.env[key] = old;
		});
	}
}
function worker(t: TestContext, code: string) {
	const child = spawn(process.execPath, ["--input-type=module", "-e", `await new Promise(r => setTimeout(r,10));\n${code}`], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", (data) => {
		stderr += data;
	});
	const ended = once(child, "exit").then(([code, signal]) => ({ code, signal, stderr }));
	t.after(() => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	});
	return { child, ended };
}
function records(root: string): string[] {
	return readdirSync(root).flatMap((scope) =>
		readdirSync(join(root, scope))
			.filter((slot) => !slot.startsWith("."))
			.flatMap((slot) =>
				readdirSync(join(root, scope, slot))
					.filter((file) => file.endsWith(".json"))
					.map((file) => join(root, scope, slot, file)),
			),
	);
}
function meta(root: string, id: string, data: Record<string, unknown>) {
	const dir = join(root, id);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "meta.json"), JSON.stringify({ id, name: id, startedAt: 10, ...data }));
	return dir;
}

test("independent Pi processes share two slots across repeated admission", async (t) => {
	const f = fixture(t),
		log = join(f.root, "activity.jsonl");
	const seed = createSharedLeases(f.leases, testStart);
	const stale = [seed.acquire({ cwd: f.root, quotaGroup: "default" })!, seed.acquire({ cwd: f.root, quotaGroup: "default" })!];
	for (const path of records(f.leases)) {
		const record = JSON.parse(readFileSync(path, "utf8"));
		writeFileSync(path, JSON.stringify({ ...record, processStart: "stale-generation" }));
	}
	const workers = Array.from({ length: 4 }, () =>
		worker(
			t,
			`
		import {createSharedLeases} from ${JSON.stringify(new URL("./leases.js", import.meta.url).href)};
		import {createScheduler} from ${JSON.stringify(new URL("./scheduler.js", import.meta.url).href)};
		import {appendFileSync} from 'node:fs';
		const scheduler = createScheduler({leases:createSharedLeases(${JSON.stringify(f.leases)}, pid => "test-start-"+pid)});
		await Promise.all(Array.from({length:4}, () => scheduler.run({cwd:${JSON.stringify(f.root)},quotaGroup:'default'}, async () => {
			appendFileSync(${JSON.stringify(log)}, JSON.stringify({delta:1,pid:process.pid})+'\\n');
			await new Promise(r => setTimeout(r,70));
			appendFileSync(${JSON.stringify(log)}, JSON.stringify({delta:-1,pid:process.pid})+'\\n');
		})));
		scheduler.stop();
	`,
		),
	);
	for (const result of await Promise.all(workers.map((w) => w.ended))) assert.equal(result.code, 0, result.stderr);
	let active = 0,
		peak = 0;
	for (const line of readFileSync(log, "utf8").trim().split("\n")) {
		active += JSON.parse(line).delta;
		peak = Math.max(peak, active);
		assert.ok(active <= 2 && active >= 0);
	}
	assert.equal(peak, 2);
	assert.equal(active, 0);
	assert.equal(records(f.leases).length, 0);
	stale.forEach((lease) => lease.release());
});

test("reclaims killed owners and mismatched start identities, never live expired, foreign or corrupt records", async (t) => {
	const f = fixture(t),
		ready = join(f.root, "ready");
	const w = worker(
		t,
		`
		import {createSharedLeases} from ${JSON.stringify(new URL("./leases.js", import.meta.url).href)};
		import {writeFileSync} from 'node:fs';
		const leases=createSharedLeases(${JSON.stringify(f.leases)}, pid => "test-start-"+pid);
		leases.acquire({cwd:${JSON.stringify(f.root)},quotaGroup:'default'});
		writeFileSync(${JSON.stringify(ready)},'ready'); setInterval(()=>{},1000);
	`,
	);
	for (let i = 0; !existsSync(ready) && i < 200; i++) await pause(10);
	assert.ok(existsSync(ready));
	w.child.kill("SIGKILL");
	await w.ended;
	const store = createSharedLeases(f.leases, testStart),
		request = { cwd: f.root, quotaGroup: "default" };
	const a = store.acquire(request)!,
		b = store.acquire(request)!;
	assert.ok(a && b);
	assert.equal(store.acquire(request), undefined);
	const path = records(f.leases).find((path) => path.endsWith(`${a.id}.json`))!;
	const original = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(path, JSON.stringify({ ...original, acquiredAt: 0, ttl: 1 }));
	assert.equal(store.acquire(request), undefined);
	writeFileSync(path, JSON.stringify({ ...original, hostname: "another-host", processStart: "old" }));
	assert.equal(store.acquire(request), undefined);
	writeFileSync(path, "broken");
	assert.equal(store.acquire(request), undefined);
	writeFileSync(path, JSON.stringify({ ...original, processStart: "reused-pid" }));
	const replacement = store.acquire(request)!;
	assert.ok(replacement);
	a.release(); // A delayed old owner must not remove its successor.
	assert.equal(store.acquire(request), undefined);
	b.release();
	replacement.release();
});

test("surviving child retains lease after owner SIGKILL; uncertain launch is fail closed", async (t) => {
	const f = fixture(t),
		ready = join(f.root, "ready");
	const w = worker(
		t,
		`
		import {createSharedLeases} from ${JSON.stringify(new URL("./leases.js", import.meta.url).href)};
		import {spawn} from 'node:child_process'; import {writeFileSync} from 'node:fs';
		const lease=createSharedLeases(${JSON.stringify(f.leases)}, pid => "test-start-"+pid).acquire({cwd:${JSON.stringify(f.root)},quotaGroup:'default'});
		lease.launching();
		const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
		lease.spawned(child.pid); writeFileSync(${JSON.stringify(ready)},JSON.stringify({pid:child.pid,id:lease.id}));
		setInterval(()=>{},1000);
	`,
	);
	for (let i = 0; !existsSync(ready) && i < 200; i++) await pause(10);
	assert.ok(existsSync(ready));
	const child = await waitForParsableJson(ready);
	t.after(() => {
		try {
			process.kill(child.pid, "SIGKILL");
		} catch {}
	});
	w.child.kill("SIGKILL");
	await w.ended;
	const store = createSharedLeases(f.leases, testStart),
		request = { cwd: f.root, quotaGroup: "default" };
	const free = store.acquire(request)!;
	assert.ok(free);
	assert.equal(store.acquire(request), undefined);
	assert.equal(store.alive(child.id), true);
	// 租约判据已从判活里删除（spec §5：meta.leaseId 恒空、sharedLeases 恒关，该分支空转）。
	// 子 CLI 存活改由 settled 日志的 launchedPid 证明（F2）：owner 死了不判死，
	// 判活三态里这是 alive，投影 running；且结论只投影，不许回写 meta。
	const dir = meta(f.runs, "spawn-gap", { status: "running", ownerPid: w.child.pid, hostname: hostname() });
	writeFileSync(
		join(dir, "attempt.json"),
		JSON.stringify({
			ownerPid: w.child.pid,
			attemptId: "spawn-gap@1",
			startedAt: Date.now(),
			status: "running",
			jobId: "spawn-gap-job",
		}),
	);
	const journalRuns = new Map<string, JournalRun>([
		["spawn-gap", { runId: "spawn-gap", phase: "settled", intents: 1, settlings: 1, lastAt: Date.now(), launchedPid: child.pid }],
	]);
	const jobs = new Map<string, Job>();
	createRunRecovery(f.runs, f.jobs, undefined, journalRuns).refresh(jobs);
	assert.equal(jobs.get("spawn-gap-job")?.status, "running", "子 CLI 还活着 → 不许判死");
	assert.equal(JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")).status, "running", "判活结论只投影到结果，不回写 meta");
	free.launching();
	free.release();
	assert.equal(store.acquire(request), undefined);
	free.spawnFailed();
	free.release();
});

test("canonical git scope joins subdirectories/worktrees; quota groups and threads are isolated", (t) => {
	const f = fixture(t),
		repo = join(f.root, "repo"),
		wt = join(f.root, "worktree");
	mkdirSync(repo);
	mkdirSync(join(repo, "sub"));
	assert.equal(spawnSync("git", ["init", "-q", repo]).status, 0);
	assert.equal(
		spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "initial"], {
			cwd: repo,
		}).status,
		0,
	);
	assert.equal(spawnSync("git", ["worktree", "add", "--detach", wt, "HEAD"], { cwd: repo }).status, 0);
	assert.equal(repositoryKey(wt), repositoryKey(join(repo, "sub")));
	const store = createSharedLeases(f.leases, testStart);
	const a = store.acquire({ cwd: wt, quotaGroup: "a", threadKey: "thread" })!;
	assert.equal(store.acquire({ cwd: repo, quotaGroup: "a", threadKey: "thread" }), undefined);
	const b = store.acquire({ cwd: repo, quotaGroup: "b", threadKey: "thread" })!;
	assert.ok(b);
	a.release();
	b.release();
});

test("shared admission queues, aborts, times out, releases on failure and stops on disk errors", async (t) => {
	const f = fixture(t),
		leases = createSharedLeases(f.leases, testStart),
		request = { cwd: f.root, quotaGroup: "a" };
	const a = leases.acquire(request)!,
		b = leases.acquire(request)!;
	const scheduler = createScheduler({ leases });
	t.after(() => scheduler.stop());
	await assert.rejects(
		scheduler.run({ ...request, queueTimeoutMs: 10 }, async () => assert.fail("oversold")),
		/queue-timeout/,
	);
	const controller = new AbortController();
	const queued = scheduler.run({ ...request, signal: controller.signal }, async () => assert.fail("aborted"));
	controller.abort();
	await assert.rejects(queued, /aborted/);
	a.release();
	b.release();
	await assert.rejects(
		scheduler.run(request, async () => {
			throw new Error("work failed");
		}),
		/work failed/,
	);
	assert.equal(records(f.leases).length, 0);
	const file = join(f.root, "not-directory");
	writeFileSync(file, "file");
	const broken = createScheduler({ leases: createSharedLeases(file, testStart) });
	await assert.rejects(
		broken.run(request, async () => assert.fail("bypassed failed disk")),
		/scheduler-stopped/,
	);
	assert.equal(broken.snapshot().active, 0);
});

test("startup reconciles only proven dead runs and rebuilds completed, awaiting, legacy and unfinished jobs", (t) => {
	const f = fixture(t),
		deadPid = 2147483647;
	assert.equal(processAlive(deadPid), false);
	// 判活三源（spec §2）：attempt.json 管运行期、settled 日志管终态与归属；
	// meta 只剩执行证据，状态/归属一律不读它（F9：否则"unknown 不回写"会退回僵尸 running）。
	const attempt = (id: string, jobId: string, extra: Record<string, unknown> = {}) =>
		writeFileSync(
			join(meta(f.runs, id, { status: "running", jobId }), "attempt.json"),
			JSON.stringify({ ownerPid: deadPid, attemptId: `${id}@1`, startedAt: Date.now(), status: "running", jobId, ...extra }),
		);
	attempt("dead", "old");
	attempt("live", "alive", { ownerPid: process.pid });
	attempt("remote", "remote-job", { ownerPid: process.pid });
	attempt("unknown", "unknown-job");
	attempt("done", "legacy", { status: "done" });
	// 老 run：unknown 且超过保留期 → 投影 orphaned（读时投影，不落盘）
	utimesSync(join(f.runs, "dead"), new Date(Date.now() - 31 * 86400_000), new Date(Date.now() - 31 * 86400_000));
	meta(f.runs, "question", { status: "awaiting", jobId: "question-job" });
	const journalRuns = new Map<string, JournalRun>([
		// 异机记录：hostname 闸必须挡住本机 pid 复用（B1），unknown → 投影 running
		["remote", { runId: "remote", phase: "launched", intents: 1, settlings: 0, lastAt: 1, hostname: "remote", jobId: "remote-job" }],
		[
			"question",
			{ runId: "question", phase: "settled", intents: 1, settlings: 1, lastAt: 1, status: "awaiting", jobId: "question-job" },
		],
	]);
	const recovery = createRunRecovery(f.runs, f.jobs, undefined, journalRuns);
	recovery.save({ id: "complete-job", label: "saved", status: "done", startedAt: 1, finishedAt: Date.now(), results: [] });
	recovery.save({ id: "queued-job", label: "queued", status: "running", startedAt: 1, results: [] });
	const pendingPath = join(f.jobs, "queued-job.json");
	const pending = JSON.parse(readFileSync(pendingPath, "utf8"));
	writeFileSync(pendingPath, JSON.stringify({ ...pending, ownerPid: deadPid }));
	const jobs = new Map<string, Job>();
	createRunRecovery(f.runs, f.jobs, undefined, journalRuns).refresh(jobs);
	assert.equal(jobs.get("old")?.status, "orphaned");
	assert.equal(jobs.get("alive")?.status, "running");
	assert.equal(jobs.get("remote-job")?.status, "running");
	assert.equal(jobs.get("unknown-job")?.status, "running");
	assert.equal(jobs.get("legacy")?.status, "done");
	assert.equal(jobs.get("question-job")?.status, "awaiting");
	assert.equal(jobs.get("complete-job")?.label, "saved");
	assert.equal(jobs.get("queued-job")?.status, "orphaned");
	// 旧断言（meta 被回写成 orphaned）换成反向契约：结论只投影，磁盘 meta 保持原样
	assert.equal(
		JSON.parse(readFileSync(join(f.runs, "dead", "meta.json"), "utf8")).status,
		"running",
		"判活结论不许回写 meta（orphaned 是读时投影）",
	);
	assert.equal(jobs.get("alive")?.abort, undefined);
	const local: Job = { id: "alive", label: "local", status: "running", startedAt: 1, results: [], abort() {} };
	jobs.set(local.id, local);
	recovery.refresh(jobs);
	assert.equal(jobs.get(local.id), local);
});

test("shared config records metadata and reloads /codex-jobs；无租约实例仍能列任务", async (t) => {
	const f = fixture(t);
	flags(t);
	const previousConfig = existsSync(AGENTS_FILE) ? readFileSync(AGENTS_FILE, "utf8") : undefined;
	t.after(() => {
		if (previousConfig === undefined) rmSync(AGENTS_FILE, { force: true });
		else writeFileSync(AGENTS_FILE, previousConfig);
	});
	const config = loadAgentsConfig();
	saveAgentsConfig({ ...config, sharedLeases: true });
	const state = createExtensionState(createSharedLeases(f.leases, testStart));
	t.after(() => state.appServerPool?.closeAll());
	assert.ok(state.scheduler && state.leases && state.runRecovery);
	t.after(() => state.scheduler?.stop());
	// 验收恒开：baseCwd 必须是真 git 仓库，否则 captureWorkspace 按 diff-unavailable 判失败。
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd: f.root }).status, 0);
	const bin = join(f.root, "fake-codex");
	const report = { status: "completed", summary: "done", report: "evidence", changedFiles: [], tests: "", blocker: "", nextStep: "" };
	writeFileSync(
		bin,
		`#!${process.execPath}\n${APP_SERVER_FIXTURE_PRELUDE}\nsetTimeout(()=>{const fs=require('node:fs');const args=process.argv.slice(2);fs.writeFileSync(args[args.indexOf('-o')+1],${JSON.stringify(JSON.stringify(report))});console.log(JSON.stringify({type:'turn.completed'}));},30);\n}\n`,
		{
			mode: 0o755,
		},
	);
	const [result] = await createOrchestrator(state.board, state).runBatch({
		task: { task: "read", transport: "app-server", sandbox: "read", binPath: bin, structured: false },
		baseCwd: f.root,
		jobId: "reloaded-job",
	});
	assert.equal(result.status, "completed", result.error);
	// 契约变更（C2 / meta 退役）：派发期不再写 meta.json。身份在 attempt.json（owner + jobId），
	// 跨进程互斥在共享租约记录里——这两处才是判活与接管的真源，run 目录不该再有第三份。
	const identity = JSON.parse(readFileSync(join(result.runDir, "attempt.json"), "utf8"));
	assert.equal(identity.ownerPid, process.pid);
	assert.equal(identity.jobId, "reloaded-job");
	assert.ok(identity.startedAt);
	assert.equal(existsSync(join(result.runDir, "meta.json")), false, "meta.json 已无写者");
	// Reload from the dispatch directory because recovery is scoped to the Pi working directory.
	const previousCwd = process.cwd();
	process.chdir(f.root);
	const reloaded = (() => {
		try {
			return createExtensionState(createSharedLeases(f.leases, testStart));
		} finally {
			process.chdir(previousCwd);
		}
	})();
	t.after(() => reloaded.scheduler?.stop());
	assert.equal(reloaded.jobs.get("reloaded-job")?.status, "done");
	const commands = new Map<string, any>(),
		notices: string[] = [];
	const api = {
		registerEntryRenderer() {},
		registerShortcut() {},
		registerCommand(name: string, command: unknown) {
			commands.set(name, command);
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		ui: {
			notify(text: string) {
				notices.push(text);
			},
		},
	} as unknown as ExtensionContext;
	registerCommands(api, reloaded);
	await commands.get("codex").handler("jobs", ctx);
	assert.match(notices.pop()!, /外部手动 Codex/);
	saveAgentsConfig({ ...config, sharedLeases: false });
	const legacy = createExtensionState();
	assert.equal(legacy.leases, undefined);
	assert.equal(legacy.runRecovery, undefined);
	// 调度器不再有开关（恒在）：sharing 关掉只是少了跨进程租约，不影响并行能力
	assert.notEqual(legacy.scheduler, undefined);
	registerCommands(api, legacy);
	await commands.get("codex").handler("jobs", ctx);
	assert.equal(notices.pop(), "（没有后台任务）");
	const dir = join(f.root, "legacy-run");
	mkdirSync(dir);
	// meta.json 退役（C2）：一个裸 run 目录既不是作业快照也没有日志事实，`/codex jobs` 不许凭它
	// 编出一条后台任务，更不许为了让列表好看而新建派生文件（租约字段更不该出现在任何地方）。
	await commands.get("codex").handler("jobs", ctx);
	assert.equal(notices.pop(), "（没有后台任务）");
	assert.equal(existsSync(join(dir, "meta.json")), false, "meta.json 已无写者：任何路径都不许再创建它");
});

test("native process identity probe is stable, or shared admission refuses unverifiable identity", async (t) => {
	const f = fixture(t);
	const start = processStart(process.pid);
	if (!start) {
		const scheduler = createScheduler({ leases: createSharedLeases(f.leases) });
		await assert.rejects(
			scheduler.run({ cwd: f.root, quotaGroup: "native" }, async () => assert.fail("identity bypass")),
			/scheduler-stopped/,
		);
		t.diagnostic("Native ps is unavailable in this sandbox; native two-process identity integration requires an unrestricted host.");
		return;
	}
	assert.equal(processStart(process.pid), start);
	const lease = createSharedLeases(f.leases).acquire({ cwd: f.root, quotaGroup: "native" });
	assert.equal(lease?.owner.processStart, start);
	lease?.release();
});

/**
 * 已存在的 detach job 必须能从磁盘刷新状态。
 *
 * 实测现场（a-share，job mxgfs5rb-4d2）：问题已回答、run 早已 failed，
 * `codex_job` 仍显示「awaiting 1251s」，用户以为还有活要干。
 * 根因是 refresh() 里 `if (jobs.get(id)?.abort) continue` —— 内存里已有的 job
 * 从此不再同步，而 detach job 天生带 abort。
 */
test("recovered job 保留 abort 但状态以磁盘为准", (t) => {
	const f = fixture(t);
	// 状态真源换成 settled 日志（meta.status 退场）：awaiting → failed 都从 journal 投影
	const journalRuns = new Map<string, JournalRun>([
		["run-1", { runId: "run-1", phase: "settled", intents: 1, settlings: 1, lastAt: 1, status: "awaiting", jobId: "job-1" }],
	]);
	const recovery = createRunRecovery(f.runs, f.jobs, undefined, journalRuns);
	meta(f.runs, "run-1", { status: "awaiting", jobId: "job-1" });
	const jobs = new Map<string, Job>();
	recovery.refresh(jobs);
	assert.equal(jobs.get("job-1")?.status, "awaiting");

	// 模拟：答复后 run 失败，磁盘已更新，但内存里的 job 还带着 abort。
	journalRuns.set("run-1", { runId: "run-1", phase: "settled", intents: 2, settlings: 2, lastAt: 2, status: "failed", jobId: "job-1" });
	meta(f.runs, "run-1", { status: "failed", jobId: "job-1" });
	const live = jobs.get("job-1")!;
	const abort = () => {};
	live.abort = abort;
	recovery.refresh(jobs);
	assert.equal(jobs.get("job-1")?.status, "failed", "状态必须跟随磁盘");
	assert.equal(jobs.get("job-1")?.abort, abort, "控制器要保留，否则 /codex jobs cancel 失效");
});

test("G13：能看见别的进程在同一仓库上的写租约（跨进程并发的判据）", (t) => {
	const f = fixture(t);
	const mine = createSharedLeases(f.leases, testStart);
	try {
		assert.equal(mine.countForeignWriters(f.root), 0, "还没人写");
		const lease = mine.acquire({ cwd: f.root, quotaGroup: "default" });
		assert.ok(lease);
		// 自己持有的租约不算"别人"：否则每个派发都会把自己判成冲突，全都退化成 worktree
		assert.equal(mine.countForeignWriters(f.root), 0, "自己的租约不能算冲突");
		// 伪造一条**别的活进程**（用当前进程 pid 但不同 processStart 来模拟另一实例不够真，
		// 这里直接用父进程 pid：它一定活着且不是我们自己）
		const foreignPid = process.ppid;
		const foreign = {
			schemaVersion: 1,
			leaseId: "11111111-1111-4111-8111-111111111111",
			pid: foreignPid,
			processStart: testStart(foreignPid) ?? "",
			hostname: hostname(),
			repo: (
				JSON.parse(
					readFileSync(
						join(
							f.leases,
							readdirSync(f.leases)[0],
							"slot-0",
							readdirSync(join(f.leases, readdirSync(f.leases)[0], "slot-0"))[0],
						),
						"utf8",
					),
				) as { repo: string }
			).repo,
			quotaGroup: "default",
			acquiredAt: Date.now(),
			ttl: 300_000,
			phase: "running",
		};
		if (foreign.processStart) {
			mkdirSync(join(f.leases, "other-scope", "slot-1"), { recursive: true });
			writeFileSync(join(f.leases, "other-scope", "slot-1", `${foreign.leaseId}.json`), JSON.stringify(foreign));
			assert.equal(mine.countForeignWriters(f.root), 1, "别的活进程正在同仓库写 = 1 个冲突写者");
			// 反向：别的仓库不算
			assert.equal(mine.countForeignWriters(tmpdir()), 0, "不同仓库不应互相阻塞");
		}
		lease.release();
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});
