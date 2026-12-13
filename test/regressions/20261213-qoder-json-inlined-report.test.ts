/**
 * I-089 回归：qoder 把「过程话 + JSON 信封」写进正文时，report.md 不许带包装。
 *
 * 现场（2026-12-13，run mxm6urau）：qoder 的最终正文是
 * `我会在 ui 目录下运行…。{"status":"completed","report":"结论…"}`
 * report.md 与 report-attempt-1.md 都原样落盘了这段，人读到的是 JSON 包装，
 * 而结构化字段又来自同一段文本——同一份报告两个版本。
 *
 * 断言的是**契约**：只要能从正文里解析出信封且带 report 字段，落盘的正文就是 report 字段本身，
 * 并在回执里记 `prose="json-inlined"`；纯散文报告必须原样保留（反向断言，防止把正常报告也切了）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reportProseOf } from "../../extensions/multi-agent/core/report.js";
import { persistProtocolReportArtifacts } from "../../extensions/multi-agent/run/orchestrator/result-post.js";

const envelope = JSON.stringify({
	status: "completed",
	summary: "ui 目录共 89 个 .ts",
	report: "结论：已统计完成。\n\n| 目录 | 文件数 |\n|---|---:|\n| ui | 87 |",
	changedFiles: [],
	tests: "rg 统计",
	blocker: "",
	nextStep: "",
});

test("前言 + 信封：正文只留 report 字段，并记 prose=json-inlined", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "report-inlined-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const lastMessage = `我会运行只读统计。在我撰写报告之前，我先独立核对一下文件数量。${envelope}`;
	const envelopeOut = persistProtocolReportArtifacts({
		id: "r-inlined",
		name: "统计",
		status: "completed",
		exitCode: 0,
		durationMs: 1,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage,
		runDir: dir,
		truncated: false,
	} as never);
	const report = readFileSync(join(dir, "report.md"), "utf8");
	assert.ok(!report.includes('{"status"'), `report.md 不许带 JSON 包装：${report.slice(0, 120)}`);
	assert.match(report, /^结论：已统计完成/);
	assert.equal(envelopeOut.prose, "json-inlined");
});

test("反向断言：纯散文报告原样保留（不许把正常报告当信封切）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "report-prose-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const prose = "结论：改完了。\n\n变更清单：a.ts:1 —— 加了一行。\n\n验证：tsc 0 错。";
	persistProtocolReportArtifacts({
		id: "r-prose",
		name: "散文",
		status: "completed",
		exitCode: 0,
		durationMs: 1,
		usage: { input: 0, cached: 0, output: 0, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: prose,
		runDir: dir,
		truncated: false,
	} as never);
	assert.equal(readFileSync(join(dir, "report.md"), "utf8"), prose);
	assert.equal(reportProseOf(prose).inlined, false);
});

test("正文本身就是信封（{...} 开头）不算 inlined：那是协议正常形态", () => {
	const result = reportProseOf(envelope);
	assert.match(result.body, /^结论：已统计完成/);
	assert.equal(result.inlined, false, "整段信封是正常形态，不该记成 json-inlined");
});
