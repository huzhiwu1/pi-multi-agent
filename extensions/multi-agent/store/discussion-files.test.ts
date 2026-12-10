import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Position } from "../core/discussion.js";
import {
	appendPosition,
	discussionDir,
	positionKey,
	readDecision,
	readDiscussionManifest,
	readRoundPositions,
	writeDecision,
	writeDiscussionManifest,
} from "./discussion-files.js";

/**
 * 存储层的用例只锁三件会丢数据的事：幂等键、原子写、半截行。
 * 它们出错时上层看起来一切正常（讨论照跑、裁决照写），只有被杀后恢复才暴露——所以必须在存储层单独验。
 */
function makeDir(t: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "discussion-files-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return join(root, "run-1", "discussion");
}

const position = (agentId: string, claim = "引入状态机"): Position => ({
	agentId,
	round: 1,
	claim,
	evidence: ["e1"],
	risks: [],
	verdict: "agree",
	confidence: 0.7,
	answered: [],
});

test("T6 幂等：同 (round, agent) 重复写入只留一条，不同参与方各占一行", (t) => {
	const dir = makeDir(t);
	assert.equal(appendPosition(dir, 1, position("codex")), true);
	assert.equal(appendPosition(dir, 1, position("codex", "换了主张也不算新立场")), false, "同 round+agent 的第二次写入必须被忽略");
	assert.equal(appendPosition(dir, 1, position("qoder")), true);
	assert.equal(appendPosition(dir, 2, position("codex")), true, "不同轮次是不同的幂等键");
	assert.deepEqual(
		readRoundPositions(dir, 1).map((entry) => entry.agentId),
		["codex", "qoder"],
	);
	assert.equal(readRoundPositions(dir, 1)[0].claim, "引入状态机", "先到货的立场不会被后来的覆盖");
	assert.equal(readRoundPositions(dir, 2).length, 1);
	assert.equal(positionKey(1, "codex") === positionKey(2, "codex"), false);
	assert.equal(readRoundPositions(dir, 3).length, 0, "还没有第 3 轮的文件时按空处理");
});

test("T6b 写到一半被杀：jsonl 末尾的半截行不算一条立场，恢复时该方会被重新派发", (t) => {
	const dir = makeDir(t);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "r1.jsonl"), `${JSON.stringify(position("codex"))}\n${JSON.stringify(position("qoder")).slice(0, 20)}`);
	assert.deepEqual(
		readRoundPositions(dir, 1).map((entry) => entry.agentId),
		["codex"],
	);
	assert.equal(appendPosition(dir, 1, position("qoder")), true);
	assert.equal(
		readFileSync(join(dir, "r1.jsonl"), "utf8")
			.split("\n")
			.filter((line) => line.trim()).length,
		2,
	);
});

test("manifest 与 decision 都是原子写：写完不留 .tmp，读回的内容与写入一致", (t) => {
	const runsDir = mkdtempSync(join(tmpdir(), "discussion-atomic-"));
	t.after(() => rmSync(runsDir, { recursive: true, force: true }));
	const dir = discussionDir(runsDir, "run-9");
	assert.equal(readDiscussionManifest(dir), undefined, "还没有讨论时返回 undefined");
	assert.equal(readDecision(dir), undefined);
	const manifest = {
		schemaVersion: 1 as const,
		runId: "run-9",
		agenda: { problem: "要不要引入状态机", options: ["引入状态机"], criteria: ["一周内可上线"], mustAnswer: ["回滚成本？"] },
		factPack: { evidence: [{ id: "e1", ref: "src/a.ts:12" }] },
		participants: [{ profile: "codex", model: "m-1", lens: "implementer" as const }],
		limits: { maxRounds: 2, decideDeadlineSec: 600 },
		round: 1,
		state: "round1" as const,
		createdAt: 1,
		updatedAt: 1,
		dispatches: 1,
	};
	writeDiscussionManifest(dir, manifest);
	writeDecision(dir, {
		decision: "引入状态机",
		rationale: [{ text: "依据", evidenceId: "e1" }],
		disagreements: [],
		flipConditions: ["出现新证据"],
		participants: [],
		budget: { rounds: 1, dispatches: 1, durationMs: 1 },
		decidedBy: "main-agent",
		decisionSource: "consensus",
	});
	assert.deepEqual(readDiscussionManifest(dir), manifest);
	assert.equal(readDecision(dir)?.decision, "引入状态机");
	assert.deepEqual(
		readdirSync(dir).filter((name) => name.endsWith(".tmp")),
		[],
		"rename 之后不残留 .tmp",
	);
});
