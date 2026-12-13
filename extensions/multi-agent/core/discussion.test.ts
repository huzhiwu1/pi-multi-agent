import assert from "node:assert/strict";
import { test } from "node:test";
import {
	aggregateByRule,
	converged,
	LIMITS,
	projectDecision,
	projectDigest,
	shouldStop,
	validateDecision,
	validateParticipants,
	validatePosition,
	type Decision,
	type DiscussAgenda,
	type Participant,
	type Position,
} from "./discussion.js";

/**
 * 讨论的核心价值是"判得准不准"，所以全部判据都做成纯函数并用例穷举：
 * 收敛、降级、证据越界、裁判失手、空话结论。这些分支靠真派发去碰是碰不全的。
 */
const agenda: DiscussAgenda = {
	problem: "侧边栏等待回复要不要引入状态机？",
	options: ["引入状态机", "沿用轮询+超时", "no-decision"],
	criteria: ["不破坏现有 WS 契约", "一周内可上线"],
	mustAnswer: ["对现有契约的破坏面多大？", "回滚成本？"],
};
const ids = new Set(["e1", "e2", "e3"]);
const pos = (over: Partial<Position> = {}): Position => ({
	agentId: "codex-be",
	round: 1,
	claim: "引入状态机",
	evidence: ["e1"],
	risks: ["迁移期双写"],
	verdict: "agree",
	confidence: 0.7,
	answered: [
		{ qid: "q1", answer: "小" },
		{ qid: "q2", answer: "低" },
	],
	...over,
});

test("T17 参与方：至少两方、两两模型不同、lens 不同", () => {
	const base: Participant[] = [
		{ profile: "codex", model: "gpt-6.2-sol", lens: "implementer" },
		{ profile: "qoder-fe", model: "DeepSeek-V4-Pro", lens: "reviewer" },
	];
	assert.equal(validateParticipants(base).ok, true);
	const sameModel = validateParticipants([base[0], { ...base[1], model: "gpt-6.2-sol" }]);
	assert.equal(sameModel.ok, false);
	assert.match(String((sameModel as { error: string }).error), /不同模型|自问自答/);
	assert.equal(validateParticipants([base[0]]).ok, false, "单方不成讨论");
	assert.equal(validateParticipants([base[0], { ...base[1], lens: "implementer" }]).ok, false, "同 lens 等于同一视角说两遍");
});

test("T17b 超过上限要拒绝；两方是默认、账户多可加", () => {
	const make = (n: number) =>
		Array.from({ length: n }, (_, i) => ({
			profile: `p${i}`,
			model: `m${i}`,
			lens: (["implementer", "reviewer", "risk", "user-advocate"] as const)[i % 4],
		}));
	assert.equal(validateParticipants(make(3)).ok, true);
	assert.equal(validateParticipants(make(5), 4).ok, false);
	assert.equal(validateParticipants(make(3), 4).ok, true);
});

test("T2 立场校验：五字段、必答覆盖、证据白名单、改立场必须带新证据", () => {
	assert.deepEqual(validatePosition(pos(), agenda, ids), []);
	const missingAnswers = validatePosition(pos({ answered: [] }), agenda, ids);
	assert.match(missingAnswers.join("；"), /必答项未覆盖/);
	const badEvidence = validatePosition(pos({ evidence: ["e9"] }), agenda, ids);
	assert.match(badEvidence.join("；"), /不在事实包里/);
	const changedWithoutEvidence = validatePosition(
		pos({ round: 2, changedFrom: { verdict: "disagree", why: "改主意" } as never }),
		agenda,
		ids,
	);
	assert.match(changedWithoutEvidence.join("；"), /newEvidence/);
	const okChange = validatePosition(
		pos({ round: 2, verdict: "disagree", changedFrom: { verdict: "disagree", why: "看到新数据", newEvidence: "e3" } }),
		agenda,
		ids,
	);
	assert.deepEqual(okChange, []);
});

test("T1 收敛判定：全员一致才算；uncertain 不算共识；失败方不参与", () => {
	assert.equal(converged([pos(), pos({ agentId: "b" })]), true);
	assert.equal(converged([pos(), pos({ agentId: "b", verdict: "disagree" })]), false);
	assert.equal(converged([pos({ verdict: "uncertain" }), pos({ agentId: "b", verdict: "uncertain" })]), false, "都不知道不是共识");
	assert.equal(converged([pos(), pos({ agentId: "b", status: "failed" })]), false, "只剩一方不算收敛");
});

test("T4/T15 停轮判定：收敛、轮数上限、存活不足三种停法", () => {
	assert.equal(shouldStop(1, [pos(), pos({ agentId: "b" })], 2).reason, "converged");
	assert.equal(shouldStop(2, [pos(), pos({ agentId: "b", verdict: "disagree" })], 2).reason, "max-rounds");
	assert.equal(shouldStop(1, [pos(), pos({ agentId: "b", status: "failed" })], 2).reason, "degraded");
	assert.equal(shouldStop(1, [pos(), pos({ agentId: "b", verdict: "disagree" })], 2).reason, "continue");
});

test("T8 降级：存活不足时规则聚合仍给结论，并标 degraded", () => {
	const decision = aggregateByRule([pos(), pos({ agentId: "b", status: "failed" })], agenda, {
		rounds: 1,
		dispatches: 2,
		durationMs: 1000,
	});
	assert.equal(decision.decidedBy, "rule-based");
	assert.equal(decision.decisionSource, "degraded");
	assert.match(projectDecision(decision), /非共识/);
});

test("T5 少数派必须被收录；平票只能 no-decision（规则聚合）", () => {
	const split = [pos(), pos({ agentId: "b", verdict: "disagree", claim: "沿用轮询+超时" })];
	const decision = aggregateByRule(split, agenda, { rounds: 1, dispatches: 2, durationMs: 1 });
	assert.equal(decision.decision, "no-decision", "1:1 平票不许硬判");
	assert.match(decision.flipConditions.join("；"), /平票/);
	assert.equal(decision.disagreements.length, 1, "少数派要出现在分歧里");
});

test("反向（评审 set1 high）：多数是 disagree 时规则聚合不许把反对 claim 当结论", () => {
	// 2 个反对 + 1 个赞成：topVerdict=disagree，旧实现会把某条反对 claim 写成 decision——
	// 结论与投票相反，而且那条 claim 通常不是任何一个候选项。
	const against = [
		pos({ agentId: "a", verdict: "disagree", claim: "别引入状态机" }),
		pos({ agentId: "b", verdict: "disagree", claim: "沿用轮询就够" }),
		pos({ agentId: "c", verdict: "agree" }),
	];
	const decision = aggregateByRule(against, agenda, { rounds: 2, dispatches: 3, durationMs: 1 });
	assert.equal(decision.decision, "no-decision", "多数反对 ≠ 采纳某条反对文案");
	assert.ok(decision.disagreements.length > 0, "反对意见仍要收录");
});

test("T12 裁判：依据越界 / 结论不在候选 / 空话 / 漏收反对 都要被拒", () => {
	const positions = [pos(), pos({ agentId: "b", verdict: "disagree", claim: "沿用轮询+超时" })];
	const good: Decision = {
		decision: "引入状态机",
		rationale: [{ text: "破坏面小", evidenceId: "e1" }],
		disagreements: [{ agentId: "b", point: "迁移期风险", needsHuman: false }],
		flipConditions: ["出现线上双写冲突"],
		participants: [
			{ agentId: "codex-be", verdict: "agree" },
			{ agentId: "qoder-fe", verdict: "disagree" },
		],
		budget: { rounds: 2, dispatches: 4, durationMs: 1000 },
		decidedBy: "main-agent",
		decisionSource: "judge",
	};
	assert.deepEqual(validateDecision(good, agenda, ids, positions), []);

	const badEvidence = validateDecision({ ...good, rationale: [{ text: "x", evidenceId: "e9" }] }, agenda, ids, positions);
	assert.match(badEvidence.join("；"), /不存在的证据/);
	const badOption = validateDecision({ ...good, decision: "随便" }, agenda, ids, positions);
	assert.match(badOption.join("；"), /必须是/);
	const empty = validateDecision({ ...good, decision: "综合来看各有利弊" }, agenda, ids, positions);
	assert.match(empty.join("；"), /空话/);
	const missingDisagreement = validateDecision({ ...good, disagreements: [] }, agenda, ids, positions);
	assert.match(missingDisagreement.join("；"), /少数派反对未收录/);
	const noFlip = validateDecision({ ...good, flipConditions: [] }, agenda, ids, positions);
	assert.match(noFlip.join("；"), /flipConditions/);
});

test("T9 投影：L1 纪要丢尾巴而不是截半句；L2 决策卡首行标出处", () => {
	const many = Array.from({ length: 12 }, (_, i) =>
		pos({ agentId: `agent-${i}`, claim: "引入状态机".repeat(40), evidence: ["e1", "e2"] }),
	);
	const digest = projectDigest(many, agenda);
	assert.ok(digest.includes("问题："), "问题必须在最前面");
	assert.match(digest, /其余立场见 \/codex log/, "截断要显式说明");
	assert.ok(digest.length > 0);
	const decision = aggregateByRule([pos(), pos({ agentId: "b" })], agenda, { rounds: 2, dispatches: 4, durationMs: 10 });
	const card = projectDecision(decision);
	assert.match(card, /规则聚合|主 agent 裁决/);
	assert.ok(card.length <= LIMITS.decisionChars * 2 + 64);
});
