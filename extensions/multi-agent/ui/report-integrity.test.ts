import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { RunResult } from "../core/types.js";
import { MAX_INLINE_REPORT_CHARS } from "../core/config.js";
import { weightOf } from "../core/shell.js";
import { readReportArtifact, writeReportArtifact } from "../store/runs.js";
import { createReportEnvelope, fmtResult, renderReports, skipResult, summarize } from "./report.js";

function savedReport(context: TestContext, body: string, name = "saved-report"): RunResult {
	const runDir = mkdtempSync(join(tmpdir(), "render-report-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const artifact = writeReportArtifact(runDir, "report", "report.md", body, true);
	return {
		...skipResult(name, ""),
		id: name,
		status: "completed",
		exitCode: 0,
		runDir,
		structured: { status: "completed", summary: `摘要 ${name}`, report: body },
		integrity: {
			schemaVersion: 1,
			status: "completed",
			summary: `摘要 ${name}`,
			reportChars: [...body].length,
			artifacts: [artifact],
			truncatedFields: [],
			partial: false,
			complete: true,
		},
	};
}

const chineseBody = "结论".repeat(2346);
for (const count of [1, 2, 3, 8]) {
	test(`renderer budgets ${count} Chinese reports without cutting any report`, (context) => {
		const results = Array.from({ length: count }, (_, index) =>
			savedReport(context, `${chineseBody}\n证据 ${index}`, `report-${index}`),
		);
		const rendered = renderReports(results);
		let inlineWeight = 0;
		let previousPosition = -1;
		for (const [index, result] of results.entries()) {
			const position = rendered.text.indexOf(`[${result.name}]`);
			assert.ok(position > previousPosition);
			previousPosition = position;
			const envelope = rendered.envelopes[index];
			assert.equal(envelope.complete, true);
			assert.equal(envelope.partial, false);
			if (envelope.truncatedFields.includes("presentation.report")) {
				assert.ok(count > 3);
				assert.ok(rendered.text.includes(envelope.artifacts[0].path));
				assert.equal(readReportArtifact(result), result.structured!.report);
			} else {
				assert.ok(rendered.text.includes(result.structured!.report!));
				inlineWeight += weightOf(result.structured!.report!);
			}
		}
		assert.ok(inlineWeight <= MAX_INLINE_REPORT_CHARS);
		assert.ok(!rendered.text.includes("[truncated"));
		assert.equal(summarize(results), rendered.text);
	});
}

test("body evidence tables, counterexamples, code fences and final risks survive a tiny soft budget", (context) => {
	const evidence = '|证据|反证|\n|---|---|\n|middle sentinel|must remain|\n```json\n{"complete":false}\n```';
	const body = `${"前文".repeat(1200)}\n${evidence}\n${"后文".repeat(1200)}\n最终风险：仍需验收。`;
	const result = savedReport(context, body);
	const rendered = fmtResult(result, 1);
	assert.ok(rendered.includes(body));
	assert.equal(rendered.split(evidence).length, 2);
});

test("oversized reports use only a verified whole artifact and retain its hash", (context) => {
	const result = savedReport(context, "正文证据".repeat(10000));
	const rendered = renderReports([result]);
	assert.ok(!rendered.text.includes(result.structured!.report!));
	assert.ok(rendered.text.includes(result.integrity!.artifacts[0].path));
	assert.ok(rendered.envelopes[0].truncatedFields.includes("presentation.report"));
	assert.equal(readReportArtifact(result), result.structured!.report);
	assert.equal(rendered.envelopes[0].artifacts[0].sha256, result.integrity!.artifacts[0].sha256);
	assert.equal(rendered.envelopes[0].reportChars, [...result.structured!.report!].length);
	assert.equal(rendered.envelopes[0].complete, true);
});

test("missing artifacts retain the only received body and never fabricate a pointer", (context) => {
	const result = savedReport(context, "收到的正文".repeat(10000));
	const formerPath = result.integrity!.artifacts[0].path;
	rmSync(formerPath);
	const rendered = renderReports([result]);
	assert.ok(rendered.text.includes(result.structured!.report!));
	assert.match(rendered.text, /报告产物缺失或核验失败/);
	assert.match(rendered.text, /超出展示预算/);
	assert.ok(!rendered.text.includes(formerPath));
	assert.ok(!rendered.text.includes("codex-runs/<run>"));
	assert.equal(rendered.envelopes[0].complete, false);
	assert.equal(rendered.envelopes[0].partial, true);
	assert.ok(!rendered.envelopes[0].truncatedFields.includes("presentation.report"));
	const emptyDirectory = renderReports([{ ...result, runDir: "", integrity: undefined }]);
	assert.ok(emptyDirectory.text.includes(result.structured!.report!));
	assert.ok(!emptyDirectory.text.includes("last.md"));
});

test("recovery reads a Qoder report without last.md and reports pruned bodies as missing", (context) => {
	const result = savedReport(context, "Qoder 权威正文😀");
	result.agent = "qoder";
	result.structured = undefined;
	const rendered = renderReports([result]);
	assert.ok(rendered.text.includes("Qoder 权威正文😀"));
	assert.equal(rendered.envelopes[0].complete, true);
	result.lastMessage = JSON.stringify({ report: "Qoder 权威正文😀" });
	assert.equal(renderReports([result]).envelopes[0].complete, true);
	result.lastMessage = "";
	rmSync(result.integrity!.artifacts[0].path);
	const missing = renderReports([result]);
	assert.match(missing.text, /报告缺失/);
	assert.equal(missing.envelopes[0].complete, false);
});

test("legacy recovery honors frozen reportRef before mutable last.md without inventing completeness", (context) => {
	const result = savedReport(context, "unused");
	result.integrity = undefined;
	result.structured = undefined;
	result.reportRef = "report-attempt-1.md";
	const body = "冻结正文".repeat(10000);
	writeFileSync(join(result.runDir, result.reportRef), JSON.stringify({ report: body }));
	writeFileSync(join(result.runDir, "last.md"), "wrong mutable body");
	const rendered = renderReports([result]);
	assert.ok(rendered.text.includes(join(result.runDir, result.reportRef)));
	assert.ok(!rendered.text.includes("wrong mutable body"));
	assert.match(rendered.text, /完整性未知/);
	assert.equal(rendered.envelopes[0].complete, false);
	assert.ok(rendered.envelopes[0].truncatedFields.includes("presentation.report"));
});

test("100 long commands and long auxiliary evidence yield to the complete report", (context) => {
	const body = "BODY_START\n|middle sentinel|counterexample|\nBODY_END";
	const result = savedReport(context, body);
	result.commands = Array.from({ length: 100 }, (_, index) => ({ command: `command-${index} ${"argument ".repeat(1000)}`, exitCode: 0 }));
	result.structured!.tests = "verification details ".repeat(2000);
	result.structured!.changedFiles = Array.from({ length: 100 }, (_, index) => ({ path: `source/${index}.ts`, summary: "" }));
	const commands = writeReportArtifact(result.runDir, "commands", "commands.json", JSON.stringify(result.commands), true);
	result.integrity!.artifacts.push(commands);
	const rendered = renderReports([result], { maxOutputChars: 80 });
	assert.ok(rendered.text.includes(body));
	assert.ok(rendered.text.indexOf(body) < rendered.text.indexOf("命令 100 条"));
	assert.ok(rendered.text.includes(commands.path));
	assert.ok(!rendered.text.includes(result.commands[0].command));
	assert.deepEqual(JSON.parse(readFileSync(commands.path, "utf8")), result.commands);
	assert.ok(rendered.envelopes[0].truncatedFields.includes("presentation.commands"));
	assert.ok(rendered.envelopes[0].truncatedFields.includes("presentation.evidence"));
});

test("failed and awaiting results preserve errors and whole questions without thinning a completed body", (context) => {
	const completed = savedReport(context, chineseBody);
	const failed = { ...skipResult("failed", "host failure"), status: "failed" as const };
	const question = "请决定继续方式？".repeat(2000);
	const awaiting = {
		...skipResult("awaiting", ""),
		status: "awaiting" as const,
		structured: { status: "blocked" as const, blocker: question },
	};
	const rendered = renderReports([completed, failed, awaiting], { maxOutputChars: 20 });
	assert.ok(rendered.text.includes(chineseBody));
	assert.ok(rendered.text.includes("host failure"));
	assert.ok(rendered.text.includes(question));
	assert.deepEqual(
		rendered.envelopes.map((envelope) => envelope.status),
		["completed", "failed", "awaiting"],
	);
	assert.ok(!rendered.envelopes[0].truncatedFields.includes("presentation.report"));
});

test("short reports reclaim quota and minimum report guarantees survive a larger sibling", (context) => {
	const large = savedReport(context, "large ".repeat(3000), "large");
	const short = savedReport(context, "short", "short");
	const guaranteed = savedReport(context, chineseBody, "guaranteed");
	const rendered = renderReports([large, short, guaranteed]);
	for (const result of [large, short, guaranteed]) assert.ok(rendered.text.includes(result.structured!.report!));
	const constrained = renderReports([large, guaranteed], { minReportChars: 10000, maxInlineReportChars: 20000 });
	assert.ok(constrained.envelopes[0].truncatedFields.includes("presentation.report"));
	assert.ok(constrained.text.includes(chineseBody));
});

test("diagnostic truncation does not imply partial body, and host failure beats model completion", (context) => {
	const result = savedReport(context, "verified body");
	result.truncated = true;
	const rendered = renderReports([result]);
	assert.match(rendered.text, /diagnostics.events/);
	assert.equal(rendered.envelopes[0].complete, true);
	assert.equal(rendered.envelopes[0].partial, false);
	result.status = "timeout";
	const failed = renderReports([result]);
	assert.match(failed.text, /模型自报：completed/);
	assert.match(failed.text, /不能证明最终报告完整/);
	assert.equal(failed.envelopes[0].status, "timeout");
	assert.equal(failed.envelopes[0].complete, false);
});

test("repeated renders clear stale presentation fields and never mutate input or disk", (context) => {
	const result = savedReport(context, chineseBody);
	result.integrity!.truncatedFields.push("presentation.report");
	const before = structuredClone(result);
	const path = result.integrity!.artifacts[0].path;
	const originalBytes = readFileSync(path);
	const originalModified = statSync(path).mtimeMs;
	const small = renderReports([result], { maxInlineReportChars: 500 });
	assert.ok(small.envelopes[0].truncatedFields.includes("presentation.report"));
	small.envelopes[0].artifacts[0].complete = false;
	const complete = renderReports([result]);
	assert.ok(!complete.envelopes[0].truncatedFields.includes("presentation.report"));
	assert.equal(complete.envelopes[0].artifacts[0].complete, true);
	assert.deepEqual(renderReports([result]), complete);
	assert.deepEqual(createReportEnvelope(result), complete.envelopes[0]);
	assert.deepEqual(result, before);
	assert.deepEqual(readFileSync(path), originalBytes);
	assert.equal(statSync(path).mtimeMs, originalModified);
});

test("verified canonical artifacts beat stale structured previews and corrupt artifacts cannot hide the only received body", (context) => {
	const result = savedReport(context, "stored body");
	result.structured!.report = "received body".repeat(4000);
	const mismatch = renderReports([result]);
	assert.ok(mismatch.text.includes("stored body"));
	assert.match(mismatch.text, /使用已核验的权威正文/);
	assert.match(mismatch.text, /正文与磁盘副本不一致/);
	assert.equal(mismatch.envelopes[0].complete, false);
	result.integrity!.artifacts[0].sha256 = "0".repeat(64);
	const corrupt = renderReports([result]);
	assert.ok(corrupt.text.includes(result.structured!.report));
	assert.equal(corrupt.envelopes[0].artifacts.length, 0);
	assert.match(corrupt.text, /报告产物缺失或核验失败/);
});

test("只读探针任务不报完整性噪声；真任务照旧报警", async () => {
	const { renderReports } = await import("../run/report.js");
	const base = {
		id: "r1",
		name: "probe",
		status: "completed" as const,
		exitCode: 0,
		durationMs: 1000,
		usage: { input: 10, cached: 0, output: 5, reasoning: 0 },
		commands: [],
		messages: [],
		lastMessage: "",
	};
	const probe = {
		...base,
		structured: {
			status: "completed",
			summary: "OK",
			report: "OK",
			tests: "",
			blocker: "",
			nextStep: "",
			changedFiles: [],
			firstError: null,
			evidence: [],
			commands: [],
		},
	} as never;
	const probed = renderReports([probe], { maxInlineReportChars: 4000 });
	assert.doesNotMatch(probed.text, /不能证明最终报告完整/, "只读探针不该出现完整性告警");
	// 有命令的真实任务：仍然报警
	const real = {
		...base,
		commands: [{ cmd: "pnpm test", exit: 1 }],
		structured: { ...(probe as never as { structured: object }).structured },
	} as never;
	const realOut = renderReports([real], { maxInlineReportChars: 4000 });
	assert.match(realOut.text, /不能证明最终报告完整|缺少完整性回执/);
});
