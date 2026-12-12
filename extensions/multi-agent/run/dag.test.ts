import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { planDag } from "./dag.js";
import { createExtensionState } from "../app/state.js";
import { createScheduler } from "./scheduler.js";
import { createOrchestrator } from "./orchestrator.js";
import { buildBriefing } from "../ui/brief.js";
import type { TaskSpec } from "../core/types.js";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";
const task = (id: string, needs?: string[]): TaskSpec => ({ id, needs, name: id, task: `read ${id}`, sandbox: "read" });
function setup(t: TestContext, fail = "", verify = "printf verified") {
	const root = mkdtempSync(join(tmpdir(), "bridge-dag-")),
		cwd = join(root, "repo");
	mkdirSync(cwd);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	])
		assert.equal(spawnSync("git", args, { cwd }).status, 0);
	const flags = ["PI_CODEX_VALIDATE", "PI_CODEX_DAG"];
	for (const flag of flags) {
		const before = process.env[flag];
		process.env[flag] = "1";
		t.after(() => {
			if (before === undefined) delete process.env[flag];
			else process.env[flag] = before;
		});
	}
	const bin = join(root, "fake.cjs"),
		log = join(root, "activity.jsonl");
	writeFileSync(
		bin,
		`#!${process.execPath}\n${APP_SERVER_FIXTURE_PRELUDE}\nconst fs = require('node:fs'), path=require('node:path'); const args=process.argv.slice(2), output=args[args.indexOf('-o')+1];
const name=path.basename(path.dirname(output)).match(/-(a|b|c|d|x)-/)[1]; const brief=fs.readFileSync(path.join(path.dirname(output),'briefing.md'),'utf8');
const upstream=brief.split('\\n').filter(line=>line.startsWith('{"taskId"')).map(line=>JSON.parse(line));
const log=${JSON.stringify(log)}; fs.appendFileSync(log,JSON.stringify({name,phase:'start',upstream,verified:upstream.every(p=>JSON.parse(fs.readFileSync(p.validationRef,'utf8')).final.validation.verify.ok)})+'\\n');
process.stdin.resume(); setTimeout(()=>{const report={status:name===${JSON.stringify(fail)}?'blocked':'completed',summary:'summary '+name,report:'evidence',changedFiles:[],tests:'',blocker:'',nextStep:''};
const text=JSON.stringify(report); fs.writeFileSync(output,text); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}})); console.log(JSON.stringify({type:'turn.completed'})); fs.appendFileSync(log,JSON.stringify({name,phase:'end'})+'\\n'); process.exit(0);},100);
}
`,
		{ mode: 0o755 },
	);
	const state = createExtensionState();
	t.after(() => state.appServerPool?.closeAll());
	state.scheduler = createScheduler();
	const specs = [task("c", ["a", "b"]), { ...task("b"), verify }, task("a"), task("x")].map((sp) => ({
		...sp,
		binPath: bin,
		transport: "app-server" as const,
		structured: false,
	}));
	return { cwd, log, specs, state, orchestrator: createOrchestrator(state.board, state) };
}

test("DAG rejects duplicate ids, missing parents, self edges and cycles before launch", async (t) => {
	const f = setup(t);
	for (const specs of [[task("a"), task("a")], [task("a", ["missing"])], [task("a", ["a"])], [task("a", ["b"]), task("b", ["a"])]]) {
		assert.ok(planDag(specs, true, true).error);
		let started = 0;
		const results = await f.orchestrator.runBatch({ tasks: specs, baseCwd: f.cwd, onStarted: () => started++ });
		assert.equal(started, 0);
		assert.ok(results.every((r) => r.status === "skipped"));
	}
});

test("disabled needs and unsupported code DAGs are explicit errors; prerequisites cannot silently disappear", () => {
	assert.match(planDag([task("a", [])], false, false).error!, /PI_CODEX_DAG=0/);
	assert.ok(planDag([task("a"), task("b", ["a"])], true, false).error);
	assert.ok(planDag([{ ...task("a"), sandbox: "workspace" }, task("b", ["a"])], true, true).error);
	assert.ok(planDag([{ ...task("a"), worktree: true }, task("b", ["a"])], true, true).error);
	assert.equal(planDag([task("a"), task("b", ["a"])], true, true).error, undefined);
});

test("A/B run in parallel; C waits for accepted reports and verify, returns in input order with traceable sources", async (t) => {
	const f = setup(t);
	const results = await f.orchestrator.runBatch({ tasks: f.specs, baseCwd: f.cwd });
	assert.ok(
		results.every((r) => r.status === "completed"),
		JSON.stringify(results),
	);
	assert.deepEqual(
		results.map((r) => r.taskId),
		["c", "b", "a", "x"],
	);
	const events = readFileSync(f.log, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.ok(
		events.findIndex((e) => e.name === "a" && e.phase === "start") < events.findIndex((e) => e.name === "b" && e.phase === "end"),
	);
	const child = events.find((e) => e.name === "c" && e.phase === "start");
	assert.equal(child.verified, true);
	assert.deepEqual(
		child.upstream.map((p: any) => p.taskId),
		["a", "b"],
	);
	for (const source of child.upstream) {
		assert.ok(source.runId);
		assert.ok(source.attemptId);
		assert.ok(source.baseCommit);
		assert.match(source.reportRef, /report-attempt-1.md$/);
	}
	const manifest = JSON.parse(readFileSync(results[0].dagManifestRef!, "utf8"));
	assert.equal(manifest.schemaVersion, 1);
	assert.ok(manifest.nodes.every((node: any) => node.status === "accepted"));
});

test("failed parent only blocks descendants, while independent branches finish", async (t) => {
	const f = setup(t, "a"),
		results = await f.orchestrator.runBatch({ tasks: f.specs, baseCwd: f.cwd });
	assert.equal(results[0].status, "skipped");
	assert.deepEqual(results[0].blockedBy, ["a"]);
	assert.equal(results[1].status, "completed");
	assert.equal(results[2].status, "failed");
	assert.equal(results[3].status, "completed");
	const events = readFileSync(f.log, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(
		events.some((e) => e.name === "c"),
		false,
	);
});

test("verify failure prevents a child despite a completed parent report", async (t) => {
	const f = setup(t, "", "exit 9"),
		results = await f.orchestrator.runBatch({ tasks: f.specs, baseCwd: f.cwd });
	assert.equal(results[0].status, "skipped");
	assert.deepEqual(results[0].blockedBy, ["b"]);
	assert.equal(results[1].validation?.verify?.exitCode, 9);
	assert.equal(results[3].status, "completed");
});

test("brief includes only supplied parent summaries and immutable report references", (t) => {
	const f = setup(t);
	const brief = buildBriefing(
		{
			...task("c"),
			upstream: [
				{
					taskId: "a",
					runId: "run-a",
					attemptId: "attempt-a",
					baseCommit: "base",
					summary: "bounded summary",
					reportRef: "/tmp/report.md",
					validationRef: "/tmp/validation.json",
				},
			],
		},
		f.cwd,
	);
	assert.match(brief, /bounded summary/);
	assert.match(brief, /attempt-a/);
	assert.match(brief, /\/tmp\/report.md/);
	assert.equal(brief.includes('"taskId":"b"'), false);
});
