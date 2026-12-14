import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	carryPlanRevisions,
	findPlanRunDir,
	planGateErrorForDir,
	REVISE_LIMIT,
	approvePlan,
	cancelPlan,
	isApproved,
	readPlan,
	rejectPlan,
	submitPlan,
	writePlan,
} from "./plan-approval.js";

/**
 * 审批流是"agent 无人监督时唯一能说'这个计划不行'的环节"。
 * 五条必须对：提交→待批、批准→approved、退回→revising、超轮上限→cancelled、非法状态不许批。
 */
function dir(t: { after: (fn: () => void) => void }) {
	const d = mkdtempSync(join(tmpdir(), "plan-"));
	t.after(() => rmSync(d, { recursive: true, force: true }));
	return d;
}

test("提交计划 → awaitingApproval；批准 → approved 且 isApproved 为真", (t) => {
	const d = dir(t);
	submitPlan(d, "1. 改 a.ts\n2. 跑测试");
	assert.equal(readPlan(d)?.state, "awaitingApproval");
	assert.equal(isApproved(d), false);
	const r = approvePlan(d);
	assert.equal(r.ok, true);
	assert.equal(readPlan(d)?.state, "approved");
	assert.equal(isApproved(d), true);
});

test("退回 → revising 并记理由；修订轮次累加", (t) => {
	const d = dir(t);
	submitPlan(d, "plan v1");
	const r = rejectPlan(d, "缺少验证步骤");
	assert.equal(r.ok, true);
	assert.equal(r.cancelled, undefined);
	const record = readPlan(d);
	assert.equal(record?.state, "revising");
	assert.match(record?.rejection ?? "", /缺少验证步骤/);
	assert.equal(record?.revisions, 1);
});

test("修订超过上限 → cancelled（无限修订是死循环，必须在结构上封顶）", (t) => {
	const d = dir(t);
	submitPlan(d, "plan v1");
	let last = rejectPlan(d, "第 1 次不行");
	for (let i = 2; i <= REVISE_LIMIT + 1 && !last.cancelled; i++) {
		submitPlan(d, `plan v${i}`);
		last = rejectPlan(d, `第 ${i} 次不行`);
	}
	assert.equal(last.cancelled, true);
	assert.equal(readPlan(d)?.state, "cancelled");
	assert.match(readPlan(d)?.rejection ?? "", /修订超过/);
});

test("没有 plan.json 时批准/退回都拒绝，并说清为什么", (t) => {
	const d = dir(t);
	assert.match(approvePlan(d).error ?? "", /plan\.json 不存在/);
	assert.match(rejectPlan(d, "x").error ?? "", /plan\.json 不存在/);
});

test("已 cancelled 的计划不能再批准", (t) => {
	const d = dir(t);
	submitPlan(d, "p");
	assert.equal(cancelPlan(d, "人叫停").ok, true);
	const r = approvePlan(d);
	assert.equal(r.ok, false);
	assert.match(r.error ?? "", /cancelled/);
});

/**
 * 审批闸门（2026-12-14）：`resume` 一个计划未批准的 run，直接实现必须被拒。
 *
 * 现场：`isApproved` 的唯一消费者是只读查看，`hasPlan` 零消费者——两阶段派发曾经只是提示词。
 */
test("计划未批准时 resume 实现被拒；planOnly / approved / 无计划都放行", (t) => {
	const runsDir = mkdtempSync(join(tmpdir(), "plan-gate-"));
	t.after(() => rmSync(runsDir, { recursive: true, force: true }));
	const runId = "abc123-implement-thing";
	const dir = join(runsDir, runId);
	mkdirSync(dir, { recursive: true });

	// 没有 plan.json：普通续跑，放行
	assert.equal(planGateErrorForDir(findPlanRunDir(runId, runsDir)), undefined);

	writePlan(dir, { state: "revising", plan: "step 1", revisions: 1, rejection: "缺少回滚方案" });
	const blocked = planGateErrorForDir(findPlanRunDir(runId, runsDir));
	assert.ok(blocked, "计划处于 revising 时不许直接实现");
	assert.match(blocked!, /还没批准/);
	assert.match(blocked!, /planOnly:true/, "revising 的下一步是带修改意见重新出计划");

	// awaitingApproval 的下一步是批准/退回
	writePlan(dir, { state: "awaitingApproval", plan: "step 1", revisions: 0 });
	assert.match(planGateErrorForDir(findPlanRunDir(runId, runsDir))!, /codex_plan/, "待批准时必须指到审批入口");
	// 前缀也能命中（与 /codex merge 同口径）
	assert.ok(planGateErrorForDir(findPlanRunDir("abc123", runsDir)), "前缀也要命中");
	// 本次只要计划：放行（修订走的就是这条路）
	assert.equal(planGateErrorForDir(undefined), undefined, "本次只要计划：调用方传 undefined 就放行");

	approvePlan(dir);
	assert.equal(planGateErrorForDir(findPlanRunDir(runId, runsDir)), undefined, "批准后放行");
});

test("修订计数跨 run 延续：resume 新建目录后 REVISE_LIMIT 仍封得住", (t) => {
	const runsDir = mkdtempSync(join(tmpdir(), "plan-carry-"));
	t.after(() => rmSync(runsDir, { recursive: true, force: true }));
	const oldDir = join(runsDir, "old-run");
	const newDir = join(runsDir, "new-run");
	mkdirSync(oldDir);
	mkdirSync(newDir);
	writePlan(oldDir, { state: "revising", plan: "v1", revisions: 2, rejection: "再改" });

	carryPlanRevisions(newDir, oldDir);
	assert.equal(readPlan(newDir)?.revisions, 2, "新 run 必须继承已用修订次数");
	submitPlan(newDir, "v2");
	assert.equal(readPlan(newDir)?.revisions, 2, "提交计划不许把计数清零");

	// 再退一次就到上限：REVISE_LIMIT=3 → 2+1=3 仍未超，再退一次就 cancelled
	rejectPlan(newDir, "还是不行");
	assert.equal(readPlan(newDir)?.revisions, 3);
	const last = rejectPlan(newDir, "最后");
	assert.equal(last.cancelled, true, "跨 run 之后封顶仍然生效");

	// 同一目录重复播种不许覆盖已写记录
	const same = join(runsDir, "old-run");
	carryPlanRevisions(same, same);
	assert.equal(readPlan(same)?.revisions, 2, "自己 resume 自己：不播种、不改写");
});

test("闸门接受「续跑来源目录」：真实路径里 spec.resume 是 threadId，按名字查不到", (t) => {
	const runsDir = mkdtempSync(join(tmpdir(), "plan-gate-dir-"));
	t.after(() => rmSync(runsDir, { recursive: true, force: true }));
	const dir = join(runsDir, "real-run");
	mkdirSync(dir);
	writePlan(dir, { state: "awaitingApproval", plan: "p", revisions: 0 });
	// threadId 形式（UUID）按名字找不到任何 run —— 这正是实测漏判的原因
	assert.equal(findPlanRunDir("01a27510-d86a-7db2-84c3-80dd4fed3e25", runsDir), undefined, "threadId 按名字查不到（正是漏判场景）");
	// 但直接给目录时，闸门必须生效
	assert.match(planGateErrorForDir(dir) ?? "", /还没批准/);
});
