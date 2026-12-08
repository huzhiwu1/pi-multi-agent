import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { skipResult } from "./report.js";
import { renderDelegateReceipts } from "./receipt-view.js";

test("default delegate receipt fits 1000 characters and retains the path, status, failure reason, and next step", () => {
	const runDir = join("/example", "runs", "test-run");
	const result = {
		...skipResult("review", "Sandbox rejection."),
		runDir,
		structured: {
			status: "blocked" as const,
			summary: "Review stopped. " + "结论".repeat(800),
			report: "Full report",
			changedFiles: [],
			tests: "",
			blocker: "",
			firstError: null,
			evidence: [],
			commands: [],
			nextStep: "Select a read role.",
		},
	};
	const { text } = renderDelegateReceipts([result]);
	assert.ok(text.length <= 1000);
	assert.ok(text.includes(join(runDir, "receipt.json")));
	assert.match(text, /状态：skipped/);
	assert.match(text, /原因：Sandbox rejection/);
	assert.match(text, /下一步：Select a read role/);
	assert.match(text, /结论：Review stopped/);
	assert.match(text, /\/codex-log test-run/);
});

test("full delegate receipt retains the entire report within the existing long report budget", () => {
	const report = "Evidence from the full report. ".repeat(130).trim();
	const result = { ...skipResult("review", ""), status: "completed" as const, lastMessage: report };
	const { text } = renderDelegateReceipts([result], { detail: "full" });
	assert.ok(text.length > 1000);
	assert.ok(text.includes(report));
});


test("mandatory receipt fields survive an oversized path and failure reason in order", () => {
	const runDir = join("/example", ...Array.from({ length: 30 }, (_, index) => `nested-run-${index}-${"long".repeat(12)}`));
	const reason = "Sandbox rejection.\n  " + "原因".repeat(800);
	const receiptPath = join(runDir, "receipt.json");
	const result = { ...skipResult("review", reason), runDir };
	const { text } = renderDelegateReceipts([result]);
	assert.ok(text.startsWith(`状态：skipped\n回执：${receiptPath}\n原因：${reason}\n`));
	assert.ok(!text.includes("结论："));
});

test("three brief receipts retain their individual paths", () => {
	const results = ["first-run", "second-run", "third-run"].map((name) => ({
		...skipResult(name, "Blocked."),
		runDir: join("/example", "runs", name),
	}));
	const { text } = renderDelegateReceipts(results);
	for (const result of results) assert.ok(text.includes(join(result.runDir, "receipt.json")));
	assert.equal(text.match(/^状态：skipped$/gm)?.length, 3);
});
