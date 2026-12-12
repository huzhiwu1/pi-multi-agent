/**
 * 编排日志的序号信封（seq envelope）。
 *
 * 为什么存在：pi-durable 的 entry 没有 seq（上游只靠行序 + parentId 定顺序），进程被 kill -9 后
 * 读回的日志无法区分「写到一半被截断」和「确实没有后续事件」。本模块给我们自己的编排 entry 盖
 * {seq, prevSeq} 信封，并在读回时做三项校验：单调、无缺口、无重复——任一破坏即判 log-incomplete，
 * 恢复方必须停下走对账，不许当作完整日志继续推进相位。
 *
 * 边界：只管信封的盖章与校验，不碰存储、不 import pi-durable（那是 orchestration/port.ts 的职责）。
 * 契约：写侧用 createSeqStamper() 逐条盖章后随 entry 落盘；读侧把按落盘顺序扫回的信封交给
 * checkSeqChain()。校验发生在「磁盘读回」这个信任边界上，进程内传递的信封不重复校验。
 */

/** 盖在每条编排 entry 上的序号信封：seq 是本条序号，prevSeq 是声明的前驱（链头为 null）。 */
export interface SeqEnvelope {
	seq: number;
	prevSeq: number | null;
}

/** 单项破坏的判词。malformed 是形状坏（不是整数/越界），其余四种对应链上关系坏。 */
// 为什么没有 "non-monotonic"：链必须从 1 连续递增，任何"回退"要么撞上已见的号（duplicate），
// 要么跳过某个号（gap）——两者都先被检出，所以 non-monotonic 永远不可达。留着它就是死代码。
export type SeqFailureReason = "malformed" | "duplicate" | "gap" | "broken-link";

export interface SeqFailure {
	reason: SeqFailureReason;
	/** 破坏发生在输入数组的第几条（0 起）。 */
	at: number;
	/** 人读的一句话现场：期望什么、实际什么。 */
	detail: string;
}

/** 校验结果只有两态：链完整，或 log-incomplete（带第一条破坏的现场；fail-fast，不做级联报错）。 */
export type SeqCheckResult = { status: "ok" } | { status: "log-incomplete"; failure: SeqFailure };

/** 盖章器：从链头（seq=1）或恢复点连续发号。 */
export interface SeqStamper {
	/** 发出下一个信封；同一实例内保证连续。 */
	stamp(): SeqEnvelope;
	/** 最近发出的信封；还没发过为 null（恢复时用它决定 resumeAfter 传什么）。 */
	readonly last: SeqEnvelope | null;
}

/**
 * @param resumeAfter 恢复续盖时传入已落盘的最后一条信封；不传则从链头（seq=1, prevSeq=null）开始。
 *   故意不在这里校验 resumeAfter 本身：校验职责集中在 checkSeqChain，两处都校验会出现两套判词。
 */
export function createSeqStamper(resumeAfter?: SeqEnvelope): SeqStamper {
	let last: SeqEnvelope | null = resumeAfter ?? null;
	return {
		get last() {
			return last;
		},
		stamp() {
			const next: SeqEnvelope = last === null ? { seq: 1, prevSeq: null } : { seq: last.seq + 1, prevSeq: last.seq };
			last = next;
			return next;
		},
	};
}

function isSeqValue(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * 校验一条 run 的完整信封链（按落盘顺序）。链头必须是 seq=1 且 prevSeq=null——
 * 我们总是扫全量日志再校验，不支持中途开窗，所以链头缺失同样算 log-incomplete 而不是放行。
 */
export function checkSeqChain(envelopes: readonly SeqEnvelope[]): SeqCheckResult {
	const seen = new Set<number>();
	let previous: SeqEnvelope | null = null;
	for (let at = 0; at < envelopes.length; at++) {
		const envelope = envelopes[at];
		const shapeBroken = !isSeqValue(envelope.seq) || (envelope.prevSeq !== null && !isSeqValue(envelope.prevSeq));
		if (shapeBroken) {
			return {
				status: "log-incomplete",
				failure: { reason: "malformed", at, detail: `seq/prevSeq 不是合法整数：${JSON.stringify(envelope)}` },
			};
		}
		if (at === 0) {
			if (envelope.seq !== 1 || envelope.prevSeq !== null) {
				return {
					status: "log-incomplete",
					failure: {
						reason: "gap",
						at,
						detail: `链头必须是 seq=1 且 prevSeq=null，实际 seq=${envelope.seq}, prevSeq=${envelope.prevSeq}`,
					},
				};
			}
		} else {
			const prev = previous as SeqEnvelope; // 走到这里 previous 必非 null：at>0 且前序每轮都在末尾赋值
			if (seen.has(envelope.seq)) {
				return { status: "log-incomplete", failure: { reason: "duplicate", at, detail: `seq=${envelope.seq} 重复出现` } };
			}
			if (envelope.prevSeq !== prev.seq) {
				return {
					status: "log-incomplete",
					failure: { reason: "broken-link", at, detail: `声明 prevSeq=${envelope.prevSeq}，实际前一条 seq=${prev.seq}` },
				};
			}
			if (envelope.seq !== prev.seq + 1) {
				return {
					status: "log-incomplete",
					failure: { reason: "gap", at, detail: `期望 seq=${prev.seq + 1}，实际 seq=${envelope.seq}` },
				};
			}
		}
		seen.add(envelope.seq);
		previous = envelope;
	}
	return { status: "ok" };
}
