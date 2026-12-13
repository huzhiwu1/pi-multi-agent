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

/**
 * 契约变更（B4 去硬 schema）：这一段原本锁「格式返工」相位——形状不合格就再跑一轮让 agent 重报。
 * 现在形状不再判失败，返工相位已删除（`core/report-repair.ts` 一并删除），所以改成锁**新**契约：
 * ① 传输失败仍然自动重试一次（与形状无关的止血保留）；
 * ② 形状不合格（not-json / 缺字段）不再产生第二次 attempt；
 * ③ 但**安全/验收**仍然硬失败（用 verify 那条用例覆盖，见 validation.test.ts）。
 */
test("传输失败仍自动重试一次；形状不合格不再触发返工（返工相位已删）", async (t) => {
	const f = fixture(t, "transport-repair"),
		[result] = await f.run();
	assert.equal(result.status, "completed", JSON.stringify(result));
	assert.equal(result.attempts, 2, "只该有 initial + transport 两次尝试，没有第三次 repair");
	const calls = readFileSync(f.log, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(calls.length, 2);
	assert.ok(calls[1].args.includes("resume"), "传输重试要复用同一 thread");
	const receipt = JSON.parse(readFileSync(result.validationRef!, "utf8"));
	assert.deepEqual(
		receipt.history.map((item: any) => item.kind),
		["initial", "transport"],
		"history 里不该再出现 repair",
	);
	assert.equal(f.state.scheduler!.snapshot().active, 0);
});

test("反向：形状不合格不再多烧一轮（旧行为是 attempts=2 且判 failed）", async (t) => {
	const f = fixture(t, "invalid"),
		[result] = await f.run();
	assert.equal(result.status, "completed", `格式不再是门槛，实际：${result.status} ${result.error ?? ""}`);
	assert.equal(result.attempts, 1, "不该为了格式再派一次");
	assert.equal(readFileSync(f.log, "utf8").trim().split("\n").length, 1);
	assert.ok((result.validation?.errors.length ?? 0) > 0, "形状问题必须仍留在 validation.errors 里（诊断），只是不再判失败");
});
