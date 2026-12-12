import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunResult } from "./types.js";
import { repairReport, shouldRepair } from "./report-repair.js";
import { parseAgentReport, reportContractViolations, skipResult } from "../ui/report.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";

const invalid = { ...skipResult("report", ""), status: "completed" as const, threadId: "original-thread", lastMessage: "not JSON" };
const fixed = JSON.stringify({
	status: "completed",
	summary: "done",
	report: "details",
	changedFiles: [],
	tests: "",
	blocker: "",
	nextStep: "",
	firstError: null,
	evidence: [],
	commands: [],
});

test("invalid JSON triggers same-thread re-report and preserves the initial attempt evidence", async () => {
	const original = { ...invalid, commands: [{ command: "verify", exitCode: 0 }] };
	const result = await repairReport(
		original,
		(candidate) => reportContractViolations(candidate.lastMessage),
		async (thread, prompt, attempt) => {
			assert.equal(thread, original.threadId);
			assert.equal(attempt, 1);
			assert.match(prompt, /禁止调用工具、修改文件、重新执行任务/);
			return { ...invalid, lastMessage: fixed };
		},
		parseAgentReport,
	);
	assert.deepEqual(result.commands, original.commands);
	assert.equal(result.structured?.summary, "done");
	assert.equal(result.reportRepairs?.attempts, 1);
	assert.match(result.reportRepairs!.lastError, /JSON/);
});

test("failed repairs update the prompt and cap same-thread dispatches at three", async () => {
	const prompts: string[] = [];
	const result = await repairReport(
		invalid,
		(candidate) => [candidate.lastMessage],
		async (thread, prompt, attempt) => {
			assert.equal(thread, invalid.threadId);
			prompts.push(prompt);
			return { ...invalid, lastMessage: `{"summary":"attempt ${attempt}"}` };
		},
		parseAgentReport,
	);
	assert.equal(prompts.length, 3);
	assert.match(prompts[2], /attempt 2/);
	assert.equal(result.structured?.summary, "attempt 3");
	assert.match(result.error ?? "", /report-not-completed/);
});

test("report repair skips valid reports, cancelled signals, timeouts, missing threads and transport failures", () => {
	assert.equal(shouldRepair(invalid, []), false);
	assert.equal(shouldRepair(invalid, ["invalid"], AbortSignal.abort()), false);
	const failures: Partial<RunResult>[] = [
		{ status: "timeout" },
		{ threadId: undefined },
		{ bridgeError: "disconnect" },
		{ status: "aborted" },
	];
	for (const failure of failures) assert.equal(shouldRepair({ ...invalid, ...failure }, ["invalid"]), false);
});

test("orchestrator events show one task turn, read-only resume, and one host verify", async (context) => {
	const { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { spawnSync } = await import("node:child_process");
	const { createExtensionState } = await import("../app/state.js");
	const { createOrchestrator } = await import("../run/orchestrator.js");
	const root = mkdtempSync(join(tmpdir(), "report-repair-test-"));
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const oldValidate = process.env.PI_CODEX_VALIDATE;
	process.env.PI_CODEX_VALIDATE = "1";
	context.after(() => {
		if (oldValidate === undefined) delete process.env.PI_CODEX_VALIDATE;
		else process.env.PI_CODEX_VALIDATE = oldValidate;
	});
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd }).status, 0);
	const fake = join(root, "fake-codex");
	const calls = join(root, "calls.jsonl");
	const verifies = join(root, "verifies");
	writeFileSync(
		fake,
		`#!${process.execPath}
${APP_SERVER_FIXTURE_PRELUDE}
const {appendFileSync,writeFileSync}=require("node:fs");
const args=process.argv.slice(2);
const resumed=args.includes("resume");
const thread="56a2713d-2f04-4e60-8c22-59e97b961804";
appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+"\\n");
const text=resumed?${JSON.stringify(fixed)}:"invalid JSON";
writeFileSync(args[args.indexOf("-o")+1],text);
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text}}));
console.log(JSON.stringify({type:"thread.started",thread_id:thread}));
console.log(JSON.stringify({type:"turn.completed"}));
}
`,
		{ mode: 0o755 },
	);
	const state = createExtensionState();
	context.after(() => state.appServerPool?.closeAll());
	const { runBatch } = createOrchestrator(state.board);
	const [result] = await runBatch({
		task: {
			task: "Inspect report",
			transport: "app-server",
			binPath: fake,
			sandbox: "workspace",
			verify: `echo verify >> "${verifies}"`,
		},
		baseCwd: cwd,
	});
	context.after(() => {
		if (result.runDir) rmSync(result.runDir, { recursive: true, force: true });
	});
	assert.equal(result.status, "completed", result.error);
	assert.equal(result.reportRepairs?.attempts, 1);
	const invocations = readFileSync(calls, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as string[]);
	assert.equal(invocations.length, 2);
	assert.equal(invocations[0].includes("resume"), false);
	for (const argv of invocations) {
		assert.ok(argv.includes("--output-schema"));
		const schema = JSON.parse(readFileSync(argv[argv.indexOf("--output-schema") + 1], "utf8"));
		assert.equal(schema.properties.changedFiles.items.type, "object");
		assert.deepEqual(schema.properties.changedFiles.items.properties.lines.type, ["array", "null"]);
		assert.ok(schema.required.includes("firstError"));
	}
	assert.equal(invocations[1][invocations[1].indexOf("resume") + 1], result.threadId);
	assert.equal(invocations[1][invocations[1].indexOf("-s") + 1], "read-only");
	assert.match(readFileSync(join(result.runDir, "events.jsonl"), "utf8"), /turn.finished/);
	assert.match(readFileSync(join(result.runDir, "report-repair-1", "events.jsonl"), "utf8"), /turn.finished/);
	assert.equal(readFileSync(join(result.runDir, "last.md"), "utf8"), "invalid JSON");
	assert.equal(readFileSync(verifies, "utf8"), "verify\n");
	const receipt = JSON.parse(readFileSync(join(result.runDir, "receipt.json"), "utf8"));
	assert.equal(receipt.reportRepairs.attempts, 1);
	assert.equal(receipt.schemaVersion, 2);
});
