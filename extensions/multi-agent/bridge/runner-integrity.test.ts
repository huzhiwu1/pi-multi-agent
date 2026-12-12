import { createRunnerSettlement } from "../run/runner-settlement.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { Board, RunResult, SpawnArgs } from "../core/types.js";
import { MAX_RUN_BYTES } from "../core/config.js";
import { readReportArtifact } from "../store/runs.js";
import { createRunner } from "./runner.js";

const board: Board = { boardDraw() {}, boardFlush() {}, boardAdd() {}, boardDone() {}, boardAction() {} };

function fixture(context: TestContext, script: string, overrides: Partial<SpawnArgs> = {}) {
	const runDir = mkdtempSync(join(tmpdir(), "runner-integrity-"));
	context.after(() => rmSync(runDir, { recursive: true, force: true }));
	const args: SpawnArgs = {
		argv: ["-e", script],
		prompt: "",
		promptViaStdin: false,
		cwd: runDir,
		runDir,
		timeoutMs: 5000,
		label: "integrity",
		sandboxLabel: "read",
		agent: "qoder",
		binPath: process.execPath,
		...overrides,
	};
	return { args, run: () => createRunner(board, undefined, undefined, createRunnerSettlement()).runCodex(args) };
}

function finalScript(raw: string): string {
	return `console.log(JSON.stringify({type:'result',result:${JSON.stringify(raw)}}));`;
}

function assertRunMetadata(result: RunResult): void {
	assert.ok(result.integrity);
	assert.equal(result.integrity.partial, !result.integrity.complete);
	const meta = JSON.parse(readFileSync(join(result.runDir, "meta.json"), "utf8"));
	assert.deepEqual(meta.integrity, result.integrity);
	assert.equal(meta.truncated, result.truncated);
	assert.equal(existsSync(join(result.runDir, "result.json")), false);
	for (const artifact of result.integrity.artifacts) {
		const bytes = readFileSync(artifact.path);
		assert.equal(bytes.length, artifact.bytes);
		assert.equal(createHash("sha256").update(bytes).digest("hex"), artifact.sha256);
	}
}

for (const [name, raw, body] of [
	["structured", JSON.stringify({ status: "completed", summary: "摘要", report: "证据😀\n|数据|结论|" }), "证据😀\n|数据|结论|"],
	["prose", "完整散文😀\n验证命令与风险", "完整散文😀\n验证命令与风险"],
	["malformed JSON", '{"report":"尚未闭合😀', '{"report":"尚未闭合😀'],
] as const) {
	test(`runner persists ${name}, code points and verified raw bytes`, async (context) => {
		const result = await fixture(context, finalScript(raw)).run();
		assert.equal(result.status, "completed");
		assert.equal(result.integrity?.complete, true);
		assert.equal(result.integrity?.reportChars, [...body].length);
		assert.equal(readReportArtifact(result), body);
		assert.equal(readFileSync(join(result.runDir, "last.md"), "utf8"), raw);
		assert.equal(readFileSync(join(result.runDir, "commands.json"), "utf8"), "[]");
		assertRunMetadata(result);
	});
}

const completedRaw = JSON.stringify({ status: "completed", summary: "收到部分", report: "现有证据" });
for (const scenario of ["exit143", "timeout", "null-exit", "capped", "assistant-only", "final-then-failed", "aborted"] as const) {
	test(`Qoder ${scenario} cannot promote model completed to host completeness`, async (context) => {
		const assistant = `console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:${JSON.stringify(completedRaw)}}]}}));`;
		const ending =
			scenario === "exit143"
				? "process.exitCode=143;"
				: scenario === "null-exit"
					? "process.kill(process.pid,'SIGTERM');"
					: scenario === "final-then-failed"
						? `${finalScript(completedRaw)}process.exitCode=7;`
						: scenario === "capped"
							? "console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'Read'}]}}));setInterval(()=>{},1000);"
							: ["timeout", "aborted"].includes(scenario)
								? "setInterval(()=>{},1000);"
								: "";
		const controller = new AbortController();
		const runner = fixture(context, assistant + ending, {
			timeoutMs: scenario === "timeout" ? 500 : 5000,
			reportOnly: scenario === "capped",
			signal: controller.signal,
			onProgress: () => {
				if (scenario === "aborted") controller.abort();
			},
		});
		const result = await runner.run();
		const expectedStatus =
			scenario === "assistant-only" ? "completed" : ["timeout", "capped", "aborted"].includes(scenario) ? scenario : "failed";
		assert.equal(result.status, expectedStatus);
		assert.equal(result.structured?.status, "completed");
		assert.equal(result.integrity?.status, expectedStatus);
		assert.equal(result.integrity?.partial, true);
		assert.equal(result.integrity?.complete, false);
		assert.equal(
			result.exitCode,
			scenario === "exit143" ? 143 : scenario === "assistant-only" ? 0 : scenario === "final-then-failed" ? 7 : null,
		);
		assert.equal(readReportArtifact(result), "现有证据");
		assertRunMetadata(result);
	});
}

test("normal blocked is complete, while model partial stays incomplete", async (context) => {
	for (const status of ["blocked", "partial"] as const) {
		const result = await fixture(context, finalScript(JSON.stringify({ status, summary: "结论", report: "证据" }))).run();
		assert.equal(result.status, "completed");
		assert.equal(result.integrity?.complete, status === "blocked");
		assertRunMetadata(result);
	}
});

test("Codex keeps conflicting last.md and stdout, with authoritative canonical body and legacy structured parsing", async (context) => {
	const disk = ` \n${JSON.stringify({ status: "completed", summary: "磁盘结论", report: "磁盘证据😀" })}\n`;
	const streamed = JSON.stringify({ status: "completed", summary: "流结论", report: "流证据" });
	const script = `require('node:fs').writeFileSync('last.md',${JSON.stringify(disk)});console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(streamed)}}}));console.log(JSON.stringify({type:'turn.completed'}));`;
	const result = await fixture(context, script, { agent: "codex" }).run();
	assert.equal(result.status, "completed");
	assert.equal(result.structured?.report, "流证据");
	assert.equal(readReportArtifact(result), "磁盘证据😀");
	assert.equal(readFileSync(join(result.runDir, "last.md"), "utf8"), disk);
	assert.equal(readFileSync(join(result.runDir, "response.md"), "utf8"), streamed);
	assert.equal(result.integrity?.partial, true);
	assertRunMetadata(result);
});

test("artifact write failure cannot promise a complete persisted report", async (context) => {
	const runner = fixture(context, finalScript("收到的正文"));
	mkdirSync(join(runner.args.runDir, "report.md"));
	const result = await runner.run();
	assert.equal(result.integrity?.partial, true);
	assert.equal(result.integrity?.complete, false);
	assert.match(result.bridgeError!, /report artifact persistence failed/);
	assert.ok(!result.integrity?.artifacts.some((artifact) => artifact.kind === "report"));
	assert.ok(readdirSync(result.runDir).every((name) => !name.endsWith(".tmp")));
	assertRunMetadata(result);
});

for (const scenario of ["events-overflow-rotates", "events-overflow-multibyte", "oversized-final"] as const) {
	test(`event log rotates instead of stopping (${scenario})`, async (context) => {
		const finalLine = JSON.stringify({ type: "result", result: "final evidence" }) + "\n";
		const script =
			scenario === "oversized-final"
				? `console.log(JSON.stringify({type:'result',result:'evidence'.repeat(${MAX_RUN_BYTES})}));`
				: `for(let i=0;i<400;i++)console.log(${scenario === "events-overflow-multibyte" ? `'中'.repeat(600)` : `'p'.repeat(2000)`});process.stdout.write(${JSON.stringify(finalLine)});console.log('extra');`;
		const runner = fixture(context, script);
		const result = await runner.run();
		const current = join(result.runDir, "events.jsonl");
		const segment = join(result.runDir, "events.1.jsonl");
		if (scenario === "oversized-final") {
			// 单行就超上限（巨型 JSON 答复）：只能真的截断，并如实标记；这不算轮转
			assert.equal(existsSync(segment), false, "单行超限不该伪造分段");
			assert.equal(statSync(current).size <= MAX_RUN_BYTES, true);
			assert.equal(result.truncated, true);
			assert.ok(readFileSync(current, "utf8").includes("pi.truncated"));
		} else {
			// R4：多行累积超上限是**换段**，不是停写；最终答复必须落在当前段里
			assert.ok(existsSync(segment), "超过上限后应该轮转出 events.1.jsonl");
			assert.ok(statSync(segment).size <= MAX_RUN_BYTES, "分段本身不超过上限");
			assert.ok(statSync(current).size <= MAX_RUN_BYTES);
			assert.equal(result.truncated, false, "轮转不是截断，不该标 truncated");
			const merged = readFileSync(segment, "utf8") + readFileSync(current, "utf8");
			assert.ok(merged.includes("final evidence"), "轮转后最终答复仍要落盘");
		}
		assert.equal(readReportArtifact(result), scenario === "oversized-final" ? "evidence".repeat(MAX_RUN_BYTES) : "final evidence");
		assertRunMetadata(result);
	});
}
