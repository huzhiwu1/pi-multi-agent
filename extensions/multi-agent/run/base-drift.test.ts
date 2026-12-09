import assert from "node:assert/strict";
import { test } from "node:test";
import type { TaskSpec } from "../core/types.js";
import { validateReport, type ValidationContext } from "./validation.js";

const report = JSON.stringify({
	schemaVersion: 1,
	status: "completed",
	summary: "只读：列目录",
	changedFiles: [],
	verification: "只读，未修改",
	risks: [],
	nextSteps: [],
});
const snapshot = (head: string) => ({ head, root: "/repo", files: {} }) as ValidationContext["baseline"];
const baseline = snapshot("aaa");
const drifted = snapshot("bbb");

const ctx = (sandbox: TaskSpec["sandbox"]): ValidationContext =>
	({ spec: { sandbox } as TaskSpec, cwd: "/repo", baseline }) as ValidationContext;

test("只读任务不因 HEAD 漂移被判 failed（实测假警报：并行提交期间跑只读任务）", () => {
	const { validation } = validateReport(report, ctx("read"), drifted);
	assert.equal(
		validation.errors.some((e) => e.code === "base-drift"),
		false,
		"只读任务不可能污染基线，base-drift 必须豁免",
	);
});

test("写任务仍然校验 HEAD 漂移，防止在漂移基线上合并", () => {
	const { validation } = validateReport(report, ctx("workspace"), drifted);
	assert.equal(
		validation.errors.some((e) => e.code === "base-drift"),
		true,
	);
});

/**
 * base-drift 的文案要能指导动作。
 *
 * 实测 3 小时内 2 次 base-drift，全是用户自己在 agent 跑的过程中提交了别的任务。
 * 原文案只描述现象（"Git HEAD/root changed"），用户既不知道是谁改的，也不知道
 * 产物还能不能用、要不要改代码。
 */
test("base-drift 的提示说清「多半是自己提交的」与「产物可能仍有效」", () => {
	const { validation } = validateReport(report, ctx("workspace"), drifted);
	const message = validation.errors.find((e) => e.code === "base-drift")?.message ?? "";
	assert.match(message, /多半是/, "要指出常见原因，否则用户只能猜");
	assert.match(message, /产物/, "要说明产物是否还能用");
	assert.match(message, /重新派发/, "要给出下一步动作");
});
