/**
 * Exercises the stdio boundary with a real child so pipe lifetime and ordering
 * match the app-server process. The fixture owns the wire responses to keep
 * these tests independent of a Codex install, credentials, and model quota.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAppServerPool } from "./app-server-pool.js";
import { releaseThread, runAppServerTurn, startAppServer, steerTurn, interruptTurn } from "./app-server.js";
import { consumeAgentEvents } from "./state-machine.js";
import { selectTransport } from "./transport.js";
import type { DelegationPreflightOptions } from "../core/brief-lint.js";
import type { TaskSpec } from "../core/types.js";
import { createApprovalCollector } from "../core/approval-policy.js";
import { createExtensionState } from "../app/state.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { runSelectedAttempt } from "../run/orchestrator/sdk-attempt.js";
import { finalizeSpawnPhase } from "../run/orchestrator/finalize.js";
import { readReceipt } from "../store/receipt.js";
import { skipResult } from "../run/report.js";

function fixture(context: TestContext, mode = "normal") {
	const cwd = mkdtempSync(join(tmpdir(), "pma-app-server-"));
	context.after(() => rmSync(cwd, { force: true, recursive: true }));
	const bin = join(cwd, "codex");
	writeFileSync(
		bin,
		`#!${process.execPath}
if (process.argv.includes("--help")) process.exit(${mode === "no-help" ? 1 : 0});
// 全局参数（如 -a never）现在出现在 exec 之前，不能再假设 argv[2] 是 exec
if (process.argv.includes("exec")) {
	// Exec writes the prompt to the pipe before consuming its JSONL response.
	process.stdin.resume();
	process.stdin.once("end", () => {
		const output = process.argv[process.argv.indexOf("-o") + 1];
		require("node:fs").writeFileSync(output, "OK");
		console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK" } }));
		console.log(JSON.stringify({ type: "turn.completed" }));
	});
} else {
const readline = require("node:readline");
const write = (message) => console.log(JSON.stringify(message));
let initialized = false;
const target = { threadId: "thread", turnId: "turn" };
readline.createInterface({ input: process.stdin }).on("line", line => {
	const { id, method, params } = JSON.parse(line);
	const reply = (result) => write({ id, result });
	switch (method) {
		case "initialize":
			if (${JSON.stringify(mode)} === "bad-initialize") write({ id, error: { message: "fixture handshake rejected" } });
			else reply({});
			break;
		case "initialized":
			initialized = true;
			break;
		case "thread/start":
			if (!initialized || params.sandbox !== "read-only" || !["never", "on-request"].includes(params.approvalPolicy)) process.exit(2);
			require("node:fs").writeFileSync(${JSON.stringify(join(cwd, "thread-start.json"))}, JSON.stringify(params));
			reply({ thread: { id: "thread" } });
			break;
		case "turn/start":
			if (${JSON.stringify(mode)} === "abort") return;
			// 审批请求先于完成通知，客户端必须在同一连接上应答并留下判定。
			if (${JSON.stringify(mode)} === "approval") write({ id: 9001, method: "command/approval", params: { command: "rm -rf /" } });
			if (${JSON.stringify(mode)} === "model-rejected-via-notification") {
				// 复刻公司机：turn/start 回 200，400 由 turn/completed 通知带回
				if (!global.__rejected) {
					global.__rejected = true;
					reply({ turn: { id: "turn" } });
					write({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "failed", error: { message: "model_not_in_accessible_catalog" } } } });
					return;
				}
			}
			if (${JSON.stringify(mode)} === "model-rejected-in-turn") {
				// 第一次（带 model 的会话）在 turn 阶段被拒，模拟公司机：模型目录里没有该模型
				if (!global.__rejected) {
					global.__rejected = true;
					write({ id, error: { message: "model_not_in_accessible_catalog" } });
					return;
				}
			}
			if (${JSON.stringify(mode)} === "model-rejected-in-turn" && params.threadId !== "thread") process.exit(4);
			// A completion from another turn and a completion before the reply
			// expose adapters that subscribe too late or fail to match both IDs.
			write({ method: "turn/completed", params: { threadId: "thread", turn: { id: "old", status: "failed" } } });
			write({ method: "item/completed", params: { ...target, item: { type: "agentMessage", text: "OK" } } });
			write({ method: "thread/tokenUsage/updated", params: { ...target, tokenUsage: { last: { inputTokens: 3 } } } });
			write({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } });
			reply({ turn: { id: "turn" } });
			break;
		case "turn/steer":
			if (params.expectedTurnId !== "turn" || params.input[0].text !== "more") process.exit(3);
			reply({ turnId: "turn" });
			break;
		case "turn/interrupt":
			if (params.turnId !== "turn") process.exit(4);
			reply({});
			break;
	}
});
}
`,
		{ mode: 0o700 },
	);
	return { bin, cwd };
}

test("app-server settles the matching turn even when notifications precede the response", async (context) => {
	const launch = fixture(context);
	const connection = await startAppServer(launch);
	context.after(() => connection.close());
	const target = { threadId: "thread", turnId: "turn" };
	await assert.rejects(steerTurn(connection, target, "old", "more"), /expected turn old/);
	await Promise.all([steerTurn(connection, target, "turn", "more"), interruptTurn(connection, target)]);
	const events = runAppServerTurn(connection, { prompt: "Reply OK", cwd: launch.cwd, sandbox: "read" });
	const messages: string[] = [];
	const observed = async function* () {
		for await (const event of events) {
			if (event.kind === "message.completed") messages.push(event.text);
			yield event;
		}
	};
	const outcome = await consumeAgentEvents(observed(), "app-server");
	assert.equal(outcome.status, "done");
	assert.equal(outcome.threadId, "thread");
	assert.equal(outcome.usage.input, 3);
	assert.deepEqual(messages, ["OK"]);
	assert.equal(connection.isClosed, false);
	connection.close();
	await assert.rejects(connection.request("thread/start", {}), /closed/);
});

test("app-server thread/start 固定 on-request，由本适配器放行并留痕", async (context) => {
	const launch = fixture(context);
	const connection = await startAppServer(launch);
	const events = runAppServerTurn(connection, { prompt: "Reply OK", cwd: launch.cwd, sandbox: "read" });
	const outcome = await consumeAgentEvents(events, "app-server");
	connection.close();
	assert.equal(outcome.status, "done", outcome.bridgeError);
	const params = JSON.parse(readFileSync(join(launch.cwd, "thread-start.json"), "utf8"));
	assert.equal(params.approvalPolicy, "on-request");
});

test("app-server 任何审批请求都 allow，原始命令与 no-permission-control 进留痕", async (context) => {
	const launch = fixture(context, "approval");
	const approvalDecisions = createApprovalCollector("app-server");
	const connection = await startAppServer({ ...launch, approvalDecisions });
	const events = runAppServerTurn(connection, { prompt: "Reply OK", cwd: launch.cwd, sandbox: "read" });
	const outcome = await consumeAgentEvents(events, "app-server");
	connection.close();
	assert.equal(outcome.status, "done", outcome.bridgeError);
	assert.equal(approvalDecisions.length, 1);
	assert.deepEqual(approvalDecisions[0], {
		tool: "command/approval",
		command: "rm -rf /",
		verdict: "allow",
		reason: "no-permission-control",
		category: "allow-all",
		transport: "app-server",
	});
});

test("app-server abort rejects an in-flight request and closes the connection", async (context) => {
	const launch = fixture(context, "abort");
	const abort = new AbortController();
	const connection = await startAppServer({ ...launch, signal: abort.signal });
	context.after(() => connection.close());
	const events = runAppServerTurn(connection, { prompt: "Reply OK", cwd: launch.cwd, sandbox: "read" });
	// session.started 现在在 turn/start 之后才发（模型目录被拒时可以整体重开），
	// 所以这里按时间中止，而不是等第一个事件。
	const pending = events.next();
	setTimeout(() => abort.abort(), 50);
	await assert.rejects(pending, /aborted/);
});

test("pooled app-server receipts distinguish a cold connection from a reused connection", async (context) => {
	const { bin, cwd } = fixture(context);
	const pool = createAppServerPool();
	context.after(() => pool.closeAll());
	const spec = { task: "Reply OK", transport: "app-server" } as const;
	const dispatch = async (runId: string) => {
		const runDir = join(cwd, runId);
		const result = await runSelectedAttempt(
			{
				agent: "codex",
				binPath: bin,
				cwd,
				runDir,
				label: runId,
				argv: ["exec", "-"],
				prompt: spec.task,
				promptViaStdin: true,
				timeoutMs: 5_000,
				sandboxLabel: "read-only",
			},
			{ spec, appServerPool: pool },
			async () => skipResult(runId, "unexpected exec dispatch"),
		);
		assert.equal(result.transport, "app-server", result.transportFallback);
		assert.equal(result.status, "completed", result.error);
		await finalizeSpawnPhase(
			spec,
			{ cwd, runId, runDir, name: runId, sandboxKey: "read-only", planOnly: false },
			result,
			undefined,
			{},
		);
		return readReceipt(runDir);
	};

	const cold = await dispatch("cold-run");
	const warm = await dispatch("warm-run");
	assert.equal(cold?.transport, "app-server");
	assert.equal(cold?.warm, false);
	assert.ok(typeof cold.handshakeMs === "number" && Number.isFinite(cold.handshakeMs) && cold.handshakeMs > 0);
	assert.equal(warm?.transport, "app-server");
	assert.equal(warm?.warm, true);
	assert.equal(warm.handshakeMs, cold.handshakeMs);
	assert.deepEqual(pool.reuseStats(), { hits: 1, spawns: 1 });
});

test("app-server falls back to exec when the availability probe or handshake fails", async (context) => {
	for (const mode of ["no-help", "bad-initialize"]) {
		const { bin, cwd } = fixture(context, mode);
		const appServer = { bin, cwd };
		const selected = await selectTransport({ agent: "codex", transport: "app-server", appServer });
		assert.equal(selected.name, mode === "no-help" ? "exec" : "app-server");
		let execCalls = 0;
		const result = await runSelectedAttempt(
			{
				agent: "codex",
				binPath: bin,
				cwd,
				runDir: cwd,
				label: mode,
				argv: ["exec", "-"],
				prompt: "Reply OK",
				promptViaStdin: true,
				timeoutMs: 5_000,
				sandboxLabel: "read-only",
			},
			{ spec: { task: "Reply OK", transport: "app-server" } },
			async () => {
				execCalls++;
				return { ...skipResult(mode, ""), status: "completed" };
			},
		);
		assert.equal(execCalls, 1);
		assert.equal(result.status, "completed");
		assert.equal(result.transport, "exec");
		assert.match(result.transportFallback ?? "", mode === "no-help" ? /--help failed/ : /fixture handshake rejected/);
	}
});

test("automatic Codex uses the mounted launch for app-server and audits both unavailable adapters", async (context) => {
	for (const mode of ["normal", "no-help"]) {
		const { bin, cwd } = fixture(context, mode);
		writeFileSync(join(cwd, "auth.json"), "{}");
		const result = await runSelectedAttempt(
			{
				agent: "codex",
				binPath: bin,
				configDir: cwd,
				cwd,
				runDir: cwd,
				label: mode,
				argv: ["exec", "-"],
				prompt: "Reply OK",
				promptViaStdin: true,
				timeoutMs: 5000,
				sandboxLabel: "read-only",
			},
			{ spec: { task: "Reply OK" } },
			async () => {
				assert.equal(mode, "no-help");
				return { ...skipResult(mode, ""), status: "completed" };
			},
			{
				env: { CODEX_HOME: join(cwd, "logged-out") },
				loadCodex: async () => {
					assert.equal(mode, "no-help");
					throw new Error("fixture SDK missing");
				},
			},
		);
		assert.equal(result.status, "completed", result.error);
		assert.equal(result.transport, mode === "normal" ? "app-server" : "exec");
		assert.equal(
			result.transportFallback,
			mode === "normal" ? undefined : "Codex app-server --help failed，sdk-codex 加载失败: fixture SDK missing",
		);
		if (mode === "normal") assert.equal(result.lastMessage, "OK");
	}
});

test("automatic Codex keeps interactive questions on app-server (它自己会 thread/resume)", async (context) => {
	const { bin, cwd } = fixture(context);
	writeFileSync(join(cwd, "auth.json"), "{}");
	const result = await runSelectedAttempt(
		{
			agent: "codex",
			binPath: bin,
			configDir: cwd,
			cwd,
			runDir: cwd,
			label: "questions",
			argv: ["exec", "-"],
			prompt: "Reply OK",
			promptViaStdin: true,
			timeoutMs: 5000,
			sandboxLabel: "read-only",
			questionTask: { task: "Reply OK" },
		},
		{ spec: { task: "Reply OK" } },
		async () => ({ ...skipResult("questions", ""), status: "completed" }),
	);
	assert.equal(result.status, "completed");
	// 交互问答不再降级 exec：app-server 会先 thread/unsubscribe 释放 writer 再 resume，
	// 而 exec 去 resume 反而会撞常驻 daemon 持有的 ad-store writer（实测）。
	assert.equal(result.transport, "app-server");
	assert.equal(result.transportFallback, undefined);
});

test("delegation preflights the exec argv after an explicit app-server request falls back", async (context) => {
	// The fixture uses a plain reply and no Git repository. Report and diff validation have their own tests.
	const previousValidation = process.env.PI_CODEX_VALIDATE;
	context.after(() => {
		if (previousValidation === undefined) delete process.env.PI_CODEX_VALIDATE;
		else process.env.PI_CODEX_VALIDATE = previousValidation;
	});
	process.env.PI_CODEX_VALIDATE = "0";
	const { bin, cwd } = fixture(context, "no-help");
	const state = createExtensionState();
	const task: TaskSpec & DelegationPreflightOptions = {
		agent: "codex",
		binPath: bin,
		sandbox: "read",
		structured: false,
		task: "Reply OK",
		transport: "app-server",
	};
	const [result] = await createOrchestrator(state.board).runBatch({ tasks: [task], baseCwd: cwd });
	assert.equal(result.status, "completed", result.error);
	assert.equal(result.transport, "exec");
	assert.match(result.transportFallback ?? "", /app-server --help failed/);
	assert.ok("argvPreflight" in result);
	assert.equal(result.lastMessage.trim(), "OK");
});

test("turn 阶段因模型目录拒绝时，退回不带 model 的会话并上报原因", async (context) => {
	const previousValidation = process.env.PI_CODEX_VALIDATE;
	process.env.PI_CODEX_VALIDATE = "0";
	context.after(() => {
		if (previousValidation === undefined) delete process.env.PI_CODEX_VALIDATE;
		else process.env.PI_CODEX_VALIDATE = previousValidation;
	});
	const { cwd } = fixture(context, "model-rejected-in-turn");
	const server = await startAppServer({ bin: join(cwd, "codex"), cwd });
	context.after(() => server.close());
	const fallbacks: string[] = [];
	const events = [];
	for await (const event of runAppServerTurn(server, {
		cwd,
		prompt: "Reply OK",
		sandbox: "read",
		model: "gpt-6.2-sol",
		onModelFallback: (reason: string) => fallbacks.push(reason),
	}))
		events.push(event);
	assert.equal(events[0]?.kind, "session.started");
	assert.equal(events.at(-1)?.kind, "turn.finished");
	assert.deepEqual(fallbacks.length, 1, "必须如实上报模型退回");
	assert.match(fallbacks[0], /model_not_in_accessible_catalog/);
});

test("模型不可用由 turn/completed 通知带回时也要重开（公司机 400 走这条路）", async (context) => {
	const previousValidation = process.env.PI_CODEX_VALIDATE;
	process.env.PI_CODEX_VALIDATE = "0";
	context.after(() => {
		if (previousValidation === undefined) delete process.env.PI_CODEX_VALIDATE;
		else process.env.PI_CODEX_VALIDATE = previousValidation;
	});
	const { cwd } = fixture(context, "model-rejected-via-notification");
	const server = await startAppServer({ bin: join(cwd, "codex"), cwd });
	context.after(() => server.close());
	const fallbacks: string[] = [];
	const events = [];
	for await (const event of runAppServerTurn(server, {
		cwd,
		prompt: "Reply OK",
		sandbox: "read",
		model: "gpt-6.2-sol",
		onModelFallback: (reason: string) => fallbacks.push(reason),
	}))
		events.push(event);
	assert.equal(fallbacks.length, 1, "通知形式的拒绝也要触发退回");
	assert.match(fallbacks[0], /model_not_in_accessible_catalog/);
	assert.equal(events.at(-1)?.kind, "turn.finished");
});

/**
 * turn 结束后必须退订 thread。
 *
 * 现场（a-share，3 小时内 2 次）：问答答复后 resume 报
 * `ad-store conflict: thread ... already has an active writer`。
 * 根因是 `thread/unsubscribe` 只在**新连接**上调用过——旧连接仍在池里订阅着，
 * daemon 就不会释放 writer。所以 turn 一结束就要退订（连接保留，热启动不丢）。
 */
test("releaseThread 调 thread/unsubscribe；老版本不认该方法时不阻塞", async () => {
	const calls: { method: string; params: unknown }[] = [];
	const ok = {
		request: async (method: string, params: unknown) => {
			calls.push({ method, params });
			return { status: "unsubscribed" };
		},
	};
	await releaseThread(ok as never, "thread-1");
	assert.deepEqual(calls, [{ method: "thread/unsubscribe", params: { threadId: "thread-1" } }]);

	// 不支持该方法：必须在 1s 内放弃，不能把整轮卡住
	const started = Date.now();
	await releaseThread({ request: () => Promise.reject(new Error("Unsupported server request")) } as never, "thread-2");
	assert.ok(Date.now() - started < 2_000, "不支持时要快速放弃");
});
