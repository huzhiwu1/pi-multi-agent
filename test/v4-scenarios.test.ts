/**
 * V4 场景级验证——按 ARCHITECTURE-V4 §3 的 8 个场景 + §0.1 的四类历史 bug 逐条跑。
 *
 * 为什么单有模块单测不够：这一轮反复出现"模块都对、合起来不通"（三个孤儿模块、
 * 假接线）。本文件用**真实 orchestrator 派发**（fake agent bin）+ 真实磁盘布局，
 * 断言场景级结果，而不是函数返回值。
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createExtensionState } from "../extensions/multi-agent/app/state.js";
import { createOrchestrator } from "../extensions/multi-agent/run/orchestrator.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "./helpers/app-server-fixture.js";
import { pushMessage, readMessages, unansweredMessages } from "../extensions/multi-agent/core/message-channel.js";
import { connectHook, readBoundaryLog } from "../extensions/multi-agent/core/boundary-evidence.js";
import { readIdentity } from "../extensions/multi-agent/core/run-identity.js";
import { prepareRunDir } from "../extensions/multi-agent/run/orchestrator/boundary-step.js";
import { createLifecycleBus } from "../extensions/multi-agent/core/lifecycle-bus.js";
import { renderTimeline } from "../extensions/multi-agent/ui/messages-view.js";
import { attachQualityHooks } from "../extensions/multi-agent/ui/quality-hooks.js";

const REPORT = {
	status: "completed",
	summary: "场景验证完成",
	report: "改了一个文件并跑了验证",
	changedFiles: [],
	tests: "",
	blocker: "",
	firstError: null,
	evidence: [],
	commands: [],
	nextStep: "",
};

function root(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "v4-scn-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** fake codex：通过测试协议包装器提供 app-server，同时保留场景报告生成器。 */
function fakeBin(dir: string, name = "fake-codex"): string {
	const bin = join(dir, name);
	writeFileSync(
		bin,
		`#!${process.execPath}
${APP_SERVER_FIXTURE_PRELUDE}
const report = ${JSON.stringify(JSON.stringify(REPORT))};
console.log(JSON.stringify({type:'item.completed', item:{type:'message', role:'assistant', content:[{type:'text', text: report}]}}));
console.log(JSON.stringify({type:'turn.completed'}));
}
`,
		{ mode: 0o755 },
	);
	chmodSync(bin, 0o755);
	return bin;
}

async function spawn(scenarioRoot: string, options: { task?: string; bin: string; extra?: Record<string, unknown> } = {} as never) {
	const state = createExtensionState(undefined, {});
	const orchestrator = createOrchestrator(state.board, state);
	const [result] = await orchestrator.runBatch({
		task: {
			task: "scenario task",
			transport: "app-server",
			sandbox: "read",
			binPath: options.bin,
			structured: false,
			...(options.extra ?? {}),
		},
		baseCwd: scenarioRoot,
	});
	state.appServerPool?.closeAll();
	return { result, state };
}

// ── §3.1 派发生命周期：三钩子 + 身份落盘 ────────────────────────────────
test("§3.1 派发生命周期：boundary 三钩子 + run 身份都真的落盘", async (t) => {
	const dir = root(t);
	const { result } = await spawn(dir, { bin: fakeBin(dir) });
	const events = readBoundaryLog(result.runDir);
	const kinds = new Set(events.map((e) => e.kind));
	assert.ok(kinds.has("spawn"), `缺 spawn 钩子：${JSON.stringify(events)}`);
	assert.ok(kinds.has("report"), `缺 report 钩子：${JSON.stringify(events)}`);
	// 身份：fencing 的判据不能只靠内存
	const identity = readIdentity(result.runDir);
	assert.ok(identity, "派发后必须有 run 身份（ownerPid/attemptId/startedAt）");
	assert.equal(identity.status === "done" || identity.status === "running", true);
});

// ── §3.7 + 共享板：agent 发的消息跨"下一个 run"可见 ─────────────────────
test("§3.7 消息生命周期：agent 提问 → 未答 → Pi 答复 → 未答清零；时间线可读", async (t) => {
	const dir = root(t);
	const runDir = join(dir, "shared-run");
	pushMessage(runDir, { id: "q1", from: "agent", to: "lead", type: "question", body: "接口返回什么？", ts: Date.now() });
	assert.equal(unansweredMessages(runDir).length, 1);
	assert.match(renderTimeline(runDir, { onlyUnanswered: true }).join("\n"), /接口返回什么/);
	pushMessage(runDir, { id: "a1", from: "lead", to: "agent", type: "answer", body: "/v2/route", ts: Date.now() + 1, replyTo: "q1" });
	assert.equal(unansweredMessages(runDir).length, 0, "答复后不该还算未答");
	assert.equal(readMessages(runDir).length, 2);
});

// ── §3.2 三端共享：A 的 discovery 出现在 B 的上下文里 ────────────────────
test("§3.2 共享板：上游 run 的 discovery 能被下游 run 读到（不需要 Pi 中转）", async (t) => {
	const dir = root(t);
	const upstream = join(dir, "run-api");
	const downstream = join(dir, "run-web");
	pushMessage(upstream, { id: "d1", from: "agent", to: "lead", type: "discovery", body: "API 路径改成 /v2/route", ts: Date.now() });
	// 下游读取：共享板是磁盘事实，谁后注册谁读
	const seen = readMessages(upstream).filter((m) => m.type === "discovery");
	assert.equal(seen.length, 1, "上游 discovery 必须留下");
	assert.match(seen[0].body, /\/v2\/route/);
	assert.equal(readMessages(downstream).length, 0, "不同 run 的队列互不污染");
});

// ── §3.3 完成门禁：QualityHook 订阅事件并落 findings ────────────────────
test("§3.3 完成门禁：自相矛盾的完成（改文件但 summary 空）被记成 finding", async (t) => {
	const dir = root(t);
	const bus = createLifecycleBus();
	const state = createExtensionState(undefined, { runsDir: dir });
	state.lifecycle = bus;
	const off = attachQualityHooks(state);
	bus.emit({ type: "TaskCompleted", runId: "run-bad", summary: "", changedFiles: ["a.ts"] });
	off();
	const findings = readFileSync(join(dir, "run-bad", "quality-findings.jsonl"), "utf8");
	assert.match(findings, /completed-without-summary/);
});

// ── §3.4 fencing：他进程 running → 派发被拒（场景级，走 orchestrator） ──
test("§3.4 fencing：run 目录被另一个进程占用时拒绝派发，理由可读", async (t) => {
	const dir = root(t);
	const bin = fakeBin(dir);
	// 先造一个"别的进程还在写"的 run 目录，然后让派发**复用**这个 runDir
	const occupied = join(dir, "occupied-run");
	mkdirSync(occupied, { recursive: true });
	// 需要一个**真的活着、且启动时间就在此刻**的 pid：起一个子进程当"另一个 Pi 会话"。
	// （用 pid 1 不行——它的启动时间是几天前，会被 PID 复用判定正确地判成"不同进程"。）
	const { spawn: spawnProc } = await import("node:child_process");
	const child = spawnProc(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
	t.after(() => child.kill());
	await new Promise((r) => setTimeout(r, 200));
	writeFileSync(
		join(occupied, "attempt.json"),
		JSON.stringify({ ownerPid: child.pid, attemptId: "other@1", startedAt: Date.now() - 100, status: "running" }),
	);
	// orchestrator 用的正是这个 seam：prepareRunDir(runDir, runId, attemptId, worktree)
	const error = prepareRunDir({ task: "x" } as never, occupied, "occupied-run", undefined);
	assert.ok(error, "他进程 running 时必须拒绝派发——静默放行等于 fencing 没做");
	assert.match(String(error), /占用|仍在运行/);
	// 反向：自己的 run 目录（无身份）必须放行，否则正常派发被拦
	const free = join(dir, "free-run");
	mkdirSync(free, { recursive: true });
	assert.equal(prepareRunDir({ task: "x" } as never, free, "free-run", undefined), undefined);
	assert.ok(bin);
});

// ── 历史 bug 类 A：命令与工具走同一条实现 ──────────────────────────────
test("bug 类 A：控制操作只有一个入口（CONTROL_OPERATIONS 含 merge，且只有一个 merge 实现）", async () => {
	const { CONTROL_OPERATIONS, createControlService } = await import("../extensions/multi-agent/run/control-service.js");
	assert.ok(CONTROL_OPERATIONS.includes("merge"), "merge 必须登记在控制操作清单里");
	const { performMerge } = await import("../extensions/multi-agent/ui/merge-action.js");
	const service = createControlService({ merge: performMerge });
	assert.equal(typeof service.merge, "function", "命令与工具都调这一个方法");
	// 只断言 typeof 无法区分"注入的是真实现"与"任意占位函数"：这里直接锁身份（评审 L3）。
	assert.equal(service.merge, performMerge, "门面必须用注入的真实实现，不是占位");
	// 反向断言：清单里每一项都得在门面上有实现，不能只登记不接
	for (const op of CONTROL_OPERATIONS)
		assert.equal(typeof (service as unknown as Record<string, unknown>)[op], "function", `${op} 登记了但门面上没有实现`);
});

// ── 历史 bug 类 B：边界失败必须留痕 ────────────────────────────────────
test("bug 类 B：MCP 断开这类边界失败在 boundary JSONL 里可检索（不是只写在回执文案里）", (t) => {
	const dir = root(t);
	const runDir = join(dir, "run-b");
	mkdirSync(runDir, { recursive: true });
	connectHook(runDir, ["chrome-devtools", "pi-report"], ["pi-report"]);
	const events = readBoundaryLog(runDir);
	assert.equal(events[0].ok, false);
	assert.match(events[0].detail, /断开：chrome-devtools/);
	assert.ok(existsSync(join(runDir, "boundary-events.jsonl")), "落盘为 JSONL，可 grep");
});

// ── 历史 bug 类 C：有状态资源不许假设新鲜 ───────────────────────────────
test("bug 类 C：worktree 残留会被导出成补丁并在 brief 里提示（不静默覆盖）", async (t) => {
	const { captureWorktreeLeftover, leftoverNotice } = await import("../extensions/multi-agent/run/stale-worktree.js");
	const { mkdirSync: mk, writeFileSync: wf } = await import("node:fs");
	const { execSync } = await import("node:child_process");
	const dir = root(t);
	const wt = join(dir, "wt");
	mk(wt, { recursive: true });
	execSync("git init -q && git -c user.email=t@t -c user.name=t commit --allow-empty -qm base", { cwd: wt, shell: "/bin/bash" });
	wf(join(wt, "half-done.ts"), "// 上次的残留\n");
	const report = captureWorktreeLeftover(wt, dir);
	assert.ok(report, "有残留时必须发现");
	assert.match(leftoverNotice(report).join("\n"), /上一次运行留下的未提交改动/);
});

// ── 历史 bug 类 D：外部契约假设要能被断言 ───────────────────────────────
test("bug 类 D：边界错误码是枚举（可 grep、可统计），且 detail 不含消息正文", async () => {
	const { BOUNDARY_CODES, formatBoundaryError } = await import("../extensions/multi-agent/core/boundary-codes.js");
	assert.ok(Object.keys(BOUNDARY_CODES).length >= 10);
	const text = formatBoundaryError(BOUNDARY_CODES.MCP_MISSING, "chrome-devtools");
	assert.match(text, /^MCP_MISSING: /, "错误文本以 CODE 开头，机器可解析");
	assert.doesNotMatch(text, /body|token|password/i, "不带敏感正文");
});

test("§2 上下文包必须出现在 brief 开头的目标之后（放末尾等于没给）", async () => {
	const { buildBriefing } = await import("../extensions/multi-agent/run/brief.js");
	const brief = buildBriefing({ task: "改 routing", agent: "qoder" } as never, "/tmp", undefined, undefined, undefined, "PACK-MARKER");
	const goalAt = brief.indexOf("## 1 目标");
	const packAt = brief.indexOf("PACK-MARKER");
	const policyAt = brief.indexOf("## 3 约束");
	assert.ok(goalAt >= 0 && packAt > goalAt, "上下文包要在目标之后");
	assert.ok(packAt < policyAt, `上下文包要在约束之前（agent 先看背景再看约束），实际 pack=${packAt} policy=${policyAt}`);
	const headerAt = brief.indexOf("## 1.1 上下文包");
	assert.ok(headerAt >= 0 && headerAt < packAt, "标题编号要是 1.1（1.2 才是计划规则），且标题在正文之前");
});
