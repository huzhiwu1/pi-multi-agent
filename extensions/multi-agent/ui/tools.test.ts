import assert from "node:assert/strict";
import { test } from "node:test";
import { createExtensionState } from "../app/state.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_CARDS_PER_BATCH } from "./run-card.js";
import type { RunResult } from "../core/types.js";

/**
 * delegate 入口的参数契约。
 *
 * tools.ts 是**所有派发的唯一入口**（18KB，之前零测试引用）：参数互斥、续跑、
 * 边界拒绝都在这里。这些分支错了不会报错，只会安静地派错东西——所以必须有测试。
 */
const importTools = async () => {
	try {
		return await import("./tools.js");
	} catch {
		return undefined;
	}
};

test("delegate 工具已注册且带 prompt 指引（规则只写一次）", async (t) => {
	const mod = await importTools();
	if (!mod) return t.skip("需要 Pi 的 typebox");
	const { delegateDefinition } = await import("./delegate-schema.js");
	const def = delegateDefinition();
	assert.equal(def.name, "delegate");
	// 判据只在 section 里写一次；工具描述不该重复规则（实测重复会导致模型照抄两份）
	assert.doesNotMatch(def.description, /≥3 个文件|3 个以上文件/, "判据不该写在工具描述里");
	assert.ok(Array.isArray(def.promptGuidelines) && def.promptGuidelines.length > 0);
});

test("任务描违参数互斥：task / tasks / chain / resumeRun 只能给一个", async (t) => {
	const mod = await importTools();
	if (!mod) return t.skip("需要 Pi 的 typebox");
	// 直接验证 schema 层：四个入口都是可选，互斥由 execute 里的 lint 判定。
	const params = (await import("./delegate-schema.js")).delegateDefinition().parameters as {
		properties: Record<string, unknown>;
	};
	for (const key of ["task", "tasks", "chain", "resumeRun"]) assert.ok(key in params.properties, `${key} 必须在 schema 里`);
});

test("形态互斥错误要说清冲突并给可执行动作（不列 agent 清单）", async () => {
	const { registerTools } = await import("./tools.js");
	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text?: string }[] }> }>();
	registerTools(
		{ registerTool: (def: never) => tools.set((def as { name: string }).name, def as never) } as never,
		createExtensionState(),
	);
	const tool = tools.get("delegate")!;
	const out = await tool.execute("1", { task: "a", tasks: [{ task: "b" }] } as never, undefined, undefined, {
		cwd: process.cwd(),
	} as never);
	const text = out.content[0]?.text ?? "";
	assert.match(text, /只能给一个/, "第一行说清冲突");
	assert.match(text, /怎么改：/, "第二行必须给可执行动作");
	assert.match(text, /tasks:/, "要指出正确的写法");
	assert.doesNotMatch(text, /可用 profile|可用 agent/, "不要答非所问地列 agent 清单");
});

/**
 * 派发即插卡：卡片的契约是「一次派发至少有一张会跟着跑的卡，但不能把对话刷满」。
 *
 * 这四条用 stub 注入（runBatch 替身 + appendEntry 桩）走完整条 execute 链路
 * （准入 → 预检 → onStarted），**不真起外部 agent**：插卡是 UI 行为，
 * 真 spawn 只会让用例变慢、变脆，还挡住"插卡失败不影响派发"这类断言。
 */
const CARD_RUN = { runId: "run-card-1", runDir: "/tmp/pma-card-1" };

function fakeResult(run: { runId: string; runDir: string }): RunResult {
	return {
		id: run.runId,
		name: "插卡",
		status: "completed",
		exitCode: 0,
		durationMs: 1,
		usage: { input: 1, cached: 0, output: 1, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: "ok",
		runDir: run.runDir,
		truncated: false,
		agent: "qoder",
	};
}

/** runBatch 替身：逐个触发 onStarted（真实编排也只在第一次真正起进程时触发一次）。 */
function stubRunBatch(runs: { runId: string; runDir: string }[]) {
	return async (opts: { onStarted?: (run: { runId: string; runDir: string }) => void }) => {
		for (const run of runs) opts.onStarted?.(run);
		return runs.map(fakeResult);
	};
}

/** 环境变量按用例恢复：开启与关闭都要能被下一轮看到，不能留在进程里。 */
function useEnv(t: { after: (fn: () => void) => void }, key: string, value: string | undefined) {
	const previous = process.env[key];
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
	t.after(() => {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	});
}

interface DispatchOut {
	content: { text?: string }[];
	details: { results: unknown[] };
}

async function runDispatch(
	t: { after: (fn: () => void) => void },
	runs: { runId: string; runDir: string }[],
	appendEntry: (customType: string, data?: unknown) => void,
): Promise<DispatchOut> {
	// 前台通道只对自动化测试开放（生产一律后台），这里显式打开：否则派发会去起后台作业。
	useEnv(t, "PI_ALLOW_FOREGROUND", "1");
	const { createDelegateExecutor } = await import("./tools.js");
	const { createExtensionState } = await import("../app/state.js");
	const execute = createDelegateExecutor({ appendEntry } as never, createExtensionState(), stubRunBatch(runs) as never);
	const out = await execute(
		"card-call",
		{
			task: "把 ui/board-command.ts 的失败行改成写出终态名，并补一条锁住该契约的用例（这段描述只为让最短任务长度守卫放行）",
			agent: "qoder", // codex 分支会在派发前探测额度（真起一次 CLI），本用例不需要那条路径
			force: true, // 本用例验证的是插卡，不是准入：跳过最短任务/重复名守卫
			detach: false, // 配合 PI_ALLOW_FOREGROUND=1 走同步通道
			detail: "full",
			allowNonGit: true,
		} as never,
		undefined,
		undefined,
		{ cwd: process.cwd() } as never,
	);
	return out as unknown as DispatchOut;
}

test("派发即插卡：一次派发插一张 agent-run，data 带 runId/runDir", async (t) => {
	const entries: { customType: string; data?: unknown }[] = [];
	const out = await runDispatch(t, [CARD_RUN], (customType, data) => entries.push({ customType, data }));
	assert.equal(out.details.results.length, 1, "派发本身要照旧返回结果");
	assert.equal(entries.length, 1, "一次派发只插一张卡（不能一条派发插两张）");
	assert.equal(entries[0].customType, "agent-run", "渲染器按 customType 认卡片");
	assert.deepEqual(entries[0].data, { runId: CARD_RUN.runId, runDir: CARD_RUN.runDir }, "卡片必须知道自己在跟哪个 run");
});

test(`自动插卡有上限：一批 ${AUTO_CARDS_PER_BATCH + 3} 个 run 只插 AUTO_CARDS_PER_BATCH 张`, async (t) => {
	const runs = Array.from({ length: AUTO_CARDS_PER_BATCH + 3 }, (_, index) => ({
		runId: `run-card-${index}`,
		runDir: `/tmp/pma-card-${index}`,
	}));
	const entries: { customType: string; data?: unknown }[] = [];
	await runDispatch(t, runs, (customType, data) => entries.push({ customType, data }));
	// 上限本身不写死：从 run-card 取值，改上限时这条用例跟着改判据，不会变成"永远的绿灯"
	assert.equal(entries.length, AUTO_CARDS_PER_BATCH, "超出的卡不塞进对话（用 alt+w 跟随 / /codex card 手动补）");
	assert.equal(new Set(entries.map((entry) => (entry.data as { runId: string }).runId)).size, entries.length, "同一 run 不重复插");
});

test("PI_CODEX_CARDS=0：一张卡也不插，派发照旧成功", async (t) => {
	useEnv(t, "PI_CODEX_CARDS", "0");
	const entries: { customType: string; data?: unknown }[] = [];
	const out = await runDispatch(t, [CARD_RUN], (customType, data) => entries.push({ customType, data }));
	assert.equal(entries.length, 0, "开关关掉就不该再往对话里塞条目");
	assert.equal(out.details.results.length, 1, "关掉卡片不能影响派发本身");
});

test("插卡失败不影响派发：appendEntry 抛错时照旧返回结果", async (t) => {
	let calls = 0;
	const out = await runDispatch(t, [CARD_RUN], () => {
		calls += 1;
		throw new Error("no TUI");
	});
	assert.equal(calls, 1, "要真的走到插卡这一步，否则这条用例什么都没验");
	assert.equal(out.details.results.length, 1, "UI 挂掉不能让派发失败");
	assert.ok((out.content[0]?.text ?? "").length > 0, "回执照旧要有正文");
});

/**
 * 审批闸门必须从**工具入口**就生效（2026-12-14 真机踩到两次）。
 *
 * 前两次都是"函数对了、接线错了"：第一次按 `spec.resume` 查目录（那是 threadId），
 * 第二次 `resume` 字段在 `ui/tools.ts` 的白名单对象里被漏掉 → 闸门永远收不到来源目录。
 * 所以这条用例从 `createDelegateExecutor` 进，断言"根本没派发"。
 */
test("续跑一个计划未批准的 run：预检当场拒绝，且不建后台作业", async (t) => {
	const { RUNS_DIR } = await import("../core/config.js");
	const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
	const runId = `gate-${mkdtempSync(join(tmpdir(), "g-")).split("/").pop()}`;
	const runDir = join(RUNS_DIR, runId);
	mkdirSync(runDir, { recursive: true });
	t.after(() => rmSync(runDir, { recursive: true, force: true }));
	writeFileSync(
		join(runDir, "attempt.json"),
		JSON.stringify({
			ownerPid: process.pid,
			attemptId: `${runId}@1-1`,
			startedAt: Date.now(),
			status: "done",
			threadId: "thread-gate",
		}),
	);
	writeFileSync(join(runDir, "plan.json"), JSON.stringify({ state: "awaitingApproval", plan: "p", revisions: 0, updatedAt: Date.now() }));

	useEnv(t, "PI_ALLOW_FOREGROUND", "1");
	const { createDelegateExecutor } = await import("./tools.js");
	const { createExtensionState } = await import("../app/state.js");
	const seen: unknown[] = [];
	const runBatch = async (opts: unknown) => {
		seen.push(opts);
		return [];
	};
	const execute = createDelegateExecutor({ appendEntry: () => {} } as never, createExtensionState(), runBatch as never);
	const out = (await execute(
		"gate-call",
		{
			task: "直接实现这个计划（描述长度只为让最短任务守卫放行）",
			resumeRun: runId,
			force: true,
			detach: false,
			allowNonGit: true,
		} as never,
		undefined,
		undefined,
		{ cwd: process.cwd() } as never,
	)) as unknown as { isError?: boolean; content: { text?: string }[] };

	assert.equal(out.isError, true, "未批准的计划不许开工");
	assert.match(String(out.content[0]?.text), /还没批准/, "拒绝原因要当场返回（不是只写进 job 文件）");
	assert.match(String(out.content[0]?.text), /codex_plan/, "要给下一步的确切调用");
	assert.equal(seen.length, 0, "被拒时不许建作业/派发");

	// 同条件 planOnly：放行（修订走的就是这条路）——此时必须真的走到派发
	const relaxed = (await execute(
		"gate-call-2",
		{
			task: "按意见改计划（描述长度只为让最短任务守卫放行）",
			resumeRun: runId,
			plan: true,
			force: true,
			detach: false,
			allowNonGit: true,
		} as never,
		undefined,
		undefined,
		{ cwd: process.cwd() } as never,
	)) as unknown as { isError?: boolean };
	assert.notEqual(relaxed.isError, true, "planOnly 的修订必须放行");
	assert.equal(seen.length, 1, "放行后应走到派发");
});
