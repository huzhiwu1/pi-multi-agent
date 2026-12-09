import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { CodexLike, ThreadLike } from "../../bridge/sdk-codex.js";
import { selectTransport } from "../../bridge/transport.js";
import type { RunResult, SpawnArgs } from "../../core/types.js";
import { buildReceipt, readReceipt } from "../../store/receipt.js";
import { finalizeSpawnPhase } from "./finalize.js";
import { runSdkAttempt, runSelectedAttempt } from "./sdk-attempt.js";

const spec = { task: "Return a report" };

function fixture(testContext: TestContext): SpawnArgs {
	const cwd = mkdtempSync(join(tmpdir(), "sdk-attempt-"));
	testContext.after(() => rmSync(cwd, { force: true, recursive: true }));
	return {
		agent: "codex",
		argv: ["exec"],
		cwd,
		runDir: join(cwd, "run-id"),
		label: "sdk-test",
		sandboxLabel: "workspace-write",
		prompt: spec.task,
		promptViaStdin: true,
		timeoutMs: 5000,
	};
}

const fakeCodex = (runStreamed: ThreadLike["runStreamed"]) => async (): Promise<CodexLike> => ({
	startThread: () => ({ runStreamed }),
	resumeThread: () => ({ runStreamed }),
});

function execResult(spawn: SpawnArgs): RunResult {
	return {
		id: "run-id",
		name: spawn.label,
		status: "completed",
		exitCode: 0,
		durationMs: 5,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: "",
		runDir: spawn.runDir,
		truncated: false,
	};
}

test("SDK attempt maps Codex events and persists metadata and JSONL", async (testContext) => {
	const spawn = fixture(testContext);
	const { result, transport } = await runSdkAttempt({
		...spawn,
		spec,
		sandbox: "workspace",
		transport: "sdk-codex",
		loadCodex: fakeCodex(async () => ({
			events: (async function* () {
				yield { type: "thread.started", thread_id: "fixture-thread" };
				yield { type: "item.completed", item: { id: "command", type: "command_execution", exit_code: 2 } };
				yield { type: "item.completed", item: { id: "report", type: "agent_message", text: "Finished" } };
				yield {
					type: "turn.completed",
					usage: { input_tokens: 7, cached_input_tokens: 4, output_tokens: 3, reasoning_output_tokens: 1 },
				};
			})(),
		})),
	});
	assert.equal(transport, "sdk-codex");
	assert.equal(result.status, "completed");
	assert.equal(result.exitCode, null);
	assert.equal(result.id, "run-id");
	assert.equal(result.name, spawn.label);
	assert.deepEqual(result.usage, { input: 7, cached: 4, output: 3, reasoning: 1 });
	assert.deepEqual(result.commands, [{ command: "sdk:command", exitCode: 1 }]);
	assert.deepEqual(result.messages, ["Finished"]);
	assert.equal(result.lastMessage, "Finished");
	const meta = JSON.parse(readFileSync(join(spawn.runDir, "meta.json"), "utf8"));
	assert.equal(meta.threadId, "fixture-thread");
	assert.equal(meta.status, "completed");
	assert.deepEqual(meta.argv, ["sdk:sdk-codex"]);
	const events = readFileSync(join(spawn.runDir, "events.jsonl"), "utf8").trimEnd().split("\n");
	assert.deepEqual(
		events.map((line) => JSON.parse(line).kind),
		["session.started", "tool.result", "message.completed", "usage", "turn.finished"],
	);
});

test("SDK failed turn stays failed without invoking exec", async (testContext) => {
	const spawn = fixture(testContext);
	const result = await runSelectedAttempt(spawn, { spec }, async () => assert.fail("unexpected exec dispatch"), {
		env: { PI_MULTI_AGENT_SDK: "1" },
		loadCodex: fakeCodex(async () => ({
			events: (async function* () {
				yield { type: "turn.failed", error: { message: "fixture failed turn" } };
			})(),
		})),
	});
	assert.equal(result.status, "failed");
	assert.equal(result.transport, "sdk-codex");
	assert.equal(result.error, "fixture failed turn");
});

test("SDK stream exception falls back to exec and finalization records its reason", async (testContext) => {
	const spawn = fixture(testContext);
	const execCalls: SpawnArgs[] = [];
	const result = await runSelectedAttempt(
		spawn,
		{ spec },
		async (args) => {
			execCalls.push(args);
			return execResult(args);
		},
		{
			env: { PI_MULTI_AGENT_SDK: "1" },
			loadCodex: fakeCodex(async () => {
				throw new Error("fixture stream broke");
			}),
		},
	);
	assert.deepEqual(execCalls, [spawn]);
	const meta = JSON.parse(readFileSync(join(spawn.runDir, "meta.json"), "utf8"));
	assert.equal(meta.status, "failed");
	await finalizeSpawnPhase(
		spec,
		{
			cwd: spawn.cwd,
			sandboxKey: "workspace",
			planOnly: false,
			runId: result.id,
			runDir: spawn.runDir,
			name: spawn.label,
		},
		result,
		undefined,
		{},
	);
	const receipt = readReceipt(spawn.runDir);
	assert.equal(receipt?.transport, "exec");
	assert.match(receipt?.transportFallback ?? "", /fixture stream broke/);
});

test("SDK is disabled by default and the original exec result produces a transport receipt", async (testContext) => {
	const spawn = fixture(testContext);
	// 未登录时不加载 SDK（app-server/SDK 都要 auth），直接 exec
	const env = { CODEX_HOME: "/nonexistent-codex-home" };
	const loadCodex = async () => assert.fail("unexpected SDK load");
	const selected = await selectTransport({ agent: spawn.agent, env, loadCodex });
	assert.equal(selected.name, "exec");
	const expected = execResult(spawn);
	let calls = 0;
	const result = await runSelectedAttempt(
		spawn,
		{ spec },
		async (args) => {
			assert.equal(args, spawn);
			calls++;
			return expected;
		},
		{ env, loadCodex },
	);
	assert.equal(calls, 1);
	assert.equal(result, expected);
	const receipt = buildReceipt(result.id, result);
	assert.equal(receipt?.transport, "exec");
	assert.equal(receipt?.transportFallback, undefined);
});

test("SDK abort interrupts an active attempt without falling back", async (testContext) => {
	const controller = new AbortController();
	const spawn = { ...fixture(testContext), signal: controller.signal };
	const result = await runSelectedAttempt(spawn, { spec }, async () => assert.fail("unexpected exec dispatch"), {
		env: { PI_MULTI_AGENT_SDK: "1" },
		loadCodex: fakeCodex(async () => {
			controller.abort(new Error("fixture cancelled"));
			throw new Error("SDK observed cancellation");
		}),
	});
	assert.equal(result.status, "aborted");
	assert.equal(result.error, "fixture cancelled");
});

test("SDK 已开 session 后断流不回退 exec（避免把已有副作用的任务再跑一遍）", async (testContext) => {
	const spawn = fixture(testContext);
	const result = await runSelectedAttempt(
		spawn,
		{ spec },
		async () => assert.fail("session 已开就不该再走 exec：那会把写操作重复执行一次"),
		{
			env: { PI_MULTI_AGENT_SDK: "1" },
			loadCodex: fakeCodex(async () => ({
				events: (async function* () {
					yield { type: "thread.started", thread_id: "th-1" };
					throw new Error("stream broke after the turn began");
				})(),
			})),
		},
	);
	assert.equal(result.status, "failed");
	assert.match(String(result.bridgeError ?? ""), /stream broke/);
});

test("write roots bypass protocol transport and retain the exec fallback reason", async (testContext) => {
	const spawn = fixture(testContext);
	spawn.extraWriteRoots = [join(spawn.cwd, "extra")];
	const result = await runSelectedAttempt(spawn, { spec: { ...spec, transport: "app-server" } }, async () => execResult(spawn));
	const receipt = buildReceipt(result.id, result, spec, result);
	assert.equal(receipt?.transport, "exec");
	assert.equal(receipt?.transportFallback, "extra roots require exec");
});

test("receipt preserves optional control and permission audit fields", (testContext) => {
	const result = execResult(fixture(testContext));
	result.controlLevel = "L2";
	result.nativeInventory = "unknown";
	result.permissionExceptions = [".env.local"];
	const receipt = buildReceipt(result.id, result);
	assert.equal(receipt?.controlLevel, "L2");
	assert.equal(receipt?.nativeInventory, "unknown");
	assert.deepEqual(receipt?.permissionExceptions, [".env.local"]);
});
