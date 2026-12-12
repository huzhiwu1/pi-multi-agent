/**
 * repair 守卫的三条规矩（都是"改错了会静默放过"的那种）：
 * 1. repair 产物放**独立目录**，不覆盖原 attempt 的取证材料；
 * 2. 只有在 repair 轮才取基线（其它轮次取基线纯属浪费，还会误导判定）；
 * 3. 基线带 error 时**不许**拿它判失败（否则 git 不可用会把正常任务判死）；
 *    只读轮直接放行（物理上写不了盘，变化只能来自并发外部改动）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunResult } from "../../core/types.js";
import type { WorkspaceSnapshot } from "../validation.js";
import { attemptDirFor, captureRepairBaseline, enforceRepairWorkspace } from "./repair-guard.js";

const snapshot = (patch: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot =>
	({ head: "abc", files: {}, error: undefined, ...patch }) as unknown as WorkspaceSnapshot;

test("repair 产物放独立目录；非 repair 用原 runDir", () => {
	assert.equal(attemptDirFor("/runs/r1", { attempt: 2 }), "/runs/r1/report-repair-2");
	assert.equal(attemptDirFor("/runs/r1", undefined), "/runs/r1");
});

test("基线只在 repair 轮取（其它轮次返回 undefined，不白跑 git）", () => {
	assert.equal(captureRepairBaseline(false, "/repo"), undefined);
	// 非 git 目录：captureWorkspace 返回带 error 的快照，但仍然是"取过"
	const value = captureRepairBaseline(true, "/tmp/definitely-not-a-repo-xyz");
	assert.ok(value !== undefined);
});

test("基线带 error → 不判失败（git 不可用不许把任务判死）", () => {
	const result = { id: "r", status: "completed" } as unknown as RunResult;
	enforceRepairWorkspace({ baseline: snapshot({ error: "no git" }), result, runCwd: "/repo", readOnly: false });
	assert.equal(result.status, "completed", "拿坏基线判失败会把正常任务误杀");
});

test("只读轮直接放行（物理上写不了盘，变化只能来自并发外部改动）", () => {
	const result = { id: "r", status: "completed" } as unknown as RunResult;
	enforceRepairWorkspace({ baseline: snapshot(), result, runCwd: "/repo", readOnly: true });
	assert.equal(result.status, "completed");
});
