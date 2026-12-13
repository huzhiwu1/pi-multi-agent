/**
 * 判活三态的**穷举**用例。
 *
 * 为什么值得穷举：这个结论直接决定"要不要 rm 目录"，而且出错不可逆。
 * 3 条真源 × 缺省组合只有有限几种，全部列出来比"顺手造两条"可靠得多。
 * 反向断言最重要的一条：**unknown 不许被当成死**（否则 Pi 一次 kill -9 就删掉别人的活）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeLiveness } from "./run-liveness.js";

const alive = (pid?: number) => pid === 4242;
const dead = () => false;

test("规则 1：attempt 说在跑 + owner 活着 → alive", () => {
	assert.deepEqual(judgeLiveness({ attempt: { status: "running", ownerPid: 4242 } }, alive).state, "alive");
});

test("规则 2/3：owner 死了但作业还在跑 → alive（子 CLI 可能活着）", () => {
	const verdict = judgeLiveness({ attempt: { status: "running", ownerPid: 1 }, job: { status: "running", ownerPid: 4242 } }, alive);
	assert.equal(verdict.state, "alive");
	assert.match(verdict.reason, /job/);
});

test("规则 4：别的进程有在场标记 → alive", () => {
	assert.equal(judgeLiveness({ presence: true }, dead).state, "alive");
});

test("规则 5：日志已 settle → terminal（终态是事实）", () => {
	assert.equal(judgeLiveness({ journal: { phase: "settled" } }, dead).state, "terminal");
});

test("规则 6：attempt 说 done → terminal", () => {
	assert.equal(judgeLiveness({ attempt: { status: "done" } }, dead).state, "terminal");
});

test("反向：什么都没说 → unknown，**绝不是 terminal**", () => {
	const verdict = judgeLiveness({}, dead);
	assert.equal(verdict.state, "unknown");
	assert.notEqual(verdict.state, "terminal", "unknown 被判死会导致清理误删活 run");
});

test("反向：owner 死了但 attempt 仍 running、也无作业证据 → unknown（不许直接判死）", () => {
	assert.equal(judgeLiveness({ attempt: { status: "running", ownerPid: 1 } }, dead).state, "unknown");
});

test("反向：进程探测返回 undefined（身份不可验证）按没有证据处理", () => {
	const unknownAlive = () => undefined;
	assert.equal(judgeLiveness({ attempt: { status: "running", ownerPid: 7 } }, unknownAlive).state, "unknown");
});

test("异机记录：本机 pid 恰好撞上也不许判活（PID 跨机复用）", async () => {
	// 现场（评审 B 指出）：A 机 attempt.ownerPid=1234 死后目录随 NFS 到 B 机，
	// B 机恰好有 1234 号进程 → 规则 1 判 alive → 永远不清理、UI 永远显示在跑。
	const { judgeLiveness } = await import("./run-liveness.js");
	const verdict = judgeLiveness(
		{ hostname: "machine-a", host: "machine-b", attempt: { status: "running", ownerPid: 4242 } } as never,
		() => true,
	);
	assert.notEqual(verdict.state, "alive", "异机 pid 不能当证据");
	assert.equal(verdict.state, "unknown", "既没证据说它活，也没证据说它完");
});

test("同机记录仍然照常判活（不能因为有 host 闸就把本机也否了）", async () => {
	const { judgeLiveness } = await import("./run-liveness.js");
	const verdict = judgeLiveness(
		{ hostname: "machine-a", host: "machine-a", attempt: { status: "running", ownerPid: 4242 } } as never,
		() => true,
	);
	assert.equal(verdict.state, "alive");
});

test("重派后不许判 terminal（settled 是粘性的，F1 的可达删除路径）", async () => {
	// 时序：t0 settle 成 failed → t1 resume（intent 计数 +1，phase 仍 settled）→
	// t2 Pi 被 kill -9、子 CLI 还活 → 判据 1/3/4 都落空，若只看 phase 就判 terminal → 被清理删掉。
	const { judgeLiveness } = await import("./run-liveness.js");
	const verdict = judgeLiveness({ journal: { phase: "settled", intents: 2, settlings: 1 } } as never, () => false);
	assert.notEqual(verdict.state, "terminal", "结算之后又开了一轮 = 还有活着的尝试");
	// 反向：没有新一轮时，settled 就是终态
	const settled = judgeLiveness({ journal: { phase: "settled", intents: 1, settlings: 1 } } as never, () => false);
	assert.equal(settled.state, "terminal");
});

test("子 CLI 还活着 → alive（Pi 死了但孩子还在跑，F2 补的数据源）", async () => {
	const { judgeLiveness } = await import("./run-liveness.js");
	const verdict = judgeLiveness({ journal: { phase: "settled", intents: 1, settlings: 1, launchedPid: 4242 } } as never, () => true);
	assert.equal(verdict.state, "alive");
	assert.match(verdict.reason, /child/);
});

test("一条坏链不许抹掉全部历史（部分折叠）", async () => {
	const { foldJournalPartial } = await import("../orchestration/journal.js");
	const fact = (runId: string, seq: number, prevSeq: number | null) => ({
		kind: "orchestration.dispatch",
		data: { runId, kind: "settled", seq, prevSeq, at: 1, status: "done", agent: "codex", name: runId },
	});
	const entries = [
		fact("good-1", 1, null),
		fact("good-2", 1, null),
		// 坏链：seq 跳号（prevSeq 对不上）
		fact("broken", 3, 1),
	] as never;
	const { runs, brokenRunIds } = foldJournalPartial(entries);
	assert.deepEqual(runs.map((run) => run.runId).sort(), ["good-1", "good-2"], "好的 run 必须照常返回");
	assert.deepEqual(brokenRunIds, ["broken"], "坏的单独报出来，供 UI 明示");
	// 反向：全好时不许误报
	const clean = foldJournalPartial([fact("only", 1, null)] as never);
	assert.deepEqual(clean.brokenRunIds, []);
	assert.equal(clean.runs.length, 1);
});

test("IO 适配层把 journal 的 intents/settlings/launchedPid 全量传给判据（F1/F2 数据源不许丢）", async (t) => {
	const { readLiveness } = await import("./run-liveness.js");
	const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = mkdtempSync(join(tmpdir(), "liveness-adapter-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const runDir = join(root, "run-adapter");
	mkdirSync(runDir); // 不写 attempt.json：让结论只能来自 journal 字段

	// F1：settled 但 intents>settlings（结算后又重派）→ 不许判 terminal。
	// 若适配层丢计数，phase 单看就是 terminal，活 run 会被清理删掉。
	const journalRuns = new Map([
		["run-adapter", { runId: "run-adapter", phase: "settled" as const, intents: 2, settlings: 1, lastAt: 1 }],
	]);
	const resettled = readLiveness(runDir, new Map(), journalRuns, () => undefined);
	assert.notEqual(resettled.state, "terminal", "intents/settlings 必须传进判据");

	// F2：launchedPid 指向活进程（这里用本进程）→ 判 alive。
	// 若适配层丢 launchedPid，Pi 死后子 CLI 还活着的 run 会被判死。
	const journalRunsWithChild = new Map([
		["run-adapter", { runId: "run-adapter", phase: "settled" as const, intents: 1, settlings: 1, lastAt: 1, launchedPid: process.pid }],
	]);
	const childAlive = readLiveness(runDir, new Map(), journalRunsWithChild, () => undefined);
	assert.equal(childAlive.state, "alive", "launchedPid 必须传进判据");
	assert.match(childAlive.reason, /child/);
});
