import { createRunnerSettlement } from "../run/runner-settlement.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Board, SpawnArgs } from "../core/types.js";
import { readCheckpoint } from "../store/checkpoint.js";
import { readHeartbeat } from "../store/heartbeat.js";
import { createRunner } from "./runner.js";

test("fake CLI run writes stage heartbeats and a tool checkpoint", async (context) => {
	const runDir = mkdtempSync(join(tmpdir(), "runner-heartbeat-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const outputPath = join(runDir, "last.md");
	const observedPath = join(runDir, "observed-phases.json");
	const scriptPath = join(runDir, "fake-cli.cjs");
	const script = `
		const fs = require('node:fs');
		const output = process.argv[process.argv.indexOf('-o') + 1];
		const runDir = require('node:path').dirname(output);
		const observedPath = ${JSON.stringify(observedPath)};
		const phases = [];
		const watch = setInterval(() => {
			try { const phase = JSON.parse(fs.readFileSync(runDir + '/heartbeat.json', 'utf8')).phase; if (phases[phases.length - 1] !== phase) phases.push(phase); } catch {}
		}, 2);
		const emit = async event => { console.log(JSON.stringify(event)); await new Promise(resolve => setTimeout(resolve, 35)); };
		(async () => {
			await emit({type:'thread.started',thread_id:'12345678-1234-1234-1234-123456789abc'});
			await emit({type:'turn.started'});
			await emit({type:'item.started',item:{type:'command_execution',command:'cat src/example.ts'}});
			await emit({type:'item.completed',item:{type:'command_execution',command:'cat src/example.ts',exit_code:0}});
			const answer = JSON.stringify({status:'completed',summary:'done',report:'evidence',changedFiles:[],tests:'',blocker:'',nextStep:''});
			await emit({type:'item.completed',item:{type:'agent_message',text:answer}});
			await emit({type:'turn.completed'});
			fs.writeFileSync(output, answer);
			await new Promise(resolve => setTimeout(resolve, 90));
			clearInterval(watch); fs.writeFileSync(observedPath, JSON.stringify(phases));
		})();`;
	writeFileSync(scriptPath, script);
	const board: Board = {
		boardDraw() {},
		boardFlush() {},
		boardAdd() {},
		boardDone() {},
		boardAction() {},
	};
	const args: SpawnArgs = {
		argv: [scriptPath, "-o", outputPath],
		prompt: "",
		promptViaStdin: false,
		cwd: runDir,
		runDir,
		timeoutMs: 5000,
		label: "heartbeat",
		sandboxLabel: "read",
		agent: "codex",
		binPath: process.execPath,
	};
	const result = await createRunner(board, undefined, undefined, createRunnerSettlement()).runCodex(args);
	const observed = JSON.parse(readFileSync(observedPath, "utf8")) as string[];
	assert.ok(new Set(observed).size >= 3, `observed phases: ${observed.join(", ")}`);
	assert.equal(readHeartbeat(result.runDir)?.phase, "ended");
	assert.equal(readCheckpoint(result.runDir)?.lastPhase, "tool");
	assert.equal(readCheckpoint(result.runDir)?.lastToolCall, "cat src/example.ts");
	assert.ok(dirname(outputPath) === result.runDir);
});
