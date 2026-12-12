import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { buildQoderQueryOptions, runQoderSdk, shutdownAll, type QoderSdkLike } from "./sdk-qoder.js";
import { rememberProbe, selectTransport, type SdkRunSpec } from "./transport.js";

async function collectEvents<Event>(events: AsyncIterable<Event>): Promise<Event[]> {
	const collected: Event[] = [];
	for await (const event of events) collected.push(event);
	return collected;
}

const spec: SdkRunSpec = { prompt: "first", cwd: "/project", sandbox: "workspace" };

test("Codex 预检分别报告 CLI 缺失、app-server 不可用和未登录", async (context) => {
	const cwd = mkdtempSync(join(tmpdir(), "transport-preflight-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	await assert.rejects(
		selectTransport({
			agent: "codex",
			transport: "app-server",
			appServer: { bin: join(cwd, "missing"), cwd, env: { CODEX_HOME: cwd } },
		}),
		/Codex CLI 不存在或不可执行.*\/agent bin codex/s,
	);
	const unsupported = join(cwd, "unsupported");
	writeFileSync(unsupported, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	await assert.rejects(
		selectTransport({ agent: "codex", transport: "app-server", appServer: { bin: unsupported, cwd, env: { CODEX_HOME: cwd } } }),
		/不支持 app-server.*升级 Codex CLI.*qoder/s,
	);
	const available = join(cwd, "available");
	writeFileSync(available, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	const loggedOut = join(cwd, "logged-out");
	await assert.rejects(
		selectTransport({ agent: "codex", appServer: { bin: available, cwd, env: { CODEX_HOME: loggedOut } } }),
		/Codex 未登录.*codex login/s,
	);
	writeFileSync(join(cwd, "auth.json"), "{}");
	assert.deepEqual(
		await selectTransport({ agent: "codex", transport: "sdk", appServer: { bin: available, cwd, env: { CODEX_HOME: cwd } } }),
		{
			name: "app-server",
		},
	);
});

test("传输与 agent 不匹配时硬失败并给出改派方式", async () => {
	await assert.rejects(selectTransport({ agent: "codex", transport: "sdk-qoder" }), /sdk-qoder 不能运行 codex.*app-server/s);
	await assert.rejects(selectTransport({ agent: "qoder", transport: "app-server" }), /app-server 不能运行 qoder.*sdk-qoder/s);
});

test("Qoder 默认 sdk-qoder；凭据、租约或 SDK 不可用都硬失败", async () => {
	const env = { QODERCN_PERSONAL_ACCESS_TOKEN: "fixture" };
	const { sdk } = createQoderFixture();
	const loadQoder = async () => sdk;
	assert.deepEqual(await selectTransport({ agent: "qoder", transport: "sdk", env, loadQoder, sharedLeases: false }), {
		name: "sdk-qoder",
	});
	await assert.rejects(
		selectTransport({
			agent: "qoder",
			env,
			loadQoder: async () => {
				throw new Error("sdk missing");
			},
			sharedLeases: false,
		}),
		/sdk-qoder 加载失败：sdk missing.*检查 Qoder SDK/s,
	);
	await assert.rejects(
		selectTransport({ agent: "qoder", env: {}, sharedLeases: false }),
		/Qoder 缺少 PAT 凭据.*QODERCN_PERSONAL_ACCESS_TOKEN/s,
	);
	await assert.rejects(selectTransport({ agent: "qoder", transport: "sdk", env, loadQoder, sharedLeases: true }), /关闭 sharedLeases/);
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
