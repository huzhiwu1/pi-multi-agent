import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createAttemptBudget } from "./termination.js";
import { createExtensionState } from "../app/state.js";
import { createScheduler } from "../run/scheduler.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { createBridgeEvents } from "./bridge-events.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";
const report = { status: "completed", summary: "done", report: "evidence", changedFiles: [], tests: "", blocker: "", nextStep: "" };
function fixture(t: TestContext, mode: string) {
	const root = mkdtempSync(join(tmpdir(), "bridge-repair-")),
		cwd = join(root, "repo");
	mkdirSync(cwd);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd }).status, 0);
	const before = process.env.PI_CODEX_VALIDATE;
	process.env.PI_CODEX_VALIDATE = "1";
	t.after(() => {
		if (before === undefined) delete process.env.PI_CODEX_VALIDATE;
		else process.env.PI_CODEX_VALIDATE = before;
	});
	const log = join(root, "calls.jsonl"),
		bin = join(root, "fake.cjs");
	writeFileSync(
		bin,
		`#!${process.execPath}\n${APP_SERVER_FIXTURE_PRELUDE}\nconst fs = require('node:fs'); const log=${JSON.stringify(log)}; const mode=${JSON.stringify(mode)};
const args=process.argv.slice(2); const count=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\\n').length:0;
fs.appendFileSync(log,JSON.stringify({args})+'\\n'); const output=args[args.indexOf('-o')+1];
console.log(JSON.stringify({type:'thread.started',thread_id:'12345678-1234-1234-1234-123456789abc'}));
if(mode==='transport-repair' && count===0) { console.log(JSON.stringify({type:'turn.failed',error:{message:'ECONNRESET fetch failed'}})); process.exit(1); }
const fixing=(mode==='transport-repair'?count===2:count===1);
if(mode==='mutation' && fixing) fs.writeFileSync('changed.ts','unauthorized');
if(mode==='webtools' && fixing) console.log(JSON.stringify({type:'item.started',item:{type:'web_search'}}));
if(mode==='tools' && fixing) console.log(JSON.stringify({type:'item.started',item:{type:'command_execution',command:'forbidden'}}));
const text=(fixing && mode!=='invalid')?${JSON.stringify(JSON.stringify(report))}:'not-json';
fs.writeFileSync(output,text); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:10,output_tokens:2}})); process.exit(0);
}
`,
		{ mode: 0o755 },
	);
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	state.scheduler = createScheduler();
	state.bridgeEvents = createBridgeEvents(state.costs, state.scheduler.stop);
	return {
		cwd,
		log,
		state,
		run: () =>
			createOrchestrator(state.board, state).runBatch({
				task: { task: "perform task", transport: "app-server", sandbox: "workspace", binPath: bin, structured: false },
				baseCwd: cwd,
			}),
	};
}

test("one format repair and one transport retry share the three-attempt ceiling", () => {
	const budget = createAttemptBudget();
	assert.equal(budget.take("repair"), false);
	assert.equal(budget.take("initial"), true);
	assert.equal(budget.take("initial"), false);
	assert.equal(budget.take("transport"), true);
	assert.equal(budget.take("repair"), true);
	assert.equal(budget.take("transport"), false);
	assert.equal(budget.take("repair"), false);
	assert.equal(budget.snapshot().total, 3);
});

test("transport failure then format repair yields exactly three receipts and all costs", async (t) => {
	const f = fixture(t, "transport-repair"),
		[result] = await f.run();
	assert.equal(result.status, "completed", JSON.stringify(result));
	assert.equal(result.attempts, 3);
	assert.equal(result.cost?.attempts, 3);
	const calls = readFileSync(f.log, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(calls.length, 3);
	assert.ok(calls[1].args.includes("resume"));
	const repair = calls[2].args as string[];
	assert.equal(repair[repair.indexOf("resume") + 1], result.threadId);
	assert.ok(repair.includes("resume"));
	assert.equal(repair.includes("fork"), false);
	assert.equal(repair.includes("--add-dir"), false);
	assert.equal(repair[repair.indexOf("-s") + 1], "read-only");
	const receipt = JSON.parse(readFileSync(result.validationRef!, "utf8"));
	assert.deepEqual(
		receipt.history.map((item: any) => item.kind),
		["initial", "transport", "repair"],
	);
	assert.equal(new Set(receipt.history.map((item: any) => item.attemptId)).size, 3);
	assert.equal(f.state.scheduler!.snapshot().active, 0);
});

test("repeated invalid reports stop after one repair without an unbounded loop", async (t) => {
	const f = fixture(t, "invalid"),
		[result] = await f.run();
	assert.equal(result.status, "failed");
	assert.equal(result.attempts, 2);
	assert.equal(result.validation?.ok, false);
	assert.equal(readFileSync(f.log, "utf8").trim().split("\n").length, 2);
});

test("format repair cannot release dependencies after changing code", async (t) => {
	const f = fixture(t, "mutation"),
		[result] = await f.run();
	assert.equal(result.status, "failed");
	assert.equal(result.attempts, 2);
	assert.ok(result.validation?.errors.some((error) => error.code === "repair-changed-workspace"));
});

test("format repair has zero tool permission even when the original task permits tools", async (t) => {
	const f = fixture(t, "tools"),
		[result] = await f.run();
	assert.equal(result.status, "failed");
	assert.equal(result.attempts, 2);
	assert.match(result.error ?? "", /report-not-completed.*报告修复派发调用了工具/s);
});

test("format repair rejects non-command tools as well", async (t) => {
	const f = fixture(t, "webtools"),
		[result] = await f.run();
	assert.equal(result.status, "failed");
	assert.equal(result.attempts, 2);
	assert.match(result.error ?? "", /report-not-completed.*报告修复派发调用了工具/s);
});
