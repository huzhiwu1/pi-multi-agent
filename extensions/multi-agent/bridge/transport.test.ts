import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { runCodexSdk, type CodexLike, type ThreadLike } from "./sdk-codex.js";
import { buildQoderQueryOptions, runQoderSdk, shutdownAll, type QoderSdkLike } from "./sdk-qoder.js";
import { rememberProbe, selectTransport, type SdkRunSpec } from "./transport.js";

async function collectEvents<Event>(events: AsyncIterable<Event>): Promise<Event[]> {
	const collected: Event[] = [];
	for await (const event of events) collected.push(event);
	return collected;
}

const spec: SdkRunSpec = { prompt: "first", cwd: "/project", sandbox: "workspace" };

test("explicit SDK selects the adapter and explains import failures", async () => {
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
	assert.deepEqual(await selectTransport({ agent: "codex", transport: "sdk", loadCodex }), { name: "sdk-codex" });
	assert.deepEqual(await selectTransport({ agent: "qoder", transport: "sdk", sharedLeases: false, loadQoder }), { name: "sdk-qoder" });
	// 显式要求 SDK 时，加载失败要带真实原因回退（而不是笼统的"不可用"）
	const boom = await selectTransport({
		agent: "codex",
		transport: "sdk-codex",
		loadCodex: async () => {
			throw new Error("module missing");
		},
	});
	assert.equal(boom.name, "exec");
	assert.match(boom.reason ?? "", /module missing/);
});

test("explicit exec never probes app-server or loads SDK", async (context) => {
	const cwd = mkdtempSync(join(tmpdir(), "transport-exec-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	const bin = join(cwd, "codex");
	const probeMarker = join(cwd, "probed");
	writeFileSync(bin, "#!/bin/sh\ntouch probed\n", { mode: 0o755 });
	writeFileSync(join(cwd, "auth.json"), "{}");
	let sdkLoads = 0;
	const selected = await selectTransport({
		agent: "codex",
		transport: "exec",
		appServer: { bin, cwd, env: { CODEX_HOME: cwd } },
		loadCodex: async () => {
			sdkLoads++;
			throw new Error("unexpected SDK load");
		},
	});
	assert.deepEqual(selected, { name: "exec" });
	assert.equal(existsSync(probeMarker), false);
	assert.equal(sdkLoads, 0);
});

test("automatic Codex leaves a login reason for missing or empty auth", async (context) => {
	const cwd = mkdtempSync(join(tmpdir(), "transport-auth-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	const options = { agent: "codex" as const, env: { CODEX_HOME: cwd } };
	const expected = { name: "exec", reason: "Codex 未登录（auth.json 缺失或为空）" };
	assert.deepEqual(await selectTransport(options), expected);
	writeFileSync(join(cwd, "auth.json"), "");
	assert.deepEqual(await selectTransport(options), expected);
});

test("Qoder 默认常驻；没凭据/租约冲突/SDK 不可用时才退 exec 并说明原因", async () => {
	const env = { QODERCN_PERSONAL_ACCESS_TOKEN: "fixture" };
	const { sdk } = createQoderFixture();
	const loadQoder = async () => sdk;
	// 有 PAT 且 SDK 可用 → 与 codex 同口径：走常驻（sdk-qoder），不再无条件退 exec
	assert.equal((await selectTransport({ agent: "qoder", env, loadQoder, sharedLeases: false })).name, "sdk-qoder");
	// SDK 起不来 → exec，但原因里必须带 SDK 两个字，不能静默
	const failing = await selectTransport({
		agent: "qoder",
		env,
		loadQoder: async () => {
			throw new Error("sdk missing");
		},
		sharedLeases: false,
	});
	assert.equal(failing.name, "exec");
	assert.match((failing as { reason?: string }).reason ?? "", /sdk/i);
	assert.deepEqual(await selectTransport({ agent: "qoder", env: {}, sharedLeases: false }), {
		name: "exec",
		reason: "Qoder 缺少 PAT 凭据",
	});
	assert.deepEqual(await selectTransport({ agent: "qoder", transport: "sdk", env, loadQoder, sharedLeases: true }), {
		name: "exec",
		reason: "Qoder daemon 未绑定共享租约",
	});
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
		// P1：startDaemon 必须收到铺设好的 env（PATH 以 dirname(process.execPath) 打头）
		assert.equal(started.length, 1, "同 profile 同 env 只起一次 daemon");
		const daemonStart = started[0] as { auth: string; pathToQoderCLIExecutable: string; env?: Record<string, string> };
		assert.equal(daemonStart.auth, "QODERCN_PERSONAL_ACCESS_TOKEN");
		assert.equal(daemonStart.pathToQoderCLIExecutable, "/bin/qoderclicn");
		assert.ok(
			daemonStart.env?.PATH?.startsWith(`${dirname(process.execPath)}${delimiter}`),
			`daemon env 的 PATH 必须以 node 目录打头：${daemonStart.env?.PATH}`,
		);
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

test("探测缓存有上限：超过 limit 淘汰最旧，不会无限长", () => {
	const cache = new Map<string, Promise<boolean>>();
	for (let i = 0; i < 100; i++) rememberProbe(cache, `bin${i}\u0000cwd`, Promise.resolve(true), 8);
	assert.equal(cache.size, 8, "上限生效");
	assert.deepEqual(
		[...cache.keys()],
		Array.from({ length: 8 }, (_, i) => `bin${92 + i}\u0000cwd`),
		"留存的是最新 8 条",
	);
});

test("探测缓存命中即提升为最近使用：被再次读到的不被淘汰", () => {
	const cache = new Map<string, Promise<boolean>>();
	rememberProbe(cache, "a", Promise.resolve(true), 2);
	rememberProbe(cache, "b", Promise.resolve(true), 2);
	rememberProbe(cache, "a", Promise.resolve(true), 2); // 命中 a → a 变成最新
	rememberProbe(cache, "c", Promise.resolve(true), 2); // 插入 c → 淘汰最旧的 b
	assert.deepEqual([...cache.keys()], ["a", "c"]);
});
