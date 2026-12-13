/**
 * 回归（B4 去硬报告 schema）：散文答复算完成，但**合并门禁不能把"散文里的 completed"当成真完成**。
 *
 * 现场依据：`parseAgentReport` 的 `proseFallback` 对任何 >20 字符散文合成 `status:"completed"`——
 * 于是"我被卡住了，需要你定"这类正文也会是 completed，如果合并门禁只看 status，就会把 blocked
 * 当成功合入主干（评审 R1，去 schema 后最危险的路径）。
 *
 * 锁住的契约：
 * 1. 回执 `reportIndex.statusSource` 必须区分 `structured`（它自己声明）与 `prose`（我们合成的）；
 * 2. 合并门禁对 `prose` 的 completed **拒绝**（可用 --force 跳过状态门，验证门仍然生效）；
 * 3. 反向：结构化声明的 completed 照常放行；非 completed 照旧拒绝。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mergeRefusal } from "../../extensions/multi-agent/core/merge-gate.js";
import { parseAgentReport } from "../../extensions/multi-agent/core/report.js";
import { buildReceipt } from "../../extensions/multi-agent/store/receipt.js";
import type { RunResult } from "../../extensions/multi-agent/core/types.js";

function result(runDir: string, lastMessage: string): RunResult {
	return {
		id: "run-prose",
		name: "prose",
		agent: "qoder",
		status: "completed",
		runDir,
		lastMessage,
		exitCode: 0,
		durationMs: 1,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		truncated: false,
		structured: parseAgentReport(lastMessage),
	} as RunResult;
}

function runDir(context: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "prose-source-"));
	mkdirSync(dir, { recursive: true });
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const prose = "我改了两个文件，但有一个地方卡住了：要不要动 migrations？等你答复再继续。";
const structured = JSON.stringify({
	status: "completed",
	summary: "done",
	report: "ok",
	changedFiles: [],
	tests: "",
	blocker: "",
	nextStep: "",
});

test("散文答复的回执标记 statusSource=prose；结构化报告标记 structured", (t) => {
	const dir = runDir(t);
	assert.equal(buildReceipt("r1", result(dir, prose))?.reportIndex?.statusSource, "prose");
	assert.equal(buildReceipt("r2", result(dir, structured))?.reportIndex?.statusSource, "structured");
});

test("合并门禁：散文兜底的 completed 拒绝合并（散文里说「卡住了」也是 completed，不能自动放行）", (t) => {
	const dir = runDir(t);
	// planOnly 显式给 false：否则门禁先去回执里找"计划还是实现"的证据（那是另一条判据）。
	const refused = mergeRefusal({ declared: "completed", runDir: dir, statusSource: "prose", planOnly: false });
	assert.ok(refused, "必须拒绝");
	assert.match(refused!, /散文/);
	assert.match(refused!, /--force/, "拒绝理由要给可执行的下一步");
	// --force 仍然可以合（验证门禁在 merge 流程里另有一道）
	assert.equal(mergeRefusal({ declared: "completed", runDir: dir, statusSource: "prose", planOnly: false, force: true }), undefined);
});

test("反向：结构化声明的 completed 照常放行；非 completed 照旧拒绝", (t) => {
	const dir = runDir(t);
	assert.equal(mergeRefusal({ declared: "completed", runDir: dir, statusSource: "structured", planOnly: false }), undefined);
	const blocked = mergeRefusal({ declared: "blocked", runDir: dir, statusSource: "structured", planOnly: false });
	assert.ok(blocked, "自报 blocked 不许合并");
	assert.match(blocked!, /blocked/);
});
