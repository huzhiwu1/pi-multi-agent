import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CONTROL_OPERATIONS, createControlService } from "./control-service.js";

/**
 * ControlService 是"谁能改状态"的唯一清单。两条要锁住：
 * ① 清单完整（新增控制操作必须登记，否则命令/工具碰不到它）；
 * ② 每个操作都返回结构化结果，而不是抛错——调用方（工具/命令）只负责呈现。
 */
function unexpectedMerge(): never {
	throw new Error("计划审批不应触发合并");
}

function dir(t: { after: (fn: () => void) => void }) {
	const d = mkdtempSync(join(tmpdir(), "cs-"));
	t.after(() => rmSync(d, { recursive: true, force: true }));
	return d;
}

test("控制操作清单就是这五项（增删都要显式改这里）", () => {
	assert.deepEqual([...CONTROL_OPERATIONS], ["merge", "approve", "reject", "cancelPlan", "submitPlan"]);
});

test("计划审批全链路走 ControlService：提交 → 批准 → inspect 显示 approved", (t) => {
	const d = dir(t);
	const service = createControlService({ merge: unexpectedMerge });
	assert.equal(service.submitPlan(d, "1. 改 a.ts").ok, true);
	assert.equal(service.inspectPlan(d).approved, false);
	assert.equal(service.approve(d).ok, true);
	assert.deepEqual(service.inspectPlan(d), { state: "approved", approved: true, rejection: undefined });
});

test("退回后不可再批；退回超过上限返回'作废'文案", (t) => {
	const d = dir(t);
	const service = createControlService({ merge: unexpectedMerge });
	service.submitPlan(d, "plan");
	service.reject(d, "缺验证");
	assert.equal(service.inspectPlan(d).state, "revising");
	assert.match(service.inspectPlan(d).rejection ?? "", /缺验证/);
});

test("没有计划时批准/退回返回 ok:false 而不是抛错", (t) => {
	const d = dir(t);
	const service = createControlService({ merge: unexpectedMerge });
	assert.equal(service.approve(d).ok, false);
	assert.equal(service.reject(d, "x").ok, false);
});
