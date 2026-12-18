/**
 * 回归：默认配置下提问通道不能因为"编排真相层默认关"而整轮报废。
 *
 * 现场（2026-12-14 ~ 12-18，20 个 run）：`questions` 默认 true，但 2b3d379 之后提问账本只存在于
 * 编排日志；`ensureOrchestrationPort` 在 `orchestrationEnabled === false` 时直接返回 false，
 * 于是任何 blocked/partial 报告都变成 `question persistence failed: Error: orchestration port unavailable`
 * → finish 把 run 判 failed（mxt92l95 / mxt31w1o / mxt02f5e …）。
 *
 * 契约（PLAN-B2 blocker #1 的落地口径）：
 * 1. 没配置过编排（无 env / 无 enabled 标记）的会话启动时不打开端口（零副作用）；
 * 2. 第一次真要写提问时按需打开并落盘（run→awaiting），且把启用标记持久化，重启后能 hydrate 出待答；
 * 3. 反向断言：显式关（PI_MULTI_AGENT_ORCHESTRATION=0）不许被按需打开绕过，仍走失败收尾。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createExtensionState } from "../../extensions/multi-agent/app/state.js";
import { disableOrchestration, enableOrchestration } from "../../extensions/multi-agent/orchestration/enable.js";
import { orchestrationEnabled, orchestrationStorageRoot } from "../../extensions/multi-agent/orchestration/paths.js";
import type { RunResult, SpawnArgs } from "../../extensions/multi-agent/core/types.js";

const THREAD = "22222222-2222-4222-8222-222222222222";
const BLOCKED_REPORT = JSON.stringify({
	status: "blocked",
	blocker: "选择哪个方案？",
	nextStep: "按选中的方案继续",
	summary: "需要人工决定",
	report: "证据：两条路各有代价。",
});

interface Env {
	readonly agentDir: string;
	readonly runsDir: string;
	readonly storageRoot: string;
}

function withIsolatedEnv(t: TestContext, extra: Record<string, string | undefined> = {}): Env {
	const root = mkdtempSync(join(tmpdir(), "question-on-demand-"));
	const agentDir = join(root, "agent");
	const runsDir = join(root, "runs");
	const storageRoot = join(root, "storage");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(runsDir, { recursive: true });
	const before = new Map<string, string | undefined>();
	const setEnv = (key: string, value: string | undefined) => {
		if (!before.has(key)) before.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	setEnv("PI_AGENT_DIR", agentDir);
	setEnv("PI_MULTI_AGENT_ORCHESTRATION_DIR", storageRoot);
	setEnv("PI_MULTI_AGENT_ORCHESTRATION", undefined);
	setEnv("PI_CODEX_QUESTIONS", undefined);
	for (const [key, value] of Object.entries(extra)) setEnv(key, value);
	t.after(() => {
		for (const [key, value] of before) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	return { agentDir, runsDir, storageRoot };
}

function blockedResult(id = "run-blocked", runsDir = ""): RunResult {
	const runDir = join(runsDir, id);
	return {
		id,
		runDir,
		status: "completed",
		threadId: THREAD,
		lastMessage: BLOCKED_REPORT,
		commands: [],
	} as unknown as RunResult;
}

function args(cwd: string): SpawnArgs {
	return { agent: "codex", cwd, questionTask: { task: "原任务", cwd } } as SpawnArgs;
}

function plantIdentity(runDir: string) {
	mkdirSync(runDir, { recursive: true });
	writeFileSync(
		join(runDir, "attempt.json"),
		JSON.stringify({ ownerPid: process.pid, attemptId: "run-blocked@1", startedAt: Date.now(), status: "done", threadId: THREAD }),
	);
}

test("默认关 + 提问默认开：启动零副作用，第一次写提问按需打开并落盘（run→awaiting）", async (t) => {
	const env = withIsolatedEnv(t);
	const state = createExtensionState(undefined, { runsDir: env.runsDir });
	t.after(async () => {
		await state.orchestration?.close().catch(() => undefined);
	});
	await state.questions!.ready();
	assert.equal(Boolean(state.orchestration), false, "默认关的会话启动时不该打开端口（也不能写盘）");
	assert.equal(existsSync(env.storageRoot), false, "没提过问就没有编排存储根");
	assert.equal(existsSync(join(env.agentDir, "orchestration")), false, "没提过问就没有 enabled 标记/基线");

	const result = blockedResult("run-blocked", env.runsDir);
	plantIdentity(result.runDir!);
	await state.questions!.finish(result, args(env.runsDir));

	assert.equal(result.status, "awaiting", `默认配置下提问必须进 awaiting，实际：${result.error ?? result.status}`);
	assert.equal(result.bridgeError, undefined);
	assert.ok(result.questionId, "必须生成 questionId");
	const port = state.orchestration;
	assert.ok(port, "写提问时必须按需打开编排端口");
	assert.equal(orchestrationEnabled({ PI_AGENT_DIR: env.agentDir }), true, "按需打开后启用标记必须持久化");
	const folded = await port.journalQuestions();
	assert.equal(folded.status, "ok");
	assert.equal(folded.status === "ok" ? folded.questions[0]?.prompt : undefined, "选择哪个方案？");
	assert.equal(state.questions!.open()[0]?.questionId, result.questionId);

	// 重启：启用标记已落盘 → 新会话启动即 hydrate 出待答（否则 /codex answer 会找不到题）
	await port.close();
	const restarted = createExtensionState(undefined, { runsDir: env.runsDir });
	t.after(async () => {
		await restarted.orchestration?.close().catch(() => undefined);
	});
	await restarted.questions!.ready();
	assert.ok(restarted.orchestration, "有启用标记的新会话应在 hydration 时接上端口");
	assert.equal(restarted.questions!.open()[0]?.questionId, result.questionId, "重启后必须还能看到这条待答");
});

test("反向断言：显式关（PI_MULTI_AGENT_ORCHESTRATION=0）不被按需打开绕过，仍失败收尾", async (t) => {
	const env = withIsolatedEnv(t, { PI_MULTI_AGENT_ORCHESTRATION: "0" });
	const state = createExtensionState(undefined, { runsDir: env.runsDir });
	t.after(async () => {
		await state.orchestration?.close().catch(() => undefined);
	});
	const result = blockedResult("run-explicit-off", env.runsDir);
	plantIdentity(result.runDir!);
	await state.questions!.finish(result, args(env.runsDir));
	assert.equal(result.status, "failed");
	assert.match(result.bridgeError ?? "", /question persistence failed/);
	assert.match(result.bridgeError ?? "", /显式关闭/);
	assert.equal(Boolean(state.orchestration), false, "显式关不许被按需路径打开");
	assert.equal(existsSync(env.storageRoot), false, "显式关不许写编排存储");
});

test("运行时 /codex orchestration off 之后提问仍失败收尾（显式关不被绕过）", async (t) => {
	const env = withIsolatedEnv(t);
	const state = createExtensionState(undefined, { runsDir: env.runsDir });
	t.after(async () => {
		await state.orchestration?.close().catch(() => undefined);
	});
	await state.questions!.ready();
	const on = await enableOrchestration(state, env.runsDir);
	assert.equal(on.ok, true, on.message);
	assert.ok(state.orchestration, "先真正打开端口，才能验证 off 会把它关掉");
	const off = await disableOrchestration(state);
	assert.equal(off.ok, true, off.message);
	assert.equal(Boolean(state.orchestration), false, "off 必须真的关掉端口");
	const result = blockedResult("run-runtime-off", env.runsDir);
	plantIdentity(result.runDir!);
	await state.questions!.finish(result, args(env.runsDir));
	assert.equal(result.status, "failed");
	assert.match(result.bridgeError ?? "", /question persistence failed/);
	assert.match(result.bridgeError ?? "", /显式关闭/);
	assert.equal(Boolean(state.orchestration), false, "off 之后提问写端不得把端口按需打开");
});

test("会话 cwd ≠ 进程 cwd：按需打开必须用会话 cwd 定存储根（否则下一会话答不到题）", async (t) => {
	const env = withIsolatedEnv(t, { PI_MULTI_AGENT_ORCHESTRATION_DIR: undefined });
	const sessionCwd = join(env.runsDir, "session-repo");
	mkdirSync(sessionCwd, { recursive: true });
	const state = createExtensionState(undefined, { runsDir: env.runsDir });
	t.after(async () => {
		await state.orchestration?.close().catch(() => undefined);
	});
	state.uiCtx = { cwd: sessionCwd } as never;
	await state.questions!.ready();
	const result = blockedResult("run-other-cwd", env.runsDir);
	plantIdentity(result.runDir!);
	await state.questions!.finish(result, args(env.runsDir));
	assert.equal(result.status, "awaiting", `expected awaiting, got ${result.error ?? result.status}`);
	assert.equal(state.orchestrationCwd, sessionCwd, "存储根必须按 session cwd（uiCtx.cwd）算，不是 process.cwd()");
	assert.equal(existsSync(orchestrationStorageRoot(sessionCwd)), true, "编排存储必须落在会话 cwd 对应的根下");
});

test("按需打开只发生一次：questions.finish 与已启用标记读的是同一份配置", async (t) => {
	const env = withIsolatedEnv(t, { PI_MULTI_AGENT_ORCHESTRATION: "1" });
	const state = createExtensionState(undefined, { runsDir: env.runsDir });
	t.after(async () => {
		await state.orchestration?.close().catch(() => undefined);
	});
	await state.questions!.ready();
	assert.ok(state.orchestration, "显式开时 hydration 就应接上端口");
	// 再写一次仍走同一端口（不换实例/不二次打开）
	const before = state.orchestration;
	const result = blockedResult("run-enabled", env.runsDir);
	plantIdentity(result.runDir!);
	await state.questions!.finish(result, args(env.runsDir));
	assert.equal(result.status, "awaiting");
	assert.equal(state.orchestration, before);
	assert.equal(readFileSync(join(env.agentDir, "orchestration", "enabled"), "utf8").trim(), "1");
});
