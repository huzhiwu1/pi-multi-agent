import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { Job, ReportArtifact, ReportEnvelope, RunResult } from "../core/types.js";
import { skipResult } from "../ui/report.js";
import { createRunRecovery, readReportArtifact, writeReportArtifact } from "./runs.js";

function fixture(context: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "report-artifact-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const runDir = join(root, "run"),
		otherRun = join(root, "run-other");
	mkdirSync(runDir);
	mkdirSync(otherRun);
	const result: RunResult = { ...skipResult("artifact", ""), runDir, id: "run", status: "completed", exitCode: 0 };
	return { root, runDir, otherRun, result };
}

function envelope(artifacts: ReportArtifact[]): ReportEnvelope {
	return {
		schemaVersion: 1,
		status: "completed",
		summary: "保存报告",
		reportChars: 0,
		artifacts,
		truncatedFields: [],
		partial: false,
		complete: true,
	};
}

test("verified report artifact wins over frozen reference and mutable last.md", (context) => {
	const { runDir, result } = fixture(context);
	const body = "完整正文😀\n|证据|反例|";
	const artifact = writeReportArtifact(runDir, "report", "report.md", body, true);
	writeFileSync(join(runDir, "report-attempt-1.md"), "frozen raw response");
	writeFileSync(join(runDir, "last.md"), "mutable last");
	result.reportRef = join(runDir, "report-attempt-1.md");
	result.integrity = envelope([artifact]);
	assert.equal(readReportArtifact(result), body);
	assert.equal(artifact.bytes, Buffer.byteLength(body));
	assert.equal(artifact.sha256, createHash("sha256").update(Buffer.from(body)).digest("hex"));
	assert.equal(artifact.mediaType, "text/markdown");
	assert.ok(isAbsolute(artifact.path));
	assert.equal(writeReportArtifact(runDir, "commands", "commands.json", "[]", true).mediaType, "application/json");
});

test("legacy reads frozen references before last.md without inventing completeness", (context) => {
	const { runDir, result } = fixture(context);
	assert.equal(readReportArtifact(result), undefined);
	writeFileSync(join(runDir, "last.md"), "last body");
	assert.equal(readReportArtifact(result), "last body");
	writeFileSync(join(runDir, "report-attempt-1.md"), "frozen body");
	result.reportRef = "report-attempt-1.md";
	assert.equal(readReportArtifact(result), "frozen body");
	assert.equal(result.integrity, undefined);
	result.reportRef = "missing-attempt.md";
	assert.equal(readReportArtifact(result), undefined);
	assert.equal(readReportArtifact({ ...result, runDir: "", reportRef: undefined }), undefined);
});

for (const corruption of [
	"hash",
	"bytes",
	"changed-file",
	"missing-file",
	"directory",
	"relative-artifact",
	"cross-run",
	"prefix-sibling",
	"symbolic-file",
	"symbolic-parent",
	"symbolic-root",
] as const) {
	test(`report reader rejects ${corruption} without falling back to last.md`, (context) => {
		const { root, runDir, otherRun, result } = fixture(context);
		const body = "canonical evidence";
		const artifact = writeReportArtifact(runDir, "report", "report.md", body, true);
		writeFileSync(join(runDir, "last.md"), "unsafe fallback");
		writeFileSync(join(otherRun, "report.md"), body);
		result.integrity = envelope([artifact]);
		if (corruption === "hash") artifact.sha256 = "0".repeat(64);
		if (corruption === "bytes") artifact.bytes++;
		if (corruption === "changed-file") writeFileSync(artifact.path, "changed evidence!!");
		if (corruption === "missing-file") rmSync(artifact.path);
		if (corruption === "directory") {
			rmSync(artifact.path);
			mkdirSync(artifact.path);
		}
		if (corruption === "relative-artifact") artifact.path = "report.md";
		if (corruption === "cross-run") artifact.path = join(runDir, "..", "run-other", "report.md");
		if (corruption === "prefix-sibling") artifact.path = join(otherRun, "report.md");
		if (corruption === "symbolic-file") {
			rmSync(artifact.path);
			symlinkSync(join(otherRun, "report.md"), artifact.path);
		}
		if (corruption === "symbolic-parent") {
			symlinkSync(otherRun, join(runDir, "linked"));
			artifact.path = join(runDir, "linked", "report.md");
		}
		if (corruption === "symbolic-root") {
			symlinkSync(runDir, join(root, "linked-run"));
			result.runDir = join(root, "linked-run");
		}
		assert.equal(readReportArtifact(result), undefined);
	});
}

test("frozen/legacy paths reject traversal and symbolic links", (context) => {
	const { runDir, otherRun, result } = fixture(context);
	writeFileSync(join(otherRun, "report.md"), "outside");
	writeFileSync(join(runDir, "last.md"), "fallback");
	for (const reportRef of ["../run-other/report.md", join(otherRun, "report.md")])
		assert.equal(readReportArtifact({ ...result, reportRef }), undefined);
	symlinkSync(join(otherRun, "report.md"), join(runDir, "frozen.md"));
	assert.equal(readReportArtifact({ ...result, reportRef: "frozen.md" }), undefined);
	rmSync(join(runDir, "last.md"));
	symlinkSync(join(otherRun, "report.md"), join(runDir, "last.md"));
	assert.equal(readReportArtifact(result), undefined);
});

test("artifact writer preserves existing CLI files and rejects write escapes", (context) => {
	const { runDir, otherRun } = fixture(context);
	const path = join(runDir, "last.md"),
		raw = ' \n{"report":"原文😀"}\n';
	writeFileSync(path, raw);
	const before = statSync(path);
	const artifact = writeReportArtifact(runDir, "raw-response", "last.md", raw, true, true);
	assert.equal(statSync(path).ino, before.ino);
	assert.equal(artifact.bytes, Buffer.byteLength(raw));
	assert.throws(() => writeReportArtifact(runDir, "raw-response", "last.md", "replacement", true, true));
	assert.equal(readFileSync(path, "utf8"), raw);
	assert.throws(() => writeReportArtifact(runDir, "report", "../run-other/report.md", "escape", true));
	symlinkSync(join(otherRun, "missing.md"), join(runDir, "report.md"));
	assert.throws(() => writeReportArtifact(runDir, "report", "report.md", "escape", true));
});

test("recovery retains the same envelope lazily and leaves historical missing evidence unknown", (context) => {
	const { root, runDir, result } = fixture(context);
	const artifact = writeReportArtifact(runDir, "report", "report.md", "原始正文😀", true);
	result.integrity = envelope([artifact]);
	result.integrity.reportChars = [..."原始正文😀"].length;
	// 契约变更（meta 退役 C1）：恢复所需的执行证据（这里是 integrity）改由回执承担。
	writeFileSync(
		join(runDir, "receipt.json"),
		JSON.stringify({
			schemaVersion: 2,
			runId: "x",
			callId: "c-x",
			status: "done",
			sourceStatus: "completed",
			durationMs: 1,
			reason: "完成",
			commands: [],
			artifacts: [],
			artifactsEmptyReason: "x",
			noArtifactByDesign: false,
			checks: [],
			next: null,
			effectiveApprovalPolicy: "allow-all",
			evidence: { name: "persisted", integrity: result.integrity },
		}),
	);
	// 归属改由 attempt.json 提供（meta.jobId 退场）
	writeFileSync(
		join(runDir, "attempt.json"),
		JSON.stringify({ ownerPid: process.pid, attemptId: "run@1", startedAt: Date.now(), status: "done", jobId: "report-job" }),
	);
	const historicalDir = join(root, "historical");
	mkdirSync(historicalDir);
	// 历史 run：没有回执 → 证据未知（不许补默认值）
	writeFileSync(
		join(historicalDir, "attempt.json"),
		JSON.stringify({ ownerPid: process.pid, attemptId: "historical@1", startedAt: Date.now(), status: "done", jobId: "old-job" }),
	);
	const jobs = new Map<string, Job>();
	createRunRecovery(root, join(root, "jobs"), undefined, new Map()).refresh(jobs);
	const recovered = jobs.get("report-job")!.results[0];
	assert.deepEqual(recovered.integrity, result.integrity);
	assert.equal(recovered.lastMessage, "");
	assert.equal(readReportArtifact(recovered), "原始正文😀");
	const historical = jobs.get("old-job")!.results[0];
	assert.equal(historical.integrity, undefined);
	assert.equal(readReportArtifact(historical), undefined);
	assert.equal(jobs.get("report-job")!.status, "done");
});
