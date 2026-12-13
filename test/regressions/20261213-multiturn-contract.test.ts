/**
 * B4 一 run 多轮的跨模块契约：停轮只看真实报告文件，continuation 先处理 timeout，
 * app-server 只在终态退订 writer，同 thread lease 跨进程唯一。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAppServerPool } from "../../extensions/multi-agent/bridge/app-server-pool.js";
import { releaseThread, runAppServerTurn } from "../../extensions/multi-agent/bridge/app-server.js";
import { readSubmittedReport } from "../../extensions/multi-agent/core/report-tool.js";
import type { RunResult } from "../../extensions/multi-agent/core/types.js";
import { continueAfterCeiling } from "../../extensions/multi-agent/run/orchestrator/continuation.js";
import { runSelectedAttempt } from "../../extensions/multi-agent/run/orchestrator/sdk-attempt.js";
import { localThreadHolder } from "../../extensions/multi-agent/run/thread-holder.js";
import { skipResult } from "../../extensions/multi-agent/run/report.js";
import { runTaskSession } from "../../extensions/multi-agent/run/session-loop.js";
import { acquireThreadLease, releaseThreadLease, threadLeaseHolder } from "../../extensions/multi-agent/run/thread-lease.js";

function completedResult(runId: string, runDir: string, threadId = "thread-contract"): RunResult {
	return { ...skipResult(runId, ""), id: runId, runDir, status: "completed", threadId, exitCode: 0 };
}

function writeSubmittedReport(runDir: string) {
	mkdirSync(runDir, { recursive: true });
	writeFileSync(
		join(runDir, "report.json"),
		JSON.stringify({
			status: "completed",
			summary: "done",
			report: "done",
			changedFiles: [],
			tests: "",
			blocker: "",
			nextStep: "",
			firstError: null,
			evidence: [],
			commands: [],
		}),
	);
}

function fixture(context: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "multiturn-contract-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	return { cwd, runDir: join(cwd, "run"), run: { runId: "run", runDir: join(cwd, "run"), name: "run" } };
}

test("多轮：首轮 completed 无报告会 resume 同 thread，第二轮交报告后停止且产物对账", async (context) => {
	const { runDir, run } = fixture(context);
	const attempts: { turn: number; resume?: string }[] = [];
	const result = await runTaskSession(undefined, {
		run,
		maxTurns: 3,
		submittedReport: () => readSubmittedReport(runDir) !== undefined,
		attempt: async ({ turn, resume }) => {
			attempts.push({ turn, resume });
			mkdirSync(runDir, { recursive: true });
			writeFileSync(join(runDir, `attempt-${turn}.json`), JSON.stringify({ turn, resume }));
			if (turn === 2) writeSubmittedReport(runDir);
			return completedResult(run.runId, runDir);
		},
	});
	assert.deepEqual(attempts, [
		{ turn: 1, resume: undefined },
		{ turn: 2, resume: "thread-contract" },
	]);
	assert.equal(readdirSync(runDir).filter((name) => /^attempt-\d+\.json$/.test(name)).length, attempts.length);
	assert.equal(result.turns, 2);
	assert.equal(result.endReason, undefined);
	assert.equal(threadLeaseHolder("thread-contract"), undefined, "run 终态必须释放 lease");
});

test("多轮：maxTurns 恰好限制 attempt 次数并留 turn-limit", async (context) => {
	const { runDir, run } = fixture(context);
	let attempts = 0;
	const result = await runTaskSession(undefined, {
		run,
		maxTurns: 2,
		submittedReport: () => readSubmittedReport(runDir) !== undefined,
		attempt: async () => {
			attempts += 1;
			return completedResult(run.runId, runDir);
		},
	});
	assert.equal(attempts, 2);
	assert.equal(result.turns, 2);
	assert.equal(result.endReason, "turn-limit");
});

test("多轮：同 thread 第二个并发 acquire 被拒，始终只有一个 holder", (context) => {
	const { cwd } = fixture(context);
	const first = acquireThreadLease({ threadId: "shared", attemptId: "first@1", runDir: cwd }, cwd);
	assert.ok(first);
	assert.equal(acquireThreadLease({ threadId: "shared", attemptId: "second@1", runDir: cwd }, cwd), undefined);
	assert.equal(threadLeaseHolder("shared", cwd)?.attemptId, "first@1");
	releaseThreadLease("shared", "first@1", cwd);
});

function appServerFixture(context: TestContext) {
	const { cwd } = fixture(context);
	const bin = join(cwd, "codex");
	const unsubscribeLog = join(cwd, "unsubscribe.jsonl");
	writeFileSync(join(cwd, "auth.json"), "{}");
	writeFileSync(
		bin,
		`#!${process.execPath}
if (process.argv.includes("--help")) process.exit(0);
const readline = require("node:readline");
const write = (message) => console.log(JSON.stringify(message));
readline.createInterface({input:process.stdin}).on("line", line => {
	const {id,method} = JSON.parse(line); const reply = (result) => write({id,result});
	if (method === "initialize") return reply({});
	if (method === "initialized") return;
	if (method === "thread/start") return reply({thread:{id:"thread-contract"}});
	if (method === "turn/start") { write({method:"turn/completed",params:{threadId:"thread-contract",turn:{id:"turn",status:"completed"}}}); return reply({turn:{id:"turn"}}); }
	if (method === "thread/unsubscribe") { require("node:fs").appendFileSync(${JSON.stringify(unsubscribeLog)}, JSON.stringify({method})+"\\n"); return reply({}); }
});
`,
		{ mode: 0o700 },
	);
	return { cwd, bin, unsubscribeLog };
}

async function dispatchAppServer(
	cwd: string,
	bin: string,
	runDir: string,
	pool: ReturnType<typeof createAppServerPool>,
	holdThread: boolean,
) {
	return runSelectedAttempt(
		{
			agent: "codex",
			binPath: bin,
			configDir: cwd,
			cwd,
			runDir,
			label: "multiturn",
			prompt: "Reply OK",
			timeoutMs: 5000,
			sandboxLabel: "read-only",
		},
		{ spec: { task: "Reply OK", transport: "app-server" }, appServerPool: pool, holdThread },
	);
}

test("多轮：completed 无报告不退订；同参数但报告已交必须退订", async (context) => {
	const { cwd, bin, unsubscribeLog } = appServerFixture(context);
	const pool = createAppServerPool();
	context.after(() => pool.closeAll());
	const first = await dispatchAppServer(cwd, bin, join(cwd, "run-1"), pool, true);
	assert.equal(first.status, "completed", first.error);
	assert.equal(existsSync(unsubscribeLog), false, "completed-无报告是非终态，不应 thread/unsubscribe");
	const secondRunDir = join(cwd, "run-2");
	writeSubmittedReport(secondRunDir);
	const second = await dispatchAppServer(cwd, bin, secondRunDir, pool, true);
	assert.equal(second.status, "completed", second.error);
	assert.equal(readFileSync(unsubscribeLog, "utf8").trim(), '{"method":"thread/unsubscribe"}');
	await releaseThread({ request: async () => ({}) }, "terminal-thread", false);
});

test("多轮：turn 内 timeout 先 continuation，completed 无报告才进入下一 turn", async (context) => {
	const { runDir, run } = fixture(context);
	const sequence: string[] = [];
	const continued = await continueAfterCeiling(
		{ ...completedResult(run.runId, runDir), status: "timeout" },
		{
			runDir,
			submittedReport: () => readSubmittedReport(runDir) !== undefined,
			setPrompt: () => {},
			continueAttempt: async (threadId) => {
				sequence.push(`continuation:${threadId}`);
				return completedResult(run.runId, runDir, threadId);
			},
		},
	);
	const result = await runTaskSession(undefined, {
		run,
		maxTurns: 2,
		submittedReport: () => readSubmittedReport(runDir) !== undefined,
		attempt: async ({ turn }) => {
			sequence.push(`turn:${turn}`);
			if (turn === 1) return continued.result;
			writeSubmittedReport(runDir);
			return completedResult(run.runId, runDir);
		},
	});
	assert.deepEqual(sequence, ["continuation:thread-contract", "turn:1", "turn:2"]);
	assert.equal(result.continuations, 1);
	assert.equal(result.turns, 2);
});

test("多轮：活 lease 撞 writer 锁只退避，无 lease 才走 unsubscribe 兜底", async (context) => {
	const { cwd } = fixture(context);
	const runCollision = async (threadId: string) => {
		const calls: string[] = [];
		let resumes = 0;
		const connection = {
			request: async (method: string) => {
				calls.push(method);
				if (method === "thread/resume" && resumes++ === 0) throw new Error("thread already has an active writer");
				if (method === "thread/resume") return { thread: { id: threadId } };
				if (method === "turn/start") {
					setTimeout(
						() =>
							connection.notify({
								method: "turn/completed",
								params: { threadId, turn: { id: "turn", status: "completed" } },
							}),
						0,
					);
					return { turn: { id: "turn" } };
				}
				return {};
			},
			notify: (_notification: unknown) => {},
			subscribe(notify: (notification: unknown) => void) {
				connection.notify = notify;
				return () => {};
			},
			trackTurn: () => {},
			resetTurnStderr: () => {},
		};
		for await (const event of runAppServerTurn(connection as never, {
			prompt: "continue",
			cwd,
			sandbox: "read",
			resume: threadId,
			holdThread: true,
			hasThreadHolder: (id) => localThreadHolder(id) !== undefined,
		}))
			if (event.kind === "turn.finished") assert.equal(event.status, "done");
		return calls;
	};
	const leasedThread = "leased-writer";
	const lease = acquireThreadLease({ threadId: leasedThread, attemptId: "writer@1", runDir: cwd });
	context.after(() => releaseThreadLease(leasedThread, "writer@1"));
	assert.ok(lease);
	assert.doesNotMatch((await runCollision(leasedThread)).join(","), /thread\/unsubscribe/);
	assert.match((await runCollision("unleased-writer")).join(","), /thread\/unsubscribe/);
});
