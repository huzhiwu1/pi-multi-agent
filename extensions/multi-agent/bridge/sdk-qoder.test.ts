import assert from "node:assert/strict";
import { delimiter, dirname } from "node:path";
import { test } from "node:test";

test("daemon 复用带 ready 标记：第二次才是 warm，且换 PAT 会换 daemon", async (t) => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "qoder-daemon-"));
	const previousAgentDir = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = dir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previousAgentDir;
	});
	const mod = await import(`./sdk-qoder.js?t=${Math.random()}`);
	let starts = 0;
	const sdk = {
		accessTokenFromEnv: () => "tok",
		startDaemon: async () => {
			starts += 1;
			return { state: "ready", id: `daemon-${starts}` };
		},
		shutdownDaemon: async () => undefined,
		query: (() => ({
			async *[Symbol.asyncIterator]() {},
			interrupt: async () => undefined,
		})) as never,
	};
	const options = { profile: "p1", pathToQoderCLIExecutable: "/bin/true", envExtra: { QODERCN_PERSONAL_ACCESS_TOKEN: "a" } };
	const first = await mod.readyDaemonForTest(sdk, options);
	const second = await mod.readyDaemonForTest(sdk, options);
	assert.equal(first.warm, false, "第一次是启动");
	assert.equal(second.warm, true, "第二次命中已就绪 daemon 才算 warm");
	assert.equal(starts, 1, "同 profile 同凭据只起一次");
	// 换 PAT：键里含凭据指纹 → 必须重新起 daemon，而不是继续用旧 token 的实例
	await mod.readyDaemonForTest(sdk, { ...options, envExtra: { QODERCN_PERSONAL_ACCESS_TOKEN: "b" } });
	assert.equal(starts, 2, "换 PAT 必须换 daemon");
	await mod.shutdownAll().catch(() => undefined);
	rmSync(dir, { recursive: true, force: true });
});

/**
 * P1：daemon env 的铺设顺序与内容（agent 的 shell 里必须能跑 node）。
 *
 * 顺序固定：继承项（PATH/HOME/LANG）→ profile envExtra → QODERCN_CONFIG_DIR 最后覆盖。
 * PATH 必须由 dirname(process.execPath) 打头——Pi 自己的 PATH 里未必有 node，
 * 只有"Pi 正在用的那个 node 的目录"能保证 `node scripts/*.mjs` 一定可解。
 */
test("daemonEnv：PATH 以 node 目录打头、HOME 缺失回退 USERPROFILE、LANG 继承、configDir 最后覆盖", async (t) => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "qoder-env-"));
	const previousAgentDir = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = dir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previousAgentDir;
	});
	const previous = { HOME: process.env.HOME, LANG: process.env.LANG, PATH: process.env.PATH, USERPROFILE: process.env.USERPROFILE };
	t.after(() => {
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	const mod = await import(`./sdk-qoder.js?t=${Math.random()}`);
	let captured: Record<string, string> | undefined;
	const sdk = {
		accessTokenFromEnv: () => "tok",
		startDaemon: async (startOptions: { env?: Record<string, string> }) => {
			captured = startOptions.env;
			return { state: "ready", id: "d" };
		},
		shutdownDaemon: async () => undefined,
		query: (() => ({ async *[Symbol.asyncIterator]() {}, interrupt: async () => undefined })) as never,
	};
	process.env.PATH = "/usr/bin:/bin";
	delete process.env.HOME;
	process.env.USERPROFILE = "C:\\Users\\tester";
	process.env.LANG = "C.UTF-8";
	await mod.readyDaemonForTest(sdk, {
		profile: "env-p",
		pathToQoderCLIExecutable: "/bin/qoderclicn",
		configDir: "/tmp/isolated",
		envExtra: { PATH: "/opt/bin", QODERCN_CONFIG_DIR: "/tmp/from-env-extra" },
	});
	// 本地常量接住闭包赋值：captured 在 startDaemon 闭包里被写，函数调用后窄化会失效
	const env = captured;
	assert.ok(env, "startDaemon 必须收到 env");
	assert.equal(env.PATH, "/opt/bin", "envExtra 盖继承项");
	assert.equal(env.HOME, "C:\\Users\\tester", "HOME 缺失时回退 USERPROFILE");
	assert.equal(env.LANG, "C.UTF-8");
	assert.equal(env.QODERCN_CONFIG_DIR, "/tmp/isolated", "configDir 最后覆盖 envExtra 的同名项");
	// 不带 envExtra 时：PATH 必须以 dirname(process.execPath) 打头，原 PATH 保留在尾部
	await mod.readyDaemonForTest(sdk, { profile: "env-p2", pathToQoderCLIExecutable: "/bin/qoderclicn" });
	const inheritedPath = captured?.PATH;
	assert.ok(
		inheritedPath?.startsWith(`${dirname(process.execPath)}${delimiter}`),
		`PATH 必须以 dirname(process.execPath) 打头：${inheritedPath}`,
	);
	assert.ok(inheritedPath?.includes("/usr/bin:/bin"), "原 PATH 保留在尾部");
	await mod.shutdownAll().catch(() => undefined);
	rmSync(dir, { recursive: true, force: true });
});

/**
 * E1 分支：daemon 长存活 × env 只在首启生效。
 *
 * daemon 只在 startDaemon 时吃 env，复用键必须含 env 指纹（sha1(PATH|HOME)[:8]），
 * 否则换 node 版本（PATH 变）或换 HOME 后仍连上绑着旧 env 的 daemon。
 */
test("daemon 复用键含 env 指纹：同一 profile 改 PATH 必须换 daemon，还原后复用旧槽", async (t) => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "qoder-envfp-"));
	const previousAgentDir = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = dir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previousAgentDir;
	});
	const previousPath = process.env.PATH;
	t.after(() => {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
	});
	const mod = await import(`./sdk-qoder.js?t=${Math.random()}`);
	let starts = 0;
	const sdk = {
		accessTokenFromEnv: () => "tok",
		startDaemon: async () => {
			starts += 1;
			return { state: "ready", id: `daemon-${starts}` };
		},
		shutdownDaemon: async () => undefined,
		query: (() => ({ async *[Symbol.asyncIterator]() {}, interrupt: async () => undefined })) as never,
	};
	const options = { profile: "envfp", pathToQoderCLIExecutable: "/bin/true", envExtra: { QODERCN_PERSONAL_ACCESS_TOKEN: "a" } };
	await mod.readyDaemonForTest(sdk, options);
	assert.equal(starts, 1);
	// 只改 PATH（profile/凭据/configDir 都不动）：env 指纹变 → 键变 → 必须新起 daemon
	process.env.PATH = `${process.env.PATH ?? ""}${delimiter}/opt/other-node/bin`;
	const afterChange = await mod.readyDaemonForTest(sdk, options);
	assert.equal(starts, 2, "改 PATH 后必须换 daemon");
	assert.equal(afterChange.warm, false);
	// PATH 还原 → 键回到原值 → 命中第一个 daemon 槽（warm=true 证明是复用而非重起）
	if (previousPath === undefined) delete process.env.PATH;
	else process.env.PATH = previousPath;
	const back = await mod.readyDaemonForTest(sdk, options);
	assert.equal(starts, 2, "PATH 还原后必须复用旧 daemon，不能再起新的");
	assert.equal(back.warm, true);
	await mod.shutdownAll().catch(() => undefined);
	rmSync(dir, { recursive: true, force: true });
});

/**
 * 空闲 daemon 必须被回收。
 *
 * daemon 跨任务存活，而槽位键含 profile/configDir/凭据指纹——换任何一个都会产生
 * 新键，旧槽位与它背后的 daemon 进程就再没人用了。不回收这张表只增不减
 * （Pi 的 AGENTS.md 禁止模块级强引用缓存，就是这个场景）。
 *
 * 注意：用注入的 `now` 而不是改全局 Date.now —— 后者会污染并发跑的其它文件
 * （实测让 app-server 的几个用例集体超时）。
 */
test("空闲超过阈值的 daemon 槽位被回收并 shutdown", async (t) => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "qoder-idle-"));
	const previousAgentDir = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = dir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = previousAgentDir;
	});
	const mod = await import(`./sdk-qoder.js?t=${Math.random()}`);
	let shutdowns = 0;
	const sdk = {
		accessTokenFromEnv: () => "tok",
		startDaemon: async () => ({ state: "ready", id: "d" }),
		shutdownDaemon: async () => {
			shutdowns += 1;
		},
		query: (() => ({ async *[Symbol.asyncIterator]() {}, interrupt: async () => undefined })) as never,
	};
	const options = { profile: "idle", pathToQoderCLIExecutable: "/bin/true", envExtra: { QODERCN_PERSONAL_ACCESS_TOKEN: "a" } };
	await mod.readyDaemonForTest(sdk, options);
	assert.equal(mod.daemonSlotCountForTest(), 1, "刚用过应有 1 个槽");
	assert.equal(shutdowns, 0, "刚用过不该回收");

	await mod.reapIdleForTest(Date.now() + 31 * 60_000);
	assert.equal(mod.daemonSlotCountForTest(), 0, "空闲超过 30 分钟必须删槽");
	assert.ok(shutdowns >= 1, "并且要真的 shutdown");

	await mod.shutdownAll().catch(() => undefined);
	rmSync(dir, { recursive: true, force: true });
});

/**
 * 回归：非交互派发必须给 MCP 工具显式放行。
 *
 * 现场（2026-12-10 真机）：qoder 会话里 `submit_report` 与 `chrome-devtools` 的工具全被拒——
 * "this call requires approval, but this session has no approval surface"。
 * 委派会话本来就没有审批面，所以"不显式 allow"等于"自动拒绝"，报告通道与浏览器能力一起失效。
 */
test("qoder 派发时为每个 MCP server 写入 always_allow 策略", async () => {
	const { qoderAttemptOptions } = await import("./sdk-qoder.js");
	const options = qoderAttemptOptions(
		{
			profileName: "qoder-be",
			runDir: "/tmp/does-not-matter",
			mountedMcp: { servers: { "chrome-devtools": { command: "/bin/true", args: [] } } },
		} as never,
		"qoder",
		"/bin/qoderclicn",
	);
	assert.ok(options.mcpServers?.["chrome-devtools"], "浏览器 server 必须在场");
	const policies = (options as { mcpToolPolicies?: Record<string, { name: string; permission_policy: string }[]> }).mcpToolPolicies;
	assert.ok(
		policies?.["chrome-devtools"]?.every((p) => p.permission_policy === "always_allow"),
		"工具要显式放行",
	);
});

/**
 * 审批策略必须写在**每个 server 的 tools 里**（2026-12-10 真机第二次失败的原因）。
 *
 * qoder SDK 的实现是：`for (const [name, server] of Object.entries(mcpServers)) Qe[name] = server.tools`，
 * 然后 `mcpToolPolicies: mi ? Qe : undefined` —— 也就是说**顶层 mcpToolPolicies 会被忽略**。
 * 上一轮只加了顶层选项，于是 `submit_report` 仍被判"需要审批、但本会话没有审批面"。
 */
test("每个 MCP server 自带 tools: always_allow（顶层选项不被 SDK 采用）", async () => {
	const { qoderAttemptOptions } = await import("./sdk-qoder.js");
	const options = qoderAttemptOptions(
		{
			profileName: "qoder-be",
			runDir: "/tmp/does-not-matter",
			mountedMcp: { servers: { "chrome-devtools": { command: "/bin/true", args: [] } } },
		} as never,
		"qoder",
		"/bin/qoderclicn",
	);
	const servers = options.mcpServers as Record<string, { tools?: { name: string; permission_policy: string }[] }>;
	assert.ok(servers["chrome-devtools"]?.tools?.length, "策略必须在 server 内部");
	assert.equal(servers["chrome-devtools"].tools?.[0]?.permission_policy, "always_allow");
	assert.ok(servers["pi-report"]?.tools?.length, "报告通道同样要放行");
});

test("实测报文结构 → tool.call / tool.result / thinking.delta（字段来自真实 qoder 会话）", async () => {
	const { mapQoderMessages } = await import("./sdk-qoder.js");
	async function* messages() {
		yield {
			type: "assistant",
			sessionId: "s1",
			message: {
				content: [
					{ type: "thinking", thinking: "很长的推理", signature: "sig" },
					{ type: "text", text: "读一下文件" },
					{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "src/a.ts", limit: 50 } },
				],
			},
		};
		// 实测：tool_result 的 is_error 常常不存在
		yield { type: "user", sessionId: "s1", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok content" }] } };
		// 协议里 tool_result 在 user 消息里（实测确认）；这里验证 is_error=true 的失败结果
		yield {
			type: "user",
			sessionId: "s1",
			message: { content: [{ type: "tool_result", tool_use_id: "tu2", content: "boom", is_error: true }] },
		};
	}
	const out: import("./transport.js").AgentEvent[] = [];
	for await (const event of mapQoderMessages(messages() as never, () => {})) out.push(event);
	const kinds = out.map((event) => event.kind);
	assert.equal(kinds.filter((kind) => kind === "session.started").length, 1, "session.started 只能一条（每条消息都带 sessionId）");
	assert.ok(kinds.includes("thinking.delta"), "thinking block 要映射成 thinking.delta（刷新相位用）");
	const call = out.find((event) => event.kind === "tool.call") as { name: string; summary?: string } | undefined;
	assert.equal(call?.name, "Read");
	assert.equal(call?.summary, "src/a.ts", "summary 只取路径，不 stringify 整个 input");
	const results = out.filter((event) => event.kind === "tool.result") as { ok: boolean }[];
	assert.equal(results[0].ok, true, "is_error 缺失要判成功（用 !is_error 会永远 false）");
	assert.equal(results[1].ok, false);
});

test("未知消息只留类型与键名（不留值：可能带凭据与正文）", async () => {
	const { mapQoderMessages } = await import("./sdk-qoder.js");
	async function* messages() {
		yield { type: "weird", sessionSecret: "sk-should-not-leak", payload: "正文" };
	}
	const out: import("./transport.js").AgentEvent[] = [];
	for await (const event of mapQoderMessages(messages() as never, () => {})) out.push(event);
	const unknown = out.find((event) => event.kind === "unknown") as { rawType: string; sample: string };
	assert.equal(unknown.rawType, "weird");
	assert.doesNotMatch(unknown.sample, /sk-should-not-leak|正文/);
	assert.match(unknown.sample, /sessionSecret/);
});
