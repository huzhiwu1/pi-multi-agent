import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildBriefing } from "../run/brief.js";
import { buildReceipt, writeHandoff } from "../store/receipt.js";
import { skipResult } from "../run/report.js";
import { preflightHandoffs } from "../ui/brief.js";
import { renderHandoff, validateHandoff, type HandoffInput } from "./handoff.js";

const handoff: HandoffInput = {
	from: "pi",
	kind: "contract",
	claim: "The response field changed type",
	impact: ["order totals"],
	evidence: [{ path: "sample.json", lines: [2, 3], summary: "The total is a string." }],
	ask: ["Confirm the contract"],
	doNot: ["Rename the field"],
	confidence: "verified",
};

test("handoff rejects verified claims without evidence or reproduction", () => {
	assert.match(JSON.stringify(validateHandoff({ ...handoff, evidence: [] })), /"ok":false.*必须可追/);
	assert.equal(validateHandoff({ ...handoff, evidence: [], repro: ["Run the contract test"] }).ok, true);
});

test("handoff rejects over-budget text with pointer guidance", () => {
	assert.match(JSON.stringify(validateHandoff({ ...handoff, claim: "output ".repeat(2000) })), /"ok":false.*2000 token.*改成指针/);
});

test("handoff preflight rejects missing evidence with a path diagnostic", () => {
	assert.match(preflightHandoffs([{ task: "Check the response", handoff }], tmpdir()) ?? "", /handoff.evidence.path 不存在.*sample.json/);
});

test("handoff replaces the context body and retains separate resume and handoff sections", (context) => {
	const cwd = mkdtempSync(join(tmpdir(), "handoff-brief-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	const spec = { task: "Check the response", context: "old context" };
	const legacy = buildBriefing(spec, cwd, "thread-id");
	assert.match(legacy, /## 5[^\n]*\nold context/);
	assert.doesNotMatch(legacy, /## 9 上游交接/);
	const brief = buildBriefing({ ...spec, handoff }, cwd, "thread-id", undefined, "old memory");
	assert.doesNotMatch(brief, /old context|old memory/);
	assert.match(brief, /## 8 会话[\s\S]*## 9 上游交接/);
	assert.ok(brief.endsWith(renderHandoff(handoff)));
});

test("handoff artifact and terminal receipt share the run-scoped id", (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "handoff-receipt-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const written = writeHandoff(runDir, "run-test", "backend", handoff);
	assert.deepEqual(written, { id: "h-run-test-1" });
	assert.deepEqual(JSON.parse(readFileSync(join(runDir, "handoff/h-run-test-1.json"), "utf8")), {
		...handoff,
		id: "h-run-test-1",
		to: "backend",
	});
	const result = { ...skipResult("handoff", "skipped"), runDir };
	assert.equal(Object.hasOwn(buildReceipt("run-test", result)!, "handoffId"), false);
	const receipt = buildReceipt("run-test", { ...result, handoffId: "h-run-test-1" }, { task: "Check response", handoff });
	assert.equal(receipt?.handoffId, "h-run-test-1");
	assert.equal(receipt?.confidence, "verified");
});
