import test from "node:test";
import assert from "node:assert/strict";
import { runCodexSdk, type CodexLike, type ThreadLike } from "./sdk-codex.js";
import { buildQoderQueryOptions, runQoderSdk, shutdownAll, type QoderSdkLike } from "./sdk-qoder.js";
import { selectTransport, type SdkRunSpec } from "./transport.js";

async function collectEvents<Event>(events: AsyncIterable<Event>): Promise<Event[]> {
	const collected: Event[] = [];
	for await (const event of events) collected.push(event);
	return collected;
}

const spec: SdkRunSpec = { prompt: "first", cwd: "/project", sandbox: "workspace" };

test("transport selection opts in, honors forced exec, and explains import failures", async () => {
	const loadCodex = async (): Promise<CodexLike> => ({
		startThread() {
			throw new Error("selection must not start a thread");
		},
		resumeThread() {
			throw new Error("selection must not resume a thread");
		},
	});
	const { sdk } = createQoderFixture();
	const loadQoder = async () => sdk;
	const env = { PI_MULTI_AGENT_SDK: "1" };
	assert.deepEqual(await selectTransport({ agent: "codex", env, loadCodex }), { name: "sdk-codex" });
	assert.deepEqual(await selectTransport({ agent: "qoder", env, loadQoder }), { name: "sdk-qoder" });
	// 未显式指定时按"登录优先"自动选择：无 auth.json → 直接 exec（不起进程）
	const loggedOut = await selectTransport({ agent: "codex", env: { CODEX_HOME: "/nonexistent-codex-home" }, loadCodex });
	assert.equal(loggedOut.name, "exec");
	assert.match(loggedOut.reason ?? "", /未登录|不可用/);
	assert.deepEqual(await selectTransport({ agent: "codex", transport: "sdk-codex", env: { PI_MULTI_AGENT_SDK: "0" }, loadCodex }), {
		name: "exec",
		reason: "SDK disabled by PI_MULTI_AGENT_SDK=0",
	});
	// 显式要求 SDK 时，加载失败要带真实原因回退（而不是笼统的"不可用"）
	const boom = await selectTransport({
		agent: "codex",
		transport: "sdk-codex",
		env,
		loadCodex: async () => {
			throw new Error("module missing");
		},
	});
	assert.equal(boom.name, "exec");
	assert.match(boom.reason ?? "", /module missing/);
});

test("Codex maps session, completed items, usage, and failed resumed turns", async () => {
	const codex: CodexLike = {
		startThread(options): ThreadLike {
			assert.equal(options.sandboxMode, "workspace-write");
			return {
				async runStreamed() {
					return {
						events: (async function* () {
							yield { type: "thread.started", thread_id: "thread" };
							yield { type: "item.completed", item: { id: "command", type: "command_execution", exit_code: 2 } };
							yield { type: "item.completed", item: { id: "answer", type: "agent_message", text: "answer" } };
							yield {
								type: "turn.completed",
								usage: { input_tokens: 4, cached_input_tokens: 2, output_tokens: 3, reasoning_output_tokens: 1 },
							};
						})(),
					};
				},
			};
		},
		resumeThread(id, options): ThreadLike {
			assert.equal(id, "thread");
			assert.equal(options.sandboxMode, "read-only");
			return {
				async runStreamed() {
					return {
						events: (async function* () {
							yield { type: "turn.failed", error: { message: "failed turn" } };
						})(),
					};
				},
			};
		},
	};
	assert.deepEqual(await collectEvents(runCodexSdk(codex, spec)), [
		{ kind: "session.started", id: "thread" },
		{ kind: "tool.result", id: "command", ok: false },
		{ kind: "message.completed", text: "answer" },
		{ kind: "usage", input: 4, cached: 2, output: 3, reasoning: 1 },
		{ kind: "turn.finished", status: "done" },
	]);
	assert.deepEqual(await collectEvents(runCodexSdk(codex, { ...spec, sandbox: "read", resume: "thread" })), [
		{ kind: "turn.finished", status: "failed", reason: "failed turn" },
	]);
});

function createQoderFixture() {
	const started: object[] = [];
	const permissions: string[] = [];
	const prompts: string[] = [];
	const controls: string[] = [];
	const sdk: QoderSdkLike = {
		accessTokenFromEnv: (name) => name,
		async startDaemon(options) {
			started.push(options);
			return { profileDaemon: started.length };
		},
		async shutdownDaemon() {
			controls.push("shutdown");
		},
		query({ prompt, options }) {
			permissions.push(options.permissionMode);
			return {
				async interrupt() {
					controls.push("interrupt");
				},
				async *[Symbol.asyncIterator]() {
					const messages = prompt[Symbol.asyncIterator]();
					prompts.push((await messages.next()).value.message.content);
					prompts.push((await messages.next()).value.message.content);
					yield { type: "result", is_error: true, terminal_reason: "blocked", total_credits: 2 };
				},
			};
		},
	};
	return { sdk, started, permissions, prompts, controls };
}

test("Qoder steers one stream, maps credits and permissions, and reuses a profile daemon", async () => {
	const { sdk, started, permissions, prompts, controls } = createQoderFixture();
	const options = { profile: "fixture", pathToQoderCLIExecutable: "/bin/qoderclicn" };
	try {
		const [readSession, workspaceSession, fullSession] = await Promise.all([
			runQoderSdk(sdk, { ...spec, sandbox: "read" }, options),
			runQoderSdk(sdk, spec, options),
			runQoderSdk(sdk, { ...spec, sandbox: "full" }, options),
		]);
		workspaceSession.steer("follow up");
		assert.deepEqual(await collectEvents(workspaceSession.events), [
			{ kind: "usage", costCredits: 2 },
			{ kind: "turn.finished", status: "blocked", reason: "blocked" },
		]);
		readSession.close();
		await fullSession.cancel();
		assert.deepEqual(prompts, ["first", "follow up"]);
		assert.deepEqual(permissions.sort(), ["acceptEdits", "bypassPermissions", "default"]);
		assert.deepEqual(started, [{ auth: "QODERCN_PERSONAL_ACCESS_TOKEN", pathToQoderCLIExecutable: "/bin/qoderclicn" }]);
	} finally {
		await shutdownAll();
	}
	assert.deepEqual(controls, ["interrupt", "shutdown"]);
});

test("Qoder 参数映射：resume/fork/env/effort/maxTurns/只读 都能对上 SDK 字段", async () => {
	const spec = { prompt: "p", cwd: "/repo", sandbox: "read" } as const;
	const queryOptions = buildQoderQueryOptions(
		spec,
		{
			profile: "qoder-cn",
			pathToQoderCLIExecutable: "/bin/qoderclicn",
			resume: "session-1",
			fork: true,
			configDir: "/tmp/qoder-home",
			envExtra: { HTTPS_PROXY: "http://p:8080" },
			effort: "high",
			maxTurns: 7,
			readOnly: true,
		},
		{ daemon: true },
	);

	assert.equal(queryOptions.resume, "session-1");
	assert.equal(queryOptions.forkSession, true);
	// env 属于 daemon 启动参数：daemon 绑定后传给 query 会被 SDK 拒绝（实测报错见 sdk-qoder.ts 注释）
	assert.equal(queryOptions.env, undefined);
	assert.deepEqual(queryOptions.extraArgs, { "reasoning-effort": "high" });
	assert.equal(queryOptions.maxTurns, 7);
	assert.deepEqual(queryOptions.allowedTools, ["Read", "Grep", "Glob"]);
	assert.ok(queryOptions.disallowedTools?.includes("Write"));
	// 只读档下写类工具被 canUseTool 兜底拒绝
	assert.deepEqual(await queryOptions.canUseTool?.({ name: "Write" }), { behavior: "deny", message: "Write 在只读派发中不可用" });
	assert.deepEqual(await queryOptions.canUseTool?.({ name: "Read" }), { behavior: "allow" });
});
