import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLifecycleBus } from "../core/lifecycle-bus.js";
import { checkCompleted, recordFinding, registerQualityHooks } from "./quality-hooks.js";

/**
 * 门禁通过事件订阅，而不是塞进 orchestrator（评审 D：质控是横切能力）。
 * 三条要锁住：规则本身、事件驱动、订阅者失败不炸派发。
 */
test("checkCompleted：改了文件但 summary 为空 → 报 finding；没改文件不报", () => {
	const allExist = () => true;
	assert.equal(checkCompleted({ runId: "r1", summary: "", changedFiles: ["a.ts"] }, allExist)?.rule, "completed-without-summary");
	assert.equal(checkCompleted({ runId: "r1", summary: "ok", changedFiles: ["a.ts"] }, allExist), undefined);
	assert.equal(checkCompleted({ runId: "r1", summary: "", changedFiles: [] }, allExist), undefined);
	// ② 报告里的改动不存在 → 也是自相矛盾（allExist 全真，所以这条不该报）
	assert.equal(checkCompleted({ runId: "r1", summary: "ok", changedFiles: ["ghost.ts"] }, allExist), undefined);
	assert.equal(
		checkCompleted({ runId: "r1", summary: "ok", changedFiles: ["ghost.ts"] }, (p) => p !== "ghost.ts")?.rule,
		"changed-files-missing",
	);
});

test("订阅 TaskCompleted/TaskFailed → finding 落盘（append-only JSONL）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "qh-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const bus = createLifecycleBus();
	const off = registerQualityHooks(bus, dir);
	bus.emit({ type: "TaskCompleted", runId: "run-1", summary: "", changedFiles: ["a.ts"] });
	bus.emit({ type: "TaskFailed", runId: "run-2", code: "SPAWN_FAILED", error: "boom" });
	off();
	const findings = readFileSync(join(dir, "run-1", "quality-findings.jsonl"), "utf8");
	assert.match(findings, /completed-without-summary/);
	const failed = readFileSync(join(dir, "run-2", "quality-findings.jsonl"), "utf8");
	assert.match(failed, /SPAWN_FAILED/);
});

test("recordFinding 写盘失败不抛（门禁不能拖垮派发）", () => {
	assert.doesNotThrow(() => recordFinding("/nonexistent/\u0000bad", { runId: "r", rule: "x", detail: "y" }));
});

test("changedFiles 相对路径按 workspaceRoot 解析（不是 Pi 的 process.cwd）", async () => {
	const { checkCompleted } = await import("./quality-hooks.js");
	const seen: string[] = [];
	const exists = (p: string) => {
		seen.push(p);
		return p === "/repo/a.ts";
	};
	// Pi 的 cwd 是 /pi，仓库是 /repo——用 process.cwd 检查会误报 missing
	const finding = checkCompleted({ runId: "r", summary: "ok", changedFiles: ["a.ts"], workspaceRoot: "/repo" }, exists);
	assert.equal(finding, undefined, "现有文件不该被判缺失");
	assert.deepEqual(seen, ["/repo/a.ts"], "必须用 workspaceRoot 拼接");
});
