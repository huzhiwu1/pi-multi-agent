import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvidenceRef, Participant, Position } from "../core/discussion.js";
import {
	resumeDiscussion,
	decideDiscussion,
	runDiscussion,
	settleDiscussion,
	type DiscussionDispatch,
	type PositionRequest,
} from "./discussion.js";
import { readDecision, readDiscussionManifest, readRoundPositions, writeDiscussionManifest } from "../store/discussion-files.js";
import { parsePositionReport } from "./position-report.js";

/**
 * 编排层的用例全部用注入的假派发：这里要验的是"谁先到、谁失败、被杀之后怎么办"这些顺序问题，
 * 真派发一次要几十秒且结果不可控，反而验不到出错路径。
 */
const agenda = {
	problem: "侧边栏等待回复要不要引入状态机？",
	options: ["引入状态机", "沿用轮询+超时"],
	criteria: ["不破坏现有 WS 契约"],
	mustAnswer: ["回滚成本？"],
};
const evidence: EvidenceRef[] = [
	{ id: "e1", ref: "src/sidebar.ts:12" },
	{ id: "e2", ref: "docs/contract.md:3" },
];
const participants: Participant[] = [
	{ profile: "codex", model: "model-a", lens: "implementer" },
	{ profile: "qoder", model: "model-b", lens: "reviewer" },
];

function position(agentId: string, round: number, verdict: Position["verdict"] = "agree"): Position {
	return {
		agentId,
		round,
		claim: verdict === "agree" ? "引入状态机" : "沿用轮询+超时",
		evidence: ["e1"],
		risks: [],
		verdict,
		confidence: 0.7,
		answered: [{ qid: "q1", answer: "低" }],
	};
}

function makeRunsDir(t: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "discussion-run-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function recordingDispatch(respond: (request: PositionRequest) => Promise<Position> | Position): {
	dispatch: DiscussionDispatch;
	calls: { profile: string; round: number }[];
} {
	const calls: { profile: string; round: number }[] = [];
	return {
		calls,
		dispatch: async (request) => {
			calls.push({ profile: request.participant.profile, round: request.round });
			return respond(request);
		},
	};
}

/** 一轮就结束、双方意见相反的讨论：唯一出口是"等主 agent 裁决"。 */
async function awaitingDecision(t: TestContext, runsDir = makeRunsDir(t)) {
	const run = await runDiscussion({
		runsDir,
		agenda,
		participants,
		evidence,
		limits: { maxRounds: 1 },
		dispatch: async (request) =>
			position(request.participant.profile, request.round, request.participant.profile === "qoder" ? "disagree" : "agree"),
	});
	assert.equal(run.manifest.state, "awaiting-decision");
	return { runsDir, run };
}

const validInput = {
	decision: "引入状态机",
	rationale: [{ text: "契约不需要改", evidenceId: "e1" }],
	disagreements: [{ agentId: "qoder", point: "沿用轮询+超时", needsHuman: false }],
	flipConditions: ["回滚成本高于预期"],
};

test("T21 未裁决时状态是 awaiting-decision：不是完成也不是失败，且没有决策卡", async (t) => {
	const { run } = await awaitingDecision(t);
	assert.equal(run.decision, undefined);
	assert.equal(readDecision(run.dir), undefined);
	assert.equal(readDiscussionManifest(run.dir)?.state, "awaiting-decision");
	assert.match(run.digest ?? "", /codex/);
	assert.match(run.digest ?? "", /qoder/);
});

test("T3 单方失败不阻塞：存活不足时规则聚合给出「非共识」结论并标出失败方", async (t) => {
	const runsDir = makeRunsDir(t);
	const run = await runDiscussion({
		runsDir,
		agenda,
		participants,
		evidence,
		dispatch: async (request) => {
			if (request.participant.profile === "qoder") throw new Error("CLI 超时");
			return position("codex", request.round);
		},
	});
	assert.equal(run.aborted, false);
	assert.equal(run.manifest.state, "decided");
	assert.equal(run.decision?.decisionSource, "degraded");
	assert.equal(run.decision?.decidedBy, "rule-based");
	assert.match(run.decision?.flipConditions.join("；") ?? "", /新证据/);
	assert.deepEqual(
		run.decision?.participants.map((entry) => entry.verdict),
		["agree", "failed"],
	);
	const failedLine = readRoundPositions(run.dir, 1).find((entry) => entry.agentId === "qoder");
	assert.equal(failedLine?.status, "failed");
	assert.match(failedLine?.reason ?? "", /CLI 超时/);
});

test("T3b 三方里一方失败：其余两方到齐就不降级，照常等裁决，决策卡标出失败方", async (t) => {
	const runsDir = makeRunsDir(t);
	const third: Participant = { profile: "third", model: "model-c", lens: "risk" };
	const run = await runDiscussion({
		runsDir,
		agenda,
		participants: [...participants, third],
		evidence,
		limits: { maxRounds: 1 },
		dispatch: async (request) => {
			if (request.participant.profile === "qoder") return { ...position("qoder", request.round), evidence: ["e9"] };
			return position(request.participant.profile, request.round, request.participant.profile === "third" ? "disagree" : "agree");
		},
	});
	assert.equal(run.manifest.state, "awaiting-decision", "两方存活，不进入降级");
	const settled = settleDiscussion({ dir: run.dir, now: (run.manifest.awaitingSince ?? 0) + 600_000 });
	assert.equal(settled.settled, true);
	assert.equal(settled.decision?.decisionSource, "rule-based");
	assert.deepEqual(
		settled.decision?.participants.map((entry) => entry.verdict),
		["agree", "failed", "disagree"],
	);
	assert.equal(readDiscussionManifest(run.dir)?.state, "decided");
});

test("T7 杀进程后恢复：已完成的轮不重跑，只补派未完成的轮", async (t) => {
	const runsDir = makeRunsDir(t);
	const controller = new AbortController();
	const first = recordingDispatch(async (request) => {
		if (request.round === 2) {
			controller.abort();
			return position(request.participant.profile, 2);
		}
		return position(request.participant.profile, 1, request.participant.profile === "qoder" ? "disagree" : "agree");
	});
	const interrupted = await runDiscussion({
		runsDir,
		agenda,
		participants,
		evidence,
		dispatch: first.dispatch,
		signal: controller.signal,
	});
	assert.equal(interrupted.aborted, true);
	assert.deepEqual(
		first.calls.map((call) => call.round),
		[1, 1, 2, 2],
	);
	assert.equal(interrupted.manifest.round, 2);
	assert.equal(existsSync(join(interrupted.dir, "r2.jsonl")), false, "被杀时第 2 轮的立场还没落盘");
	const firstRoundBefore = readFileSync(join(interrupted.dir, "r1.jsonl"), "utf8");

	const second = recordingDispatch(async (request) => position(request.participant.profile, request.round));
	const resumed = await resumeDiscussion({ runsDir, resumeRunId: interrupted.runId, dispatch: second.dispatch });
	assert.deepEqual(
		second.calls.map((call) => call.round),
		[2, 2],
		"第 1 轮已完成，恢复时不再派发",
	);
	assert.equal(readFileSync(join(resumed.dir, "r1.jsonl"), "utf8"), firstRoundBefore, "第 1 轮的立场原样保留");
	assert.equal(resumed.manifest.state, "awaiting-decision");
	// 被中断那一轮的两次派发没有留下结果，不计入 dispatches：它必须恒等于磁盘上的立场条数（SPEC §4.1 对账）。
	assert.equal(resumed.manifest.dispatches, 4);
});

test("恢复时决策卡已存在：直接返回，不再派发", async (t) => {
	const { runsDir, run } = await awaitingDecision(t);
	assert.equal(settleDiscussion({ dir: run.dir, now: (run.manifest.awaitingSince ?? 0) + 600_000 }).settled, true);
	const again = recordingDispatch(async (request) => position(request.participant.profile, request.round));
	const resumed = await resumeDiscussion({ runsDir, resumeRunId: run.runId, dispatch: again.dispatch });
	assert.equal(again.calls.length, 0);
	assert.equal(resumed.decision?.decidedBy, "rule-based");
});

test("T15 Pi 未裁决且超时 → 规则聚合落盘决策卡；未到时限不接管，超时后的裁决被拒", async (t) => {
	const { run } = await awaitingDecision(t);
	const since = run.manifest.awaitingSince ?? 0;
	assert.equal(settleDiscussion({ dir: run.dir, now: since + 599_000 }).reason, "deadline-not-reached");
	assert.equal(readDecision(run.dir), undefined);
	const settled = settleDiscussion({ dir: run.dir, now: since + 600_000 });
	assert.equal(settled.settled, true);
	assert.equal(settled.decision?.decidedBy, "rule-based");
	assert.equal(readDiscussionManifest(run.dir)?.state, "decided");
	const late = decideDiscussion({ dir: run.dir, input: validInput, now: since + 700_000 });
	assert.equal(late.ok, false);
	assert.match(late.error ?? "", /超时/);
});

test("进入待裁决即武装时限计时器：到点后自动由规则聚合落盘", async (t) => {
	let fire: (() => void) | undefined;
	let armedMs = 0;
	const run = await runDiscussion({
		runsDir: makeRunsDir(t),
		agenda,
		participants,
		evidence,
		limits: { maxRounds: 1, decideDeadlineSec: 5 },
		setDeadline: (callback, delayMs) => {
			fire = callback;
			armedMs = delayMs;
		},
		dispatch: async (request) =>
			position(request.participant.profile, request.round, request.participant.profile === "qoder" ? "disagree" : "agree"),
	});
	assert.equal(armedMs, 5000);
	assert.equal(readDecision(run.dir), undefined, "计时器到点之前仍是待裁决");
	// 假计时器会立刻被触发，而生产环境里它是在时限到达之后才响：把待裁决的起点拨回时限之前，模拟"时间已到"。
	const manifest = readDiscussionManifest(run.dir);
	if (!manifest?.awaitingSince) assert.fail("待裁决的讨论应该已经落盘 awaitingSince");
	writeDiscussionManifest(run.dir, { ...manifest, awaitingSince: manifest.awaitingSince - 6_000 });
	fire?.();
	assert.equal(readDecision(run.dir)?.decidedBy, "rule-based");
});

test("裁决落盘：机械校验不过就拒绝并回显可用证据与漏收的反对点，通过才写决策卡", async (t) => {
	const { run } = await awaitingDecision(t);
	const rejected = decideDiscussion({
		dir: run.dir,
		input: {
			decision: "引入状态机",
			rationale: [{ text: "依据", evidenceId: "e9" }],
			disagreements: [],
			flipConditions: ["出现新证据"],
		},
	});
	assert.equal(rejected.ok, false);
	assert.match(rejected.errors?.join("\n") ?? "", /不存在的证据 "e9"/);
	assert.match(rejected.errors?.join("\n") ?? "", /少数派反对未收录：qoder/);
	assert.deepEqual(rejected.evidenceIds, ["e1", "e2"]);
	assert.deepEqual(rejected.missingMinority, [{ agentId: "qoder", point: "沿用轮询+超时" }]);
	assert.equal(readDecision(run.dir), undefined, "被拒的裁决不落盘");
	assert.equal(readDiscussionManifest(run.dir)?.state, "awaiting-decision");

	const accepted = decideDiscussion({ dir: run.dir, input: validInput });
	assert.equal(accepted.ok, true);
	assert.equal(accepted.decision?.decidedBy, "main-agent");
	assert.equal(accepted.decision?.decisionSource, "judge", "有分歧时是主 agent 裁决，不是共识");
	assert.equal(accepted.decision?.participants[0].model, "model-a");
	assert.equal(accepted.decision?.budget.dispatches, 2);
	assert.equal(readDecision(run.dir)?.decision, "引入状态机");
	assert.equal(readDiscussionManifest(run.dir)?.state, "decided");

	const repeated = decideDiscussion({ dir: run.dir, input: validInput });
	assert.equal(repeated.ok, false);
	assert.match(repeated.error ?? "", /已经有主 agent 的决策卡/);
});

test("全员一致的讨论：主 agent 裁决后的决策卡标 consensus", async (t) => {
	const run = await runDiscussion({
		runsDir: makeRunsDir(t),
		agenda,
		participants,
		evidence,
		dispatch: async (request) => position(request.participant.profile, request.round),
	});
	assert.equal(run.manifest.round, 1, "第 1 轮就一致，不进第 2 轮");
	const accepted = decideDiscussion({ dir: run.dir, input: { ...validInput, disagreements: [] } });
	assert.equal(accepted.ok, true);
	assert.equal(accepted.decision?.decisionSource, "consensus");
});

test("对账：发起多少次派发，磁盘上就有多少条立场（失败也算），不存在有发起无结果的路径", async (t) => {
	const runsDir = makeRunsDir(t);
	const third: Participant = { profile: "third", model: "model-c", lens: "risk" };
	const recorder = recordingDispatch(async (request) => {
		if (request.participant.profile === "qoder" && request.round === 1) throw new Error("CLI 超时");
		return position(request.participant.profile, request.round, request.participant.profile === "third" ? "disagree" : "agree");
	});
	const run = await runDiscussion({ runsDir, agenda, participants: [...participants, third], evidence, dispatch: recorder.dispatch });
	const linesOnDisk = [1, 2].flatMap((round) => readRoundPositions(run.dir, round));
	assert.equal(linesOnDisk.length, recorder.calls.length, "每次派发在 jsonl 里都有一条对应结果");
	assert.equal(run.manifest.dispatches, recorder.calls.length);
	for (const round of [1, 2])
		assert.deepEqual(
			readRoundPositions(run.dir, round).map((entry) => entry.agentId),
			["codex", "qoder", "third"],
			`第 ${round} 轮每一方都恰有一条立场`,
		);
	assert.equal(run.manifest.state, "awaiting-decision");
});

test("T22 对账：派发计数多于磁盘上的立场时判 blocked，续跑不再派发，也不能裁决", async (t) => {
	const { runsDir, run } = await awaitingDecision(t);
	const manifest = readDiscussionManifest(run.dir);
	if (!manifest) assert.fail("讨论落盘后应该有 manifest");
	writeDiscussionManifest(run.dir, { ...manifest, dispatches: manifest.dispatches + 3 });
	const again = recordingDispatch(async (request) => position(request.participant.profile, request.round));
	const resumed = await resumeDiscussion({ runsDir, resumeRunId: run.runId, dispatch: again.dispatch });
	assert.equal(resumed.manifest.state, "blocked");
	assert.match(resumed.manifest.blockedReason ?? "", /记了 5 次.*只有 2 条/);
	assert.equal(again.calls.length, 0, "账不平就不许再派发");
	assert.equal(resumed.decision, undefined, "立场不可信时不产出决策卡");
	assert.equal(readDiscussionManifest(run.dir)?.state, "blocked");
	assert.match(decideDiscussion({ dir: run.dir, input: validInput }).error ?? "", /对账不平.*不能裁决/);
});

test("对账：结果行已落盘但计数还没写（两步之间被杀）→ 以磁盘结果为准补齐计数，不误判 blocked", async (t) => {
	const { runsDir, run } = await awaitingDecision(t);
	const manifest = readDiscussionManifest(run.dir);
	if (!manifest) assert.fail("讨论落盘后应该有 manifest");
	writeDiscussionManifest(run.dir, { ...manifest, dispatches: 1 });
	const resumed = await resumeDiscussion({
		runsDir,
		resumeRunId: run.runId,
		dispatch: async () => assert.fail("待裁决的讨论续跑不应派发"),
	});
	assert.equal(resumed.manifest.state, "awaiting-decision");
	assert.equal(resumed.manifest.dispatches, 2);
	assert.equal(readDiscussionManifest(run.dir)?.dispatches, 2, "补齐后的计数写回磁盘");
});

test("续跑待裁决的讨论：时限从第一次进入待裁决算起；停机期间已过时限则立即由规则聚合接管", async (t) => {
	const { runsDir, run } = await awaitingDecision(t);
	const since = run.manifest.awaitingSince ?? 0;
	let armedMs = -1;
	const resumed = await resumeDiscussion({
		runsDir,
		resumeRunId: run.runId,
		dispatch: async () => assert.fail("待裁决的讨论续跑不应派发"),
		setDeadline: (_callback, delayMs) => {
			armedMs = delayMs;
		},
	});
	assert.equal(resumed.manifest.state, "awaiting-decision");
	assert.equal(resumed.manifest.awaitingSince, since, "续跑不重置计时起点");
	assert.ok(armedMs > 590_000 && armedMs <= 600_000, `武装的应是剩余时限（接近 600 秒），实际 ${armedMs}`);
	writeDiscussionManifest(resumed.dir, { ...resumed.manifest, awaitingSince: since - 600_000 });
	const restarted = await resumeDiscussion({
		runsDir,
		resumeRunId: run.runId,
		dispatch: async () => assert.fail("已过时限的讨论续跑不应派发"),
	});
	assert.equal(restarted.manifest.state, "decided");
	assert.equal(restarted.decision?.decidedBy, "rule-based");
});

test("立场解析：取报告里最后一个带 claim 的 JSON 对象，忽略代码示例与残缺片段", () => {
	const report = [
		'先看一个示例 {"claim":"引入状态机","note":"只是示例"}',
		"最终答复：",
		'{"claim":"沿用轮询+超时","evidence":["e2"],"risks":["迁移期双写"],"verdict":"disagree","confidence":0.6,"answered":[{"qid":"q1","answer":"低"}]}',
		"{ 这不是 JSON",
	].join("\n");
	assert.deepEqual(parsePositionReport(report), {
		claim: "沿用轮询+超时",
		evidence: ["e2"],
		risks: ["迁移期双写"],
		verdict: "disagree",
		confidence: 0.6,
		answered: [{ qid: "q1", answer: "低" }],
	});
	const unparsed = parsePositionReport("报告里没有 JSON");
	assert.equal(unparsed.status, "unparsed");
	assert.equal(unparsed.rawText, "报告里没有 JSON");
});

test("立场解析降级：支持 json 代码块，散文保留 800 字符原文且不参与多数派", async (t) => {
	const fenced = parsePositionReport(
		'```json\n{"claim":"引入状态机","evidence":["e1"],"risks":[],"verdict":"agree","confidence":0.8,"answered":[{"qid":"q1","answer":"低"}]}\n```',
	);
	assert.equal(fenced.status, undefined, "正常结构化立场不能被误判成 unparsed");
	assert.equal(fenced.claim, "引入状态机");
	const prose = `我支持引入状态机，因为回滚成本低。${"细".repeat(900)}`;
	const runsDir = makeRunsDir(t);
	const run = await runDiscussion({
		runsDir,
		agenda,
		participants,
		evidence,
		limits: { maxRounds: 1 },
		dispatch: async (request) =>
			request.participant.profile === "qoder" ? parsePositionReport(prose) : position("codex", request.round),
	});
	const unparsed = readRoundPositions(run.dir, 1).find((entry) => entry.agentId === "qoder");
	assert.equal(unparsed?.status, "unparsed");
	assert.equal(unparsed?.rawText?.length, 800);
	assert.match(unparsed?.rawText ?? "", /我支持引入状态机/);
	assert.equal(run.decision?.participants.find((entry) => entry.agentId === "qoder")?.verdict, "failed");
	assert.equal(run.decision?.decision, "引入状态机");
});
