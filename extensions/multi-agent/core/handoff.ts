/**
 * Handoff carries an upstream conclusion and evidence pointers across agents.
 * Full transcripts amplify stale assumptions and consume the next agent's budget.
 * The tool validates the caller's payload before admission, the brief renders it,
 * and the store supplies the destination identity when the run is allocated.
 */
export interface HandoffEvidence {
	path: string;
	sha256?: string;
	lines?: [number, number];
	summary: string;
}

export interface HandoffInput {
	from: string;
	kind: "bug" | "contract" | "decision" | "repro";
	claim: string;
	impact: string[];
	evidence: HandoffEvidence[];
	repro?: string[];
	ask: string[];
	doNot: string[];
	confidence: "verified" | "suspected";
}

export interface Handoff extends HandoffInput {
	id: string;
	to: string;
}

const HANDOFF_TOKEN_LIMIT = 2000;
const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function isEvidence(value: unknown): value is HandoffEvidence {
	return (
		isRecord(value) &&
		Object.keys(value).every((key) => ["path", "summary", "sha256", "lines"].includes(key)) &&
		isText(value.path) &&
		isText(value.summary) &&
		value.summary.split(/\r\n|\r|\n/).length <= 3 &&
		(value.sha256 === undefined || (typeof value.sha256 === "string" && /^[a-f0-9]{64}$/i.test(value.sha256))) &&
		(value.lines === undefined ||
			(Array.isArray(value.lines) &&
				value.lines.length === 2 &&
				value.lines.every((line) => Number.isSafeInteger(line) && line > 0) &&
				value.lines[0] <= value.lines[1]))
	);
}

export function validateHandoff(value: unknown): { ok: true; handoff: HandoffInput } | { ok: false; error: string } {
	if (!isRecord(value)) return { ok: false, error: "handoff 必须是对象。" };
	const { from, kind, claim, impact, evidence, repro, ask, doNot, confidence } = value;
	if (!isText(claim)) return { ok: false, error: "handoff.claim 必须写一句非空结论。" };
	if (
		!isText(from) ||
		(kind !== "bug" && kind !== "contract" && kind !== "decision" && kind !== "repro") ||
		(confidence !== "verified" && confidence !== "suspected")
	)
		return {
			ok: false,
			error: "请填写 handoff.from、kind（bug / contract / decision / repro）和 confidence（verified / suspected）。",
		};
	if (!Array.isArray(evidence) || !evidence.every(isEvidence))
		return { ok: false, error: "handoff.evidence 每项须含 path 和最多三行的 summary，可选正序行区间 lines 和 sha256。" };
	if (!isTextList(impact) || !isTextList(ask) || !isTextList(doNot) || (repro !== undefined && !isTextList(repro)))
		return { ok: false, error: "请把 handoff.impact、ask、doNot 和可选的 repro 写为字符串数组。" };
	if (confidence === "verified" && !evidence.length && !repro?.length)
		return { ok: false, error: "handoff 的 verified 结论必须可追，请添加 evidence 指针或 repro 步骤。" };
	// A suspected repro can be used to ask a peer to establish the first evidence.
	if (kind !== "repro" && !evidence.length && !repro?.length && !ask.length)
		return { ok: false, error: "请至少添加 handoff.evidence、repro 或 ask 中的一项。" };
	const handoff: HandoffInput = {
		from,
		kind,
		claim,
		impact,
		evidence,
		...(repro === undefined ? {} : { repro }),
		ask,
		doNot,
		confidence,
	};
	const section = renderHandoff(handoff);
	// Mixed-language briefs need a heavier estimate for non-ASCII than English prose.
	const isAscii = (ch: string) => ch.charCodeAt(0) < 128;
	const ascii = [...section].filter(isAscii).join("");
	const estimatedTokens = Math.ceil(ascii.length / 4) + Buffer.byteLength(section) - ascii.length;
	if (estimatedTokens > HANDOFF_TOKEN_LIMIT) return { ok: false, error: "handoff 正文超过 2000 token（估算），请把大段原文改成指针。" };
	return { ok: true, handoff };
}

export function renderHandoff(handoff: HandoffInput): string {
	// JSON keeps user-provided newlines inside values so they cannot create brief sections.
	return ["## 9 上游交接", JSON.stringify(handoff, null, 2)].join("\n");
}
