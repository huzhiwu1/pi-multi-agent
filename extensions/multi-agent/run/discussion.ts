/**
 * 讨论的编排：按轮并行派发、逐条立场落盘、杀进程后恢复、降级与裁决落盘。
 *
 * 边界：这里不启动进程，也不知道 CLI 怎么用——"怎么向一个参与方要一份立场"由调用方注入 `dispatch`
 * （生产环境在 ui/discuss-decide.ts 里接 runBatch，用例里换成假函数）。本模块只管顺序与不变量：
 * - 每条立场到货即落盘（store/discussion-files.ts），不等同一轮的其他方；
 * - 恢复时按 `(round, agentId)` 跳过已到货的立场，已完成的轮不再派发；
 * - 对账：manifest.dispatches 恒等于磁盘上的立场条数（失败也算），计数多于结果说明结果已丢失，判 blocked；
 * - 除对账不平外，任何出口都有 decision：主 agent 裁决、裁决超时后的规则聚合、存活不足时的降级结论。
 * 判据全部来自 core/discussion.ts 的纯函数；契约见 docs/specs/SPEC-DISCUSS.md §4/§5.0/§6/§9。
 */
import { randomUUID } from "node:crypto";
import {
	DEFAULT_DECIDE_DEADLINE_SEC,
	LIMITS,
	aggregateByRule,
	converged,
	dissentingPositions,
	projectDigest,
	shouldStop,
	validateDecision,
	validatePosition,
	type Decision,
	type DiscussAgenda,
	type EvidenceRef,
	type Lens,
	type Participant,
	type Position,
} from "../core/discussion.js";
import {
	DISCUSSION_SCHEMA_VERSION,
	appendPosition,
	discussionDir,
	readDecision,
	readDiscussionManifest,
	readRoundPositions,
	writeDecision,
	writeDiscussionManifest,
	type DiscussionManifest,
	type DiscussionState,
} from "../store/discussion-files.js";

export interface PositionRequest {
	participant: Participant;
	round: number;
	agenda: DiscussAgenda;
	factPack: EvidenceRef[];
	/** 第 2 轮起带上其他方上一轮的立场：参与方只通过结构化立场交换信息，不读彼此的转录。 */
	peers: Position[];
}
export type DiscussionDispatch = (request: PositionRequest) => Promise<Position>;

/** 新开一场讨论：议程、参与方、事实包缺一不可。 */
type NewDiscussion = { agenda: DiscussAgenda; participants: Participant[]; evidence: EvidenceRef[] };
/** 续跑一场讨论：议程与事实包以磁盘上的 manifest 为准，讨论中途不可改（要改就重开）。 */
type ResumedDiscussion = { resumeRunId: string };

interface DiscussionOptions {
	runsDir: string;
	dispatch: DiscussionDispatch;
	limits?: { maxRounds?: number; decideDeadlineSec?: number };
	signal?: AbortSignal;
	/** 裁决时限的计时器。生产环境是 setTimeout；用例注入假的，避免真的等 600 秒。 */
	setDeadline?: (callback: () => void, delayMs: number) => unknown;
}

export type RunDiscussionOptions = DiscussionOptions & NewDiscussion;
export type ResumeDiscussionOptions = DiscussionOptions & ResumedDiscussion;

export interface DiscussionRun {
	runId: string;
	dir: string;
	manifest: DiscussionManifest;
	decision?: Decision;
	/** L1 纪要：只在进入待裁决时给出，是主 agent 做判断要读的全部内容。 */
	digest?: string;
	/** 调用方取消（磁盘效果等同于进程被杀）：本轮已到货但未落盘的立场被丢弃，状态停在当前轮。 */
	aborted: boolean;
}

/** 主 agent 提交的裁决内容；participants / budget / decidedBy 由系统填写，主 agent 不能自报。 */
export type DecisionInput = Pick<Decision, "decision" | "rationale" | "disagreements" | "flipConditions">;

export interface DecisionAttempt {
	ok: boolean;
	/** 没落盘时一定有人话原因（与回执同一规则：任何终态都有话说）。 */
	error?: string;
	/** 机械校验的逐条违规（validateDecision 的原文）。 */
	errors?: string[];
	/** 被拒绝时回显：这份事实包里实际可用的证据编号。 */
	evidenceIds?: string[];
	/** 被拒绝时回显：存在反对、但裁决的 disagreements 没有收录的参与方及其反对点。 */
	missingMinority?: { agentId: string; point: string }[];
	decision?: Decision;
}

const LENS_LABELS: Record<Lens, string> = {
	reviewer: "挑错——找出方案里站不住的地方",
	implementer: "落地——成本、工期与可行性",
	risk: "风险——并发、回滚、迁移",
	"user-advocate": "使用方——体验与习惯",
};

/** 给参与方的立场提示词：只陈述议程、证据与输出格式，不写任何一方"应该"得出什么结论。 */
export function buildPositionPrompt(request: PositionRequest): string {
	const { agenda, round } = request;
	const questions = agenda.mustAnswer.map((question, index) => `q${index + 1}. ${question}`).join("\n");
	const evidence = request.factPack
		.map((entry) => `- ${entry.id}：${entry.ref}${entry.excerpt ? `（${entry.excerpt}）` : ""}`)
		.join("\n");
	const peers = request.peers
		.map(
			(entry) =>
				`- ${entry.agentId}（第 ${entry.round} 轮）：${
					entry.status === "failed"
						? `失败（${entry.reason ?? "无原因"}）`
						: `${entry.verdict}，主张「${entry.claim}」，依据 ${entry.evidence.join(",")}`
				}`,
		)
		.join("\n");
	return [
		`你是一场多 agent 讨论的参与方，现在是第 ${round} 轮。你的视角：${LENS_LABELS[request.participant.lens]}。`,
		`要讨论的问题：${agenda.problem}`,
		`可选项：${agenda.options.join("｜")}`,
		`判据：${agenda.criteria.join("；")}`,
		`事实包（立场只能引用这里的证据编号）：\n${evidence}`,
		`必答项（answered 的 qid 用下面的编号，必须全部回答）：\n${questions}`,
		round > 1 ? `其他方上一轮的立场：\n${peers}` : "",
		round > 1
			? "如果你改变了上一轮的立场，必须加上 changedFrom:{verdict:上一轮的 verdict,why:原因,newEvidence:事实包里的新证据编号}。"
			: "",
		"只输出下面这一个 JSON 对象，不要输出其他文字：",
		'{"claim":"某个可选项的原文，或 reject-all","evidence":["e1"],"risks":["一句话风险"],"verdict":"agree|disagree|uncertain","confidence":0.0到1.0,"answered":[{"qid":"q1","answer":"…"}]}',
		"verdict 表示你是否支持采纳自己 claim 指向的选项；risks 最多 3 条。",
	]
		.filter(Boolean)
		.join("\n\n");
}

function jsonObjectAt(text: string, start: number): string | undefined {
	let depth = 0;
	let inString = false;
	for (let index = start; index < text.length; index++) {
		const character = text[index];
		if (inString) {
			if (character === "\\") index++;
			else if (character === '"') inString = false;
			continue;
		}
		if (character === '"') inString = true;
		else if (character === "{") depth++;
		else if (character === "}" && --depth === 0) return text.slice(start, index + 1);
	}
	return undefined;
}

/**
 * 从参与方的报告文本里取出立场 JSON，取**最后一个**带 claim 的对象（结论通常在报告末尾）。
 * 这里只认得出 claim 字段；其余字段是否齐全由 validatePosition 在落盘前判定。
 */
export function parsePositionReport(text: string): Position | undefined {
	let found: Position | undefined;
	for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
		const candidate = jsonObjectAt(text, start);
		if (candidate === undefined) continue;
		try {
			const value: unknown = JSON.parse(candidate);
			// 类型系统表达不了"JSON.parse 的结果里有字符串 claim"这个运行时判断，所以在判断之后才收窄类型。
			if (typeof value === "object" && value !== null && typeof (value as { claim?: unknown }).claim === "string")
				found = value as Position;
		} catch {
			/* 花括号片段不是 JSON（比如报告里的代码示例）：跳过 */
		}
	}
	return found;
}

function roundState(round: number): DiscussionState {
	// 轮数上限是 3（LIMITS.rounds.hardMax），所以不需要第 4 轮的状态。
	if (round === 1) return "round1";
	if (round === 2) return "round2";
	return "round3";
}

/** 按参与方顺序而不是到货顺序排列：恢复后重读 jsonl 时，结论不能取决于谁先回来。 */
function orderPositions(positions: Position[], participants: Participant[]): Position[] {
	const rank = new Map(participants.map((participant, index) => [participant.profile, index]));
	return [...positions].sort((left, right) => rank.get(left.agentId)! - rank.get(right.agentId)!);
}

function latestPositions(dir: string, manifest: DiscussionManifest): Position[] {
	return orderPositions(readRoundPositions(dir, manifest.round), manifest.participants);
}

function budgetOf(manifest: DiscussionManifest, now: number): Decision["budget"] {
	return { rounds: manifest.round, dispatches: manifest.dispatches, durationMs: now - manifest.createdAt };
}

function recordedPositions(dir: string, manifest: DiscussionManifest): number {
	let total = 0;
	for (let round = 1; round <= manifest.round; round += 1) total += readRoundPositions(dir, round).length;
	return total;
}

type DispatchReconciliation = { manifest: DiscussionManifest } | { blocked: string };

/**
 * 对账（SPEC §4.1 / T22）：manifest.dispatches 必须等于各轮 jsonl 的立场条数。
 * 计数在结果行之后写入，所以两步之间被杀只会留下"结果多于计数"——磁盘上的结果才是真相，补齐计数即可；
 * "计数多于结果"无法由正常写入产生，只可能是结果文件损坏或丢失：这时的立场不可信，判 blocked 而不是接着讨论。
 */
function reconcileDispatches(dir: string, manifest: DiscussionManifest): DispatchReconciliation {
	const recorded = recordedPositions(dir, manifest);
	if (recorded >= manifest.dispatches) return { manifest: { ...manifest, dispatches: recorded } };
	return {
		blocked: `对账不平：manifest 记了 ${manifest.dispatches} 次有结果的派发，磁盘上只有 ${recorded} 条立场。`,
	};
}

async function collectPosition(
	dispatch: DiscussionDispatch,
	request: PositionRequest,
	evidenceIds: ReadonlySet<string>,
): Promise<Position> {
	const failed = (reason: string): Position => ({
		agentId: request.participant.profile,
		round: request.round,
		claim: "",
		evidence: [],
		risks: [],
		verdict: "uncertain",
		confidence: 0,
		answered: [],
		status: "failed",
		reason,
	});
	try {
		const position = await dispatch(request);
		// 派发结果是外部 agent 的输出（从报告文本解析而来），是不可信输入：落盘前过一遍立场校验。
		const errors = validatePosition(position, request.agenda, evidenceIds);
		return errors.length ? failed(errors.join("；")) : { ...position, agentId: request.participant.profile, round: request.round };
	} catch (error) {
		// 单方失败不阻塞其他人：记成 failed 立场，由收敛判定与规则聚合决定这场讨论怎么收场。
		return failed(error instanceof Error ? error.message : String(error));
	}
}

/** 决策卡先落盘、manifest 后改状态：两步之间被杀时"已有 decision.json"就是唯一真相，恢复方先读它。 */
function writeDecisionCard(
	dir: string,
	manifest: DiscussionManifest,
	decision: Decision,
	state: "decided" | "blocked",
	blockedReason?: string,
): DiscussionManifest {
	writeDecision(dir, decision);
	const settled: DiscussionManifest = { ...manifest, state, updatedAt: Date.now(), awaitingSince: undefined, blockedReason };
	writeDiscussionManifest(dir, settled);
	return settled;
}

const defaultSetDeadline = (callback: () => void, delayMs: number) => setTimeout(callback, delayMs).unref();

/**
 * 到达待裁决后武装时限计时器。计时器不阻止进程退出：Pi 可能带着一场"待裁决"的讨论被关掉，
 * 那种情况由下次 resume 重新武装，而不是让一个后台定时器把进程吊住。
 */
function armDecisionDeadline(
	dir: string,
	delayMs: number,
	setDeadline: (callback: () => void, delayMs: number) => unknown = defaultSetDeadline,
): void {
	setDeadline(() => settleDiscussion({ dir }), delayMs);
}

export async function runDiscussion(options: RunDiscussionOptions): Promise<DiscussionRun> {
	return executeDiscussion({
		...options,
		source: { kind: "new", ...options },
	});
}

/** 续跑被中断的讨论：读 manifest 与已落盘的立场，只补派还没到货的 `(round, agentId)`。 */
export async function resumeDiscussion(options: ResumeDiscussionOptions): Promise<DiscussionRun> {
	return executeDiscussion({ ...options, source: { kind: "resume", runId: options.resumeRunId } });
}

// 用字面量 kind 区分两种来源：按 resumeRunId 的真假分不开联合类型，取 agenda 时拿不到收窄结果。
type DiscussionSource = ({ kind: "new" } & NewDiscussion) | { kind: "resume"; runId: string };

async function executeDiscussion(options: DiscussionOptions & { source: DiscussionSource }): Promise<DiscussionRun> {
	const maxRounds = Math.min(Math.max(options.limits?.maxRounds ?? LIMITS.rounds.default, 1), LIMITS.rounds.hardMax);
	// 时限必须是有限正数：配置成 0 或非数字时 setTimeout 会立刻触发，等于"一到裁决阶段就被规则聚合接管"。
	const requestedDeadline = options.limits?.decideDeadlineSec;
	const decideDeadlineSec =
		requestedDeadline !== undefined && Number.isFinite(requestedDeadline) && requestedDeadline > 0
			? requestedDeadline
			: DEFAULT_DECIDE_DEADLINE_SEC;
	const dirOf = (runId: string) => discussionDir(options.runsDir, runId);
	let manifest: DiscussionManifest;
	if (options.source.kind === "resume") {
		const existing = readDiscussionManifest(dirOf(options.source.runId));
		if (!existing) throw new Error(`找不到讨论 ${options.source.runId}：没有 manifest.json`);
		manifest = existing;
	} else {
		const now = Date.now();
		manifest = {
			schemaVersion: DISCUSSION_SCHEMA_VERSION,
			runId: randomUUID().slice(0, 8),
			agenda: options.source.agenda,
			factPack: { evidence: options.source.evidence },
			participants: options.source.participants,
			limits: { maxRounds, decideDeadlineSec },
			round: 1,
			state: "prepared",
			createdAt: now,
			updatedAt: now,
			dispatches: 0,
		};
	}
	const dir = dirOf(manifest.runId);
	const save = (patch: Partial<DiscussionManifest>): void => {
		manifest = { ...manifest, ...patch, updatedAt: Date.now() };
		writeDiscussionManifest(dir, manifest);
	};
	// 先落 manifest 再派发：派发中途被杀时，磁盘上已经有"这场讨论进行到哪一轮"的记录可供恢复。
	if (options.source.kind === "new") save({});
	// 决策卡已存在就直接返回，不重跑（SPEC §6 规则 3）。
	const recorded = readDecision(dir);
	if (recorded) return { runId: manifest.runId, dir, manifest, decision: recorded, aborted: false };
	// 对账只在从磁盘接手时做：上一个进程可能停在"结果已写、计数未写"之间，也可能结果文件已经损坏。
	const reconciled = reconcileDispatches(dir, manifest);
	if ("blocked" in reconciled) {
		manifest = { ...manifest, state: "blocked", blockedReason: reconciled.blocked, awaitingSince: undefined };
		writeDiscussionManifest(dir, manifest);
		return { runId: manifest.runId, dir, manifest, aborted: false };
	}
	if (reconciled.manifest.dispatches !== manifest.dispatches) save({ dispatches: reconciled.manifest.dispatches });
	if (manifest.state === "awaiting-decision" && manifest.awaitingSince !== undefined) {
		// 续跑不重置 awaitingSince：时限从第一次进入待裁决算起，反复续跑不能把规则聚合往后推。
		const deadlineMs = manifest.awaitingSince + manifest.limits.decideDeadlineSec * 1000;
		const settled = settleDiscussion({ dir });
		if (settled.settled) return { runId: manifest.runId, dir, manifest: settled.manifest, decision: settled.decision, aborted: false };
		armDecisionDeadline(dir, deadlineMs - Date.now(), options.setDeadline);
		return {
			runId: manifest.runId,
			dir,
			manifest,
			digest: projectDigest(latestPositions(dir, manifest), manifest.agenda),
			aborted: false,
		};
	}
	const evidenceIds = new Set(manifest.factPack.evidence.map((entry) => entry.id));
	for (;;) {
		const round = manifest.round;
		save({ state: roundState(round) });
		const arrived = readRoundPositions(dir, round);
		const outstanding = manifest.participants.filter((participant) => !arrived.some((entry) => entry.agentId === participant.profile));
		const peers = round > 1 ? orderPositions(readRoundPositions(dir, round - 1), manifest.participants) : [];
		await Promise.all(
			outstanding.map(async (participant) => {
				const position = await collectPosition(
					options.dispatch,
					{ participant, round, agenda: manifest.agenda, factPack: manifest.factPack.evidence, peers },
					evidenceIds,
				);
				if (options.signal?.aborted) return;
				// 先写结果行、再记计数（对账顺序）：被取消的派发没有结果，两样都不留，续跑时重新派发。
				appendPosition(dir, round, position);
				save({ dispatches: manifest.dispatches + 1 });
			}),
		);
		if (options.signal?.aborted) return { runId: manifest.runId, dir, manifest, aborted: true };
		const positions = orderPositions(readRoundPositions(dir, round), manifest.participants);
		const stop = shouldStop(round, positions, manifest.limits.maxRounds);
		if (stop.reason === "continue") {
			save({ round: round + 1 });
			continue;
		}
		if (stop.reason === "degraded") {
			// 存活方不足：结论直接由规则聚合给出并标"非共识"；全员失败则是 blocked，但同样留下一张决策卡。
			const everyoneFailed = positions.every((entry) => entry.status === "failed");
			const decision = aggregateByRule(positions, manifest.agenda, budgetOf(manifest, Date.now()));
			manifest = writeDecisionCard(
				dir,
				manifest,
				decision,
				everyoneFailed ? "blocked" : "decided",
				everyoneFailed ? "所有参与方都失败了" : undefined,
			);
			return { runId: manifest.runId, dir, manifest, decision, aborted: false };
		}
		save({ state: "awaiting-decision", awaitingSince: Date.now() });
		armDecisionDeadline(dir, manifest.limits.decideDeadlineSec * 1000, options.setDeadline);
		return { runId: manifest.runId, dir, manifest, digest: projectDigest(positions, manifest.agenda), aborted: false };
	}
}

/** 没接管时带"为什么"（footer 与工具回显都要能说清当前处于哪种情况）；接管时带上落盘后的 manifest 与决策卡。 */
export type DiscussionSettleResult =
	| { settled: false; reason: "already-decided" | "not-awaiting" | "deadline-not-reached"; decision?: Decision }
	| { settled: true; reason: "settled"; decision: Decision; manifest: DiscussionManifest };

/**
 * 超时接管：待裁决超过时限就由规则聚合落盘决策卡。`now` 由调用方给出，用例不必真的等待。
 */
export function settleDiscussion(options: { dir: string; now?: number }): DiscussionSettleResult {
	const now = options.now ?? Date.now();
	const recorded = readDecision(options.dir);
	if (recorded) return { settled: false, reason: "already-decided", decision: recorded };
	const manifest = readDiscussionManifest(options.dir);
	if (!manifest || manifest.state !== "awaiting-decision" || manifest.awaitingSince === undefined)
		return { settled: false, reason: "not-awaiting" };
	if (now - manifest.awaitingSince < manifest.limits.decideDeadlineSec * 1000) return { settled: false, reason: "deadline-not-reached" };
	const decision = aggregateByRule(latestPositions(options.dir, manifest), manifest.agenda, budgetOf(manifest, now));
	return { settled: true, reason: "settled", decision, manifest: writeDecisionCard(options.dir, manifest, decision, "decided") };
}

/** 主 agent 落盘裁决：先看是否已被超时接管，再做机械校验，通过才写决策卡。 */
export function decideDiscussion(options: {
	dir: string;
	input: DecisionInput;
	now?: number;
	/** `user` = 人从待裁决里给出的决定（选项或自由描述）；缺省 = 主 agent 裁决 */
	decidedBy?: "main-agent" | "user";
}): DecisionAttempt {
	const now = options.now ?? Date.now();
	const dir = options.dir;
	const recorded = readDecision(dir);
	if (recorded)
		return {
			ok: false,
			error:
				recorded.decidedBy === "rule-based"
					? "裁决已超时：这场讨论已由规则聚合裁决并落盘，不能再重复裁决。"
					: "这场讨论已经有主 agent 的决策卡，不能重复裁决。",
			decision: recorded,
		};
	const manifest = readDiscussionManifest(dir);
	if (!manifest) return { ok: false, error: `没有找到这场讨论：${dir} 下没有 manifest.json。` };
	// 裁决依据的是磁盘上的立场：账不平时立场可能已经丢失，这时写下的决策卡不能信。
	const reconciled = reconcileDispatches(dir, manifest);
	if ("blocked" in reconciled) return { ok: false, error: `${reconciled.blocked} 不能裁决。` };
	if (manifest.state !== "awaiting-decision" || manifest.awaitingSince === undefined)
		return { ok: false, error: `讨论还没到裁决阶段（当前状态 ${manifest.state}）。` };
	if (now - manifest.awaitingSince >= manifest.limits.decideDeadlineSec * 1000) {
		const settled = settleDiscussion({ dir, now });
		return { ok: false, error: "裁决已超时：规则聚合已经接任，以下是它给出的结论。", decision: settled.decision };
	}
	const positions = latestPositions(dir, manifest);
	const evidenceIds = [...new Set(manifest.factPack.evidence.map((entry) => entry.id))];
	const models = new Map(manifest.participants.map((participant) => [participant.profile, participant.model]));
	const proposal: Decision = {
		...options.input,
		participants: positions.map((entry) => ({
			agentId: entry.agentId,
			model: models.get(entry.agentId),
			verdict: entry.status === "failed" ? "failed" : entry.verdict,
		})),
		budget: budgetOf(manifest, now),
		decidedBy: options.decidedBy ?? "main-agent",
		// 全员一致才是共识；否则只是有人（主 agent 或用户）在分歧里拍的板，决策卡首行必须能看出区别。
		decisionSource: converged(positions) ? "consensus" : "judge",
	};
	const errors = validateDecision(proposal, manifest.agenda, new Set(evidenceIds), positions);
	if (errors.length) {
		// 只回显"还没被收录"的反对点：已经写进 disagreements 的再列一遍，主 agent 会以为没生效。
		const recordedDissents = new Set(options.input.disagreements.map((entry) => entry.agentId));
		return {
			ok: false,
			errors,
			evidenceIds,
			missingMinority: dissentingPositions(positions)
				.filter((entry) => !recordedDissents.has(entry.agentId))
				.map((entry) => ({ agentId: entry.agentId, point: entry.claim })),
		};
	}
	const writeCard = (card: Decision) => {
		try {
			writeDecisionCard(dir, manifest, card, "decided");
			return true;
		} catch {
			return false;
		}
	};
	// 落盘失败重试一次；再失败就改写规则聚合的结论（SPEC §9）：宁可给一张"规则判的"卡，也不留一场没有决策卡的讨论。
	if (writeCard(proposal) || writeCard(proposal)) return { ok: true, decision: proposal };
	const fallback = aggregateByRule(positions, manifest.agenda, budgetOf(manifest, now));
	const persisted = writeCard(fallback);
	return {
		ok: false,
		error: persisted
			? "决策卡落盘失败（已重试一次），已改用规则聚合的结论。"
			: "决策卡落盘失败（已重试一次），规则聚合的结论也没能写入磁盘。",
		decision: fallback,
	};
}

/**
 * 把"人的一句话决定"补成合法的 `DecisionInput`。
 *
 * 为什么需要补：`validateDecision` 要求 rationale 带 `evidenceId`、有分歧必须收录、翻转条件不能空。
 * 人不会（也不该）去背这些字段——但**依据不能凭空造**：这里只取"多数派已经给出过的证据"，
 * 取不到就拒绝（说明这场讨论没有可引用的依据，不该由人硬拍）。
 */
export function buildUserDecision(
	dir: string,
	answer: string,
): { input: DecisionInput; error?: undefined } | { input?: undefined; error: string } {
	const manifest = readDiscussionManifest(dir);
	if (!manifest) return { error: `没有找到这场讨论：${dir} 下没有 manifest.json。` };
	const positions = latestPositions(dir, manifest);
	const alive = positions.filter((entry) => entry.status !== "failed");
	if (!alive.length) return { error: "所有参与方都失败了，没有可引用的依据。" };
	const counts = new Map<string, number>();
	for (const entry of alive) counts.set(entry.verdict, (counts.get(entry.verdict) ?? 0) + 1);
	const [topVerdict] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["uncertain"];
	const support = alive.find((entry) => entry.verdict === topVerdict) ?? alive[0];
	const evidenceId = support.evidence[0] ?? manifest.factPack.evidence[0]?.id;
	if (!evidenceId) return { error: "事实包里没有可用证据，无法写入决策卡。" };
	return {
		input: {
			decision: answer.trim(),
			rationale: [{ text: `用户决定：${answer.trim().slice(0, 120)}`, evidenceId }],
			disagreements: alive
				.filter((entry) => entry.verdict !== topVerdict)
				.map((entry) => ({ agentId: entry.agentId, point: entry.claim, needsHuman: true })),
			flipConditions: ["出现事实包里没有的新证据", "判据（criteria）发生变化"],
		},
	};
}
