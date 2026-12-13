import assert from "node:assert/strict";
import { test } from "node:test";
import { attentionFooter, describeRunTarget, describeTransportCapability, resolveEffectiveTransport } from "./agent-status.js";
import type { ExtensionState } from "../core/types.js";

const cfg = { profiles: { codex: { agent: "codex" }, skipped: { agent: "codex", loginSkipped: true } } } as never;

function state(over: Partial<ExtensionState> = {}): ExtensionState {
	return { questions: { open: () => [] }, scheduler: { cooling: () => 0 }, ...over } as never;
}

test("footer 在无事发生时保持空——不摆永远不变的配置行", () => {
	assert.equal(attentionFooter(state(), {} as never, cfg), undefined);
});

test("待回答 / 未登录 / 冷却 三类需要注意的状态都会被显示", () => {
	// 提示 alt+a：alt+o 在多数终端里是 XON 流控，按键根本到不了 Pi（实测"按了没反应"）。
	// 措辞/范围变更（2026-12-10）：只统计"该人回答"的（owner=user），并给出**问题预览**，
	// 否则人只看到计数、不知道在问什么（要像思考块那样能看见内容）。
	const open = [
		{ owner: "user", question: "要不要删掉这三个历史 run？" },
		{ owner: "user", question: "生产发布时间选哪个" },
	];
	const footer = attentionFooter(state({ questions: { open: () => open } as never }), {} as never, cfg);
	assert.match(String(footer), /\?2 待你回答/);
	assert.match(String(footer), /↳ 要不要删掉这三个历史 run/, "要显示第一条提问的内容");
	// 归 Pi 的问题不进页脚（它自己答，不该打扰人）
	const mine = attentionFooter(
		state({ questions: { open: () => [{ owner: "pi", question: "请 Pi 核对提交 7768dc4" }] } as never }),
		{} as never,
		cfg,
	);
	assert.equal(mine, undefined);
	assert.match(
		attentionFooter(state(), {} as never, { profiles: { codex: { agent: "codex", loginSkipped: true } } } as never)!,
		/未登录/,
	);
	assert.match(attentionFooter(state({ scheduler: { cooling: () => 90_000 } as never }), {} as never, cfg)!, /冷却 2m/);
});

test("运行中标签带传输（决定能不能本轮插话）", () => {
	assert.equal(resolveEffectiveTransport("app-server"), "app-server");
	assert.equal(resolveEffectiveTransport("sdk"), "app-server");
	assert.equal(resolveEffectiveTransport(undefined), "app-server");
	assert.equal(resolveEffectiveTransport(undefined, "qoder"), "sdk-qoder");
	assert.equal(resolveEffectiveTransport("sdk", "qoder"), "sdk-qoder");
	assert.equal(describeTransportCapability(resolveEffectiveTransport()), "常驻 · 可插话 · 热启动");
	assert.equal(describeTransportCapability("sdk-qoder"), "常驻 · 可插话 · 热启动");
});

test("刷新入口把 ctx 交给已注册的渲染：启动/作业终态靠它重画", async () => {
	const { createExtensionState } = await import("../app/state.js");
	const state = createExtensionState();
	const seen: unknown[] = [];
	state.refreshAgentStatus = (ctx) => seen.push(ctx);
	const { refreshAgentRunStatus } = await import("./agent-status.js");
	const fakeCtx = {
		ui: { setStatus: () => {}, setWidget: () => {} },
		cwd: "/repo",
	} as unknown as import("@earendil-works/pi-coding-agent").ExtensionContext;
	state.uiCtx = fakeCtx; // 没有 ctx 时不该重画（也没有地方可画）
	refreshAgentRunStatus(state);
	assert.equal(seen.length, 1);
	refreshAgentRunStatus({ ...state, refreshAgentStatus: undefined } as typeof state);
	assert.equal(seen.length, 1, "没注册渲染时不能抛错");
	// 顺带固定契约：ctx 必须原样传进去（渲染要靠它 setStatus/setWidget）
	state.refreshAgentStatus = (ctx) => seen.push(ctx);
	refreshAgentRunStatus({ ...state, uiCtx: fakeCtx } as unknown as typeof state);
	assert.equal(seen.at(-1), fakeCtx);
});

/**
 * 事件字段契约靠「行为」守住，不靠读源码：qoder 必须解析到自己的档位。
 *
 * 曾经读错字段（Pi 用 `args`，我们读 `input`）→ agent 静默回落成 codex，
 * 页脚把 qoder 任务标成 gpt-6.2-sol；这里锁住解析结果，读错字段会直接红。
 */
test("qoder 解析到自己的档位而不是 codex 的", () => {
	const qoder = describeRunTarget("qoder", undefined, {});
	assert.match(qoder, /^qoder/);
	assert.doesNotMatch(qoder, /gpt-/, "qoder 不该落到 codex 的模型");
});

/**
 * 页脚只回答"要不要你出手"。
 *
 * 现场（用户反馈）：页脚写着 `▶ 1 个任务在跑 · qoder-agent · 常驻 · 可插话 · 热启动`，
 * 而顶部面板同时写着 `agents 1 个在跑` —— 同一件事两处出现，还挤掉了真正需要人处理的信息。
 * 定下的分工：运行态归面板；页脚只留待答 / 待裁决 / 未登录 / 冷却，**没有就清空**。
 */
test("运行中但没人需要出手时，页脚必须为空（运行态归面板）", async () => {
	const { registerAgentStatus } = await import("./agent-status.js");
	const statuses: (string | undefined)[] = [];
	const handlers: ((event: unknown, ctx: unknown) => Promise<void>)[] = [];
	const state = {
		boardRows: new Map([
			[
				"run-1",
				{
					id: "run-1",
					agent: "qoder",
					label: "实现",
					startedAt: Date.now(),
					lastAction: "生成中",
					lastOutputAt: Date.now(),
					tools: 2,
					transport: "app-server",
				},
			],
		]),
		jobs: new Map(),
		delegations: 0,
		costs: {} as never,
		questions: { open: () => [] },
		reset() {},
	} as never;
	const pi = {
		on: (_event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => handlers.push(handler),
	} as never;
	registerAgentStatus(pi, state);
	const ctx = { cwd: "/tmp", ui: { setStatus: (_key: string, value?: string) => statuses.push(value), notify() {}, setWidget() {} } };
	for (const handler of handlers) await handler({}, ctx);
	assert.equal(statuses.at(-1), undefined, `运行中但无需人出手时页脚必须清空，实际 ${JSON.stringify(statuses.at(-1))}`);
});

test("讨论待裁决出现在页脚（决定整场讨论能否收尾）", async () => {
	const { attentionFooter } = await import("./agent-status.js");
	const state = {
		questions: { open: () => [] },
		discussions: new Map([
			["run-1", { runId: "run-1", round: 2, maxRounds: 2, state: "awaiting-decision", agree: 1, total: 2, lines: [] }],
		]),
	} as never;
	const footer = attentionFooter(state);
	assert.match(String(footer), /⚖1 待裁决/);
	// 入口提示是 alt+a：alt+q / ctrl+q 与 Pi 自己的消息队列键位（dequeue / followUp）冲突。
	assert.match(String(footer), /alt\+a/, "要给出终端里真能按到的入口");
	assert.match(String(footer), /\/codex answer/, "没有快捷键习惯的人走命令");
});

test("页脚只在静默过久时提示作业（运行态归 agents 面板，页脚不重复报）", async () => {
	const { attentionFooter } = await import("./agent-status.js");
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const runDir = mkdtempSync(join(tmpdir(), "footer-live-"));
	try {
		const state = {
			jobs: new Map([
				[
					"j1",
					{
						id: "j1",
						label: "修 discuss 的三个缺陷",
						status: "running",
						ownerPid: process.pid,
						startedAt: 1,
						results: [],
						runDirs: [runDir],
					},
				],
			]),
			boardRows: new Map(),
			questions: { open: () => [] },
		} as never;
		// 契约变更（2026-12-13）：页脚不再常显运行态。同文件里"页脚只回答有没有事等人处理"
		// 这条裁决早就写了，但 runningLine 一直没跟上——于是用户在页脚和 agents 面板看到两遍
		// 同一件事（"到底几个在跑"）。健康心跳 = 没有需要人注意的事 = 页脚沉默。
		writeFileSync(join(runDir, "heartbeat.json"), JSON.stringify({ phase: "tool", at: Date.now() - 3000, pid: process.pid }));
		assert.equal(attentionFooter(state), undefined, "健康在跑时页脚不该报运行态");

		// 静默超过看门狗阈值 → 警告文案（人需要知道"该不该管"）
		writeFileSync(join(runDir, "heartbeat.json"), JSON.stringify({ phase: "tool", at: Date.now() - 3600_000, pid: process.pid }));
		const stalled = attentionFooter(state);
		assert.match(stalled ?? "", /⚠ 修 discuss 的三个缺陷 · tool · 静默 60m/);
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
});

test("会话切换后 ctx 失效（stale）不能掀翻进程：渲染抛错只停表", async () => {
	const { registerAgentStatus } = await import("./agent-status.js");
	const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {};
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => {
			handlers[name] = handler;
		},
		registerTool: () => {},
	} as never;
	const state = { jobs: new Map(), boardRows: new Map(), questions: { open: () => [] }, uiCtx: undefined } as never;
	registerAgentStatus(pi, state);
	// 模拟一个已失效的 ctx：setStatus 抛 stale（与 Pi 的实际报错文案一致）
	const staleCtx = {
		ui: {
			setStatus: () => {
				throw new Error("This extension ctx is stale after session replacement or reload");
			},
		},
	};
	await handlers.session_start({}, staleCtx);
	await handlers.tool_execution_start({ toolName: "delegate", toolCallId: "t1", args: { agent: "qoder", task: "x" } }, staleCtx);
	// 关键：抛错被吸收，后续 shutdown 仍能正常执行
	await handlers.session_shutdown({}, staleCtx);
	assert.ok(true, "走到这里说明 stale ctx 没有把异常抛到事件循环");
});

test("页脚不重复报运行态：正常在跑时什么都不显示，静默过久才提示", async () => {
	const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = mkdtempSync(join(tmpdir(), "footer-idle-"));
	try {
		const runDir = join(root, "run-1");
		mkdirSync(runDir, { recursive: true });
		const job = {
			id: "job-1",
			label: "board-awaiting",
			status: "running" as const,
			startedAt: Date.now(),
			results: [],
			runDirs: [runDir],
			ownerPid: process.pid,
		};
		const state = (): never =>
			({
				jobs: new Map([["job-1", job]]),
				questions: { open: () => [] },
				discussions: new Map(),
				boardRows: new Map(),
			}) as never;
		// 心跳很新 → 页脚保持沉默（运行态归 agents 面板）
		writeFileSync(join(runDir, "heartbeat.json"), JSON.stringify({ at: Date.now(), phase: "tool" }));
		assert.equal(attentionFooter(state(), {} as never, cfg), undefined, "正常在跑时页脚不该报运行态");
		// 心跳陈旧 → 这是"需要人看一眼"的情形，页脚必须提示
		writeFileSync(join(runDir, "heartbeat.json"), JSON.stringify({ at: Date.now() - 3_600_000, phase: "tool" }));
		assert.match(attentionFooter(state(), {} as never, cfg)!, /静默/, "静默过久必须提示到页脚");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
