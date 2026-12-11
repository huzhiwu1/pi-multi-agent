import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REVISE_LIMIT, approvePlan, cancelPlan, isApproved, readPlan, rejectPlan, submitPlan } from "./plan-approval.js";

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
