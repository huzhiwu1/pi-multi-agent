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
