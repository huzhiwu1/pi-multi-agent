import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readDecision } from "../store/discussion-files.js";
import { answerDecisionQuestion } from "./decision-answer.js";

/**
 * 待裁决作答 = 一次真实的裁决落盘。
 *
 * 两个必须保住的性质：
 * 1. **校验不过要保持 open**——否则用户一次手误（写了不在候选里的词）就把整场讨论永久卡住；
 * 2. 成功时决策卡上写的是 `decidedBy="user"`，事后能看出这是人拍的板，不是主 agent 也不是规则聚合。
 */
function fixture(t: { after: (fn: () => void) => void }) {
	const dir = mkdtempSync(join(tmpdir(), "decision-answer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const manifest = {
		schemaVersion: 1,
		runId: "run-1",
		state: "awaiting-decision",
		awaitingSince: Date.now(),
		round: 1,
		limits: { rounds: 2, participants: 2, maxTokensPerTurn: 400, decideDeadlineSec: 600 },
		agenda: {
			problem: "要不要引入状态机？",
			options: ["引入状态机", "沿用轮询+超时"],
			criteria: ["不破坏 WS 契约"],
			mustAnswer: ["q1"],
		},
		factPack: { evidence: [{ id: "e1", ref: "src/a.ts:12" }] },
		participants: [
			{ profile: "codex-be", model: "gpt-6.2-sol", lens: "implementer" },
			{ profile: "qoder-fe", model: "DeepSeek-V4-Pro", lens: "reviewer" },
		],
		dispatches: 2,
		startedAt: Date.now() - 1000,
	};
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
	const positions = [
		{
			agentId: "codex-be",
			round: 1,
			claim: "引入状态机",
			evidence: ["e1"],
			risks: ["双写"],
			verdict: "agree",
			confidence: 0.7,
			answered: [{ qid: "q1", answer: "小" }],
		},
		{
			agentId: "qoder-fe",
			round: 1,
			claim: "沿用轮询+超时",
			evidence: ["e1"],
			risks: ["延迟"],
			verdict: "disagree",
			confidence: 0.6,
			answered: [{ qid: "q1", answer: "大" }],
		},
	];
	writeFileSync(join(dir, "r1.jsonl"), `${positions.map((p) => JSON.stringify(p)).join("\n")}\n`);
	const answered: { questionId: string; answer: string }[] = [];
	const questions = {
		markAnswered: (questionId: string, answer: string) => answered.push({ questionId, answer }),
	} as never;
	return { dir, questions, answered };
}

test("选项作答 → 决策卡 decidedBy=user，且问题被标记已答", async (t) => {
	const f = fixture(t);
	const result = await answerDecisionQuestion(f.questions, { runId: "run-1", questionId: "d-1", discussionDir: f.dir }, "引入状态机");
	const decision = readDecision(f.dir)!;
	assert.equal(decision.decidedBy, "user");
	assert.equal(decision.decision, "引入状态机");
	assert.equal(decision.disagreements[0]?.agentId, "qoder-fe", "少数派必须自动收录");
	assert.deepEqual(f.answered, [{ questionId: "d-1", answer: "引入状态机" }]);
	assert.match(String(result.lastMessage), /引入状态机/);
});

test("自由描述不匹配候选 → 抛错且不写决策卡（问题保持待答）", async (t) => {
	const f = fixture(t);
	await assert.rejects(
		() => answerDecisionQuestion(f.questions, { runId: "run-1", questionId: "d-1", discussionDir: f.dir }, "我觉得都行吧"),
		/裁决被拒/,
	);
	assert.equal(readDecision(f.dir), undefined, "校验不过不能落盘");
	assert.deepEqual(f.answered, [], "没写成功就不能把问题标成已答");
});
