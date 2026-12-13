/**
 * 多 agent 讨论的**纯逻辑**：收敛判定、投影（L1/L2）、裁决校验、规则聚合。
 *
 * 边界（为什么单独成模块）：这一层只有数据进出，不 spawn、不写盘、不读时钟。
 * 讨论的价值全在"判得准不准"上——把它做成纯函数，才能用用例穷举一致/分歧/越界证据/裁判失手
 * 这些路径；塞进编排里就只能靠运气和真派发去碰。
 *
 * 契约（对应 docs/specs/SPEC-DISCUSS.md）：
 * - 立场五字段缺一即无效；改立场必须带新 `evidenceId`
 * - 裁判 = 主 agent（Pi），它的裁决必须过 `validateDecision` 的机械校验
 * - 裁判缺席时由 `aggregateByRule` 接任（多数 verdict + 硬约束），所以"没有裁判"不存在
 */
import { weightOf } from "./shell.js";

export type Lens = "reviewer" | "implementer" | "risk" | "user-advocate";
export type Verdict = "agree" | "disagree" | "uncertain";

export interface DiscussAgenda {
	problem: string;
	options: string[];
	criteria: string[];
	mustAnswer: string[];
}

export interface EvidenceRef {
	id: string;
	/** `path:line` 之类的人可读指针 */
	ref: string;
	excerpt?: string;
}

export interface Participant {
	profile: string;
	model: string;
	lens: Lens;
}

export interface Position {
	agentId: string;
	round: number;
	claim: string;
	evidence: string[];
	risks: string[];
	verdict: Verdict;
	confidence: number;
	answered: { qid: string; answer: string }[];
	/** R2 专用：改立场必须带新证据，否则该立场无效 */
	changedFrom?: { verdict: Verdict; why: string; newEvidence: string };
	/** 失败与未解析都占一条立场：前者没有可用报告，后者保留报告原文供裁判阅读。 */
	status?: "failed" | "unparsed";
	reason?: string;
	/** 非结构化报告最多保留 800 字符；完整内容仍在参与方自己的 run 目录里。 */
	rawText?: string;
}

export interface Decision {
	decision: string;
	rationale: { text: string; evidenceId: string }[];
	disagreements: { agentId: string; point: string; needsHuman: boolean }[];
	flipConditions: string[];
	participants: { agentId: string; model?: string; verdict: Verdict | "failed" }[];
	budget: { rounds: number; dispatches: number; durationMs: number; tokens?: number };
	decidedBy: "main-agent" | "user" | "rule-based";
	decisionSource: "consensus" | "judge" | "degraded" | "rule-based";
}

export const LIMITS = {
	participants: { min: 2, default: 2, max: 4, hardMax: 6 },
	rounds: { default: 2, hardMax: 3 },
	/** L0 单条立场上限（加权字符）；L1 纪要 / L2 决策卡同理 */
	positionChars: 900,
	digestChars: 1600,
	decisionChars: 600,
	maxRisks: 3,
	maxDisagreements: 3,
	maxFlipConditions: 3,
} as const;

/** 裁决时限的默认值（SPEC §5.0）：Pi 超过这么久没落盘裁决，就由规则聚合接任。 */
export const DEFAULT_DECIDE_DEADLINE_SEC = 600;

/** 说得出"我要什么"的空话：判无效，不放它进决策卡（与报告契约同一判据）。 */
const EMPTY_CONCLUSIONS = [/各有利弊/, /综合考虑/, /进一步评估/, /视情况而定/, /建议再观察/, /都可以/];

// 默认上限是 max(4) 而不是 default(2)：2 是"默认值"，4 是"允许的上限"，两者不能混用。
export function validateParticipants(participants: Participant[], max: number = LIMITS.participants.max) {
	const { min, hardMax } = LIMITS.participants;
	if (participants.length < min) return { ok: false as const, error: `讨论至少要 ${min} 方参与。` };
	if (participants.length > Math.min(max, hardMax))
		return { ok: false as const, error: `参与方上限 ${Math.min(max, hardMax)} 方（当前 ${participants.length}）。` };
	const models = participants.map((entry) => entry.model.trim().toLowerCase());
	if (new Set(models).size !== models.length)
		return {
			ok: false as const,
			error: `参与方必须用**不同模型**：同模型讨论会自问自答。当前模型：${participants.map((p) => p.model).join("、")}。`,
		};
	if (new Set(participants.map((entry) => entry.lens)).size !== participants.length)
		return { ok: false as const, error: "每方的 lens 必须不同（否则等于同一个视角说两遍）。" };
	return { ok: true as const };
}

/** 立场校验：五字段 + 必答覆盖 + 证据白名单 + 改立场必须带新证据。返回人话错误列表。 */
export function validatePosition(position: Position, agenda: DiscussAgenda, evidenceIds: ReadonlySet<string>): string[] {
	const errors: string[] = [];
	if (!position.claim?.trim()) errors.push("claim 不能为空");
	else if (weightOf(position.claim) > LIMITS.positionChars) errors.push(`claim 超过 ${LIMITS.positionChars} 加权字符`);
	if (!position.evidence?.length) errors.push("evidence 至少要一条（引用 factPack 的 evidenceId）");
	for (const id of position.evidence ?? []) if (!evidenceIds.has(id)) errors.push(`evidence "${id}" 不在事实包里`);
	if ((position.risks?.length ?? 0) > LIMITS.maxRisks) errors.push(`risks 最多 ${LIMITS.maxRisks} 条`);
	const answered = new Set((position.answered ?? []).map((entry) => entry.qid));
	const missing = agenda.mustAnswer.map((qid) => `q${agenda.mustAnswer.indexOf(qid) + 1}`).filter((qid) => !answered.has(qid));
	if (missing.length) errors.push(`必答项未覆盖：${missing.join("、")}`);
	if (position.round > 1) {
		if (position.changedFrom && !position.changedFrom.newEvidence) errors.push("改立场必须带 newEvidence（新证据）");
		if (position.changedFrom && !evidenceIds.has(position.changedFrom.newEvidence ?? ""))
			errors.push("changedFrom.newEvidence 不在事实包里");
	}
	return errors;
}

/** 收敛：全员 verdict 一致即视为收敛（`uncertain` 不算一致，否则"都不知道"会被当成共识）。 */
export function converged(positions: readonly Position[]): boolean {
	const alive = positions.filter((entry) => entry.status === undefined);
	if (alive.length < 2) return false;
	const first = alive[0].verdict;
	return first !== "uncertain" && alive.every((entry) => entry.verdict === first);
}

/** 要不要进下一轮：达轮数上限、已收敛、或存活方不足都停。 */
export function shouldStop(
	round: number,
	positions: readonly Position[],
	maxRounds: number,
	options: { quorum?: number } = {},
): { stop: boolean; reason: "converged" | "max-rounds" | "degraded" | "continue" } {
	const quorum = options.quorum ?? 2;
	const alive = positions.filter((entry) => entry.status === undefined);
	if (alive.length < quorum) return { stop: true, reason: "degraded" };
	if (converged(positions)) return { stop: true, reason: "converged" };
	if (round >= maxRounds) return { stop: true, reason: "max-rounds" };
	return { stop: false, reason: "continue" };
}

/**
 * L1 纪要：只留"能拿去下判断"的部分——每方 claim + 最终 verdict + 最强一条依据 + 风险一条。
 * 为什么不放全文：主上下文是给"做决定"用的，不是给"读聊天记录"用的（SPEC §7）。
 */
export function projectDigest(positions: readonly Position[], agenda: DiscussAgenda): string {
	const lines = [`问题：${agenda.problem}`];
	for (const entry of positions) {
		if (entry.status) {
			lines.push(`- ${entry.agentId}：${entry.status === "unparsed" ? "未解析" : "失败"}（${entry.reason ?? "无原因"}）`);
			if (entry.rawText) lines.push(`  原文：${entry.rawText}`);
			continue;
		}
		const evidence = entry.evidence.slice(0, 2).join(",");
		const risk = entry.risks[0] ? ` · 风险：${entry.risks[0]}` : "";
		const changed = entry.changedFrom ? ` · 改判(${entry.changedFrom.newEvidence})` : "";
		lines.push(`- ${entry.agentId} → ${entry.verdict}：${entry.claim}（依据 ${evidence}${changed}${risk}）`);
	}
	const text = lines.join("\n");
	// 超限就丢尾巴而不是截断句子：宁可少一条立场，也不要让人读到半句结论。
	if (weightOf(text) <= LIMITS.digestChars) return text;
	const kept: string[] = [];
	for (const line of lines) {
		if (weightOf([...kept, line, "…（其余立场见 /codex log）"].join("\n")) > LIMITS.digestChars) break;
		kept.push(line);
	}
	return [...kept, "…（其余立场见 /codex log）"].join("\n");
}

/** 少数派：与多数 verdict 不同的存活方（裁决必须收录它们，T20）。 */
function minority(positions: readonly Position[]): Position[] {
	const alive = positions.filter((entry) => entry.status === undefined);
	if (!alive.length) return [];
	const counts = new Map<Verdict, number>();
	for (const entry of alive) counts.set(entry.verdict, (counts.get(entry.verdict) ?? 0) + 1);
	const [majorityVerdict] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["uncertain" as Verdict];
	return alive.filter((entry) => entry.verdict !== majorityVerdict);
}

/** 少数派的完整立场。导出它只为一个用处：裁决被拒时回显"漏收了谁的反对点"（T20）。 */
export function dissentingPositions(positions: readonly Position[]): Position[] {
	return minority(positions);
}

/**
 * 裁决校验：主 agent 是裁判，但它的输出要过机械检查。
 * 为什么这么严：主 agent 写过议程，天然可能护自己的方案；能挡住偏袒的只有"依据必须来自事实包""空话直接拒"。
 */
export function validateDecision(
	decision: Decision,
	agenda: DiscussAgenda,
	evidenceIds: ReadonlySet<string>,
	positions: readonly Position[],
): string[] {
	const errors: string[] = [];
	const text = `${decision.decision} ${decision.rationale.map((entry) => entry.text).join(" ")}`;
	if (!decision.decision?.trim()) errors.push("decision 不能为空");
	if (EMPTY_CONCLUSIONS.some((pattern) => pattern.test(text)))
		errors.push(`结论含空话（${EMPTY_CONCLUSIONS.map((p) => p.source).join("/")} 之一）：必须给出可执行判断`);
	const candidates = [...agenda.options, "no-decision"];
	if (decision.decision !== "no-decision" && !agenda.options.includes(decision.decision))
		errors.push(`decision 必须是 ${candidates.join(" / ")} 之一`);
	if (!decision.rationale?.length) errors.push("rationale 至少一条");
	for (const entry of decision.rationale ?? [])
		if (!evidenceIds.has(entry.evidenceId)) errors.push(`rationale 引用了不存在的证据 "${entry.evidenceId}"`);
	const opposed = minority(positions);
	const recorded = new Set(decision.disagreements.map((entry) => entry.agentId));
	const missing = opposed.filter((entry) => !recorded.has(entry.agentId)).map((entry) => entry.agentId);
	if (missing.length) errors.push(`少数派反对未收录：${missing.join("、")}`);
	if (decision.disagreements.length > LIMITS.maxDisagreements) errors.push(`disagreements 最多 ${LIMITS.maxDisagreements} 条`);
	if (!decision.flipConditions?.length) errors.push("flipConditions 不能为空：总要写清什么会推翻这个结论");
	if (decision.flipConditions.length > LIMITS.maxFlipConditions) errors.push(`flipConditions 最多 ${LIMITS.maxFlipConditions} 条`);
	return errors;
}

/**
 * 规则聚合：裁判（主 agent）缺席时的接任者。
 *
 * 规则刻意为"保守且可解释"：多数 verdict 决定结论；平票或多数是 `uncertain` → `no-decision`。
 * 它永远给得出结论，所以系统不存在"讨论完了没人拍板"的状态。
 */
export function aggregateByRule(positions: readonly Position[], agenda: DiscussAgenda, budget: Decision["budget"]): Decision {
	const alive = positions.filter((entry) => entry.status === undefined);
	const counts = new Map<Verdict, number>();
	for (const entry of alive) counts.set(entry.verdict, (counts.get(entry.verdict) ?? 0) + 1);
	const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
	const [topVerdict, topCount] = ranked[0] ?? ["uncertain" as Verdict, 0];
	const tie = ranked.length > 1 && ranked[1][1] === topCount;
	const supported = alive.find((entry) => entry.verdict === topVerdict);
	// 只有**多数赞成**时才能把赞成方的 claim 当结论。多数是 `disagree` 意味着大家在反对这个提案，
	// 此时把某条反对 claim 写成 decision 等于"结论与投票相反"（评审 set1 high）；
	// 规则聚合没有能力合成"替代方案"，所以退回 `no-decision`，由人/Pi 决定。
	const decided = !tie && topVerdict === "agree" && supported ? supported.claim : "no-decision";
	const degraded = alive.length < 2;
	return {
		decision: decided,
		rationale: supported?.evidence.slice(0, 2).map((id) => ({ text: `${supported.agentId} 的依据`, evidenceId: id })) ?? [],
		disagreements: minority(positions).map((entry) => ({
			agentId: entry.agentId,
			point: entry.claim,
			needsHuman: true,
		})),
		flipConditions: tie
			? ["参与方平票（规则聚合无法定夺），需要人指定优先级"]
			: alive.length
				? ["出现事实包里没有的新证据", "判据（criteria）发生变化"]
				: ["所有参与方都失败，需要重新派发讨论"],
		participants: positions.map((entry) => ({
			agentId: entry.agentId,
			verdict: entry.status ? "failed" : entry.verdict,
		})),
		budget,
		decidedBy: "rule-based",
		decisionSource: degraded ? "degraded" : "rule-based",
	};
}

/** L2：进主上下文的决策卡（≤600 加权字符），首行必须能看出"谁拍的板、是不是共识"。 */
export function projectDecision(decision: Decision): string {
	const head = [
		decision.decisionSource === "degraded" ? "⚠ 非共识（存活方不足）" : "",
		decision.decidedBy === "rule-based" ? "规则聚合" : "主 agent 裁决",
		`[${decision.decisionSource}]`,
	]
		.filter(Boolean)
		.join(" · ");
	const lines = [
		`${head} → ${decision.decision}`,
		...decision.rationale.slice(0, 3).map((entry) => `依据 ${entry.evidenceId}：${entry.text}`),
		...decision.disagreements.slice(0, LIMITS.maxDisagreements).map((entry) => `分歧(${entry.agentId})：${entry.point}`),
		...decision.flipConditions.slice(0, LIMITS.maxFlipConditions).map((entry) => `翻转条件：${entry}`),
	];
	return lines.join("\n").slice(0, LIMITS.decisionChars * 2);
}
