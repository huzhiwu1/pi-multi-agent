import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { parseMergeArgs, performMerge } from "./merge-action.js";

/**
 * 合并的**三道门禁**与命令共用同一实现（`performMerge`）——这条测试锁住的是门禁语义，
 * 而不是某个入口：force 只跳过状态门禁，验证门禁仍然生效；自报非 completed 一律不合。
 */
test("参数解析：--force / --verify / --no-verify / run 前缀", () => {
	assert.deepEqual(parseMergeArgs("abc123 --force"), { ref: "abc123", force: true, verify: "", noVerify: false });
	assert.deepEqual(parseMergeArgs('--verify "npm test"'), { ref: "", force: false, verify: "npm test", noVerify: false });
	assert.deepEqual(parseMergeArgs("x --no-verify"), { ref: "x", force: false, verify: "", noVerify: true });
});

test("自报 blocked 且没有 force → 不合并，文案指向下一步", async (t) => {
	const runs = mkdtempSync(join(tmpdir(), "merge-runs-"));
	t.after(() => rmSync(runs, { recursive: true, force: true }));
	const runDir = join(runs, "run-1-blocked");
	mkdirSync(runDir, { recursive: true });
	const patch = join(runDir, "changes.patch");
	writeFileSync(patch, "");
	// 契约变更（meta 退役 C1）：合并门禁与补丁信息都读回执。
	writeFileSync(
		join(runDir, "receipt.json"),
		JSON.stringify({
			schemaVersion: 2,
			runId: basename(runDir),
			callId: `c-${basename(runDir)}`,
			status: "blocked",
			sourceStatus: "failed",
			durationMs: 1,
			reason: "agent 自报 blocked",
			commands: [],
			artifacts: [],
			artifactsEmptyReason: "x",
			noArtifactByDesign: false,
			checks: [],
			next: null,
			effectiveApprovalPolicy: "allow-all",
			reportIndex: { status: "blocked" },
			evidence: { patch, worktree: join(runs, "wt"), verify: "", planOnly: false },
		}),
	);
	const messages: string[] = [];
	const outcome = await performMerge("run-1", { notify: (m) => messages.push(m), statusKey: "k", cwd: runs, runsDir: runs }, {
		jobs: new Map(),
	} as never);
	assert.equal(outcome.status, "refused");
	assert.match(outcome.message, /status=blocked/);
	assert.match(outcome.message, /report\.md/, "要指向下一步，而不是只说不行");
});

test("没有补丁时直接拒绝（不是 worktree 运行 / worktree 无改动）", async (t) => {
	const runs = mkdtempSync(join(tmpdir(), "merge-runs2-"));
	t.after(() => rmSync(runs, { recursive: true, force: true }));
	const runDir = join(runs, "run-2-nopatch");
	mkdirSync(runDir, { recursive: true });
	writeFileSync(
		join(runDir, "receipt.json"),
		JSON.stringify({
			schemaVersion: 2,
			runId: basename(runDir),
			callId: `c-${basename(runDir)}`,
			status: "done",
			sourceStatus: "completed",
			durationMs: 1,
			reason: "完成",
			commands: [],
			artifacts: [],
			artifactsEmptyReason: "该任务按设计不需要产出文件",
			noArtifactByDesign: true,
			checks: [],
			next: null,
			effectiveApprovalPolicy: "allow-all",
			evidence: { worktree: "/tmp/wt", planOnly: false },
		}),
	);
	const outcome = await performMerge("run-2", { notify: () => {}, statusKey: "k", cwd: runs, runsDir: runs }, {} as never);
	assert.equal(outcome.status, "refused");
	assert.match(outcome.message, /没有补丁/);
});
