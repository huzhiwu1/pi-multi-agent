/**
 * 消息通道：agent ⟷ Pi 之间的**唯一**通信原语（2026-12-11 重构）。
 *
 * 为什么是"唯一"：之前有四条独立通道（brief 是单向、blocker 是单向、steer 是单向、report 是单向），
 * 每条各自落盘、各自消费——每加一个"agent 想说点什么"的场景就多一套格式，典型的技术债。
 *
 * 改成一个通用消息队列后：
 * - `question`（agent → lead）、`answer`（lead → agent）、`blocker`（agent 停下）
 *   `info`/`discovery`（agent 之间的发现传递）共用同一组读写与原语。
 * - 消费方只看 `type`，不再有"这个字段在 meta 里、那个字段在 report 里"的分散。
 *
 * 边界：消息是**本 run 内**的（`<runDir>/messages/`），不跨 run；跨 run 通信走 DAG 产物传递
 * （`dag-artifacts.ts`）。与 `report.json` 的关系：report 是"最终结果"，消息是"过程中的对话"——
 * 一条 blocker 消息会导致 agent 状态转 `awaiting`，但 report.json 仍由 `submit_report` 独占提交。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { atomicClaim } from "./atomic-write.js";

export type MessageType = "question" | "answer" | "blocker" | "info" | "discovery";
export type MessageFrom = "agent" | "lead";

export interface ChannelMessage {
	id: string;
	from: MessageFrom;
	to: string; // "lead" | "task-<id>" | "agent"
	type: MessageType;
	body: string;
	ts: number; // epoch ms
	replyTo?: string;
	requestId?: string;
}

const MSG_DIR = "messages";

export function ensureMessageDir(runDir: string): string {
	const dir = join(runDir, MSG_DIR);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	return dir;
}

/**
 * requestId 是调用方给的去重键，属于外部输入边界：它要变成文件名（`req-<requestId>.json`），
 * 所以字符集必须排除路径分隔符（防穿越）并限制长度（防文件名超限与滥用）。
 */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function validateRequestId(requestId: string): void {
	if (!REQUEST_ID_PATTERN.test(requestId)) {
		throw new Error(`非法 requestId（${JSON.stringify(requestId)}）：只允许 1~128 位字母、数字、点、下划线、连字符，不能含路径分隔符`);
	}
}

/** requestId 消息的文件名——`req-` 前缀与 nextMessageId 的 `msg-` 前缀错开，两类文件不可能互相撞名。 */
function requestIdFile(requestId: string): string {
	validateRequestId(requestId);
	return `req-${requestId}.json`;
}

function readMessageFile(file: string): ChannelMessage | undefined {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as ChannelMessage;
		return parsed?.id ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** 读某 requestId 已经占有的消息；不存在 / requestId 非法 / 文件损坏都返回 undefined。 */
export function readRequestIdMessage(runDir: string, requestId: string): ChannelMessage | undefined {
	if (!REQUEST_ID_PATTERN.test(requestId)) return undefined;
	return readMessageFile(join(runDir, MSG_DIR, requestIdFile(requestId)));
}

export type PushMessageResult = { file: string; claimed: boolean; deduped: boolean; message: ChannelMessage };

/**
 * 推一条消息进队列——原子认领（linkSync EEXIST 去重）。
 *
 * 传了 requestId 时，消息文件本身就是 claim 文件（`req-<requestId>.json`）：linkSync 一次
 * 同时完成"认领"与"写消息"，不存在 claim 成功但消息没写的中间态（两段式会留下崩溃窗口）。
 * 认领失败 = 同一 requestId 已有消息，返回既有消息 + deduped:true，调用方不得再投递——
 * 与 id 撞号的 claimed=false 不同：那条要换 id 重试，这条是"这笔请求已经成功过"。
 * 不传 requestId（参数与 msg.requestId 都没有）时，行为与之前完全一致。
 */
export function pushMessage(runDir: string, msg: ChannelMessage, requestId?: string): PushMessageResult {
	const dedupeKey = requestId ?? msg.requestId;
	// 校验先于任何磁盘操作：非法 requestId 抛错时连 messages/ 目录都不建。
	const claimFile = dedupeKey !== undefined ? requestIdFile(dedupeKey) : undefined;
	const dir = ensureMessageDir(runDir);
	const file = join(dir, claimFile ?? `${msg.id}.json`);
	const claimed = atomicClaim(file, JSON.stringify(msg, null, 2));
	if (claimed) return { file, claimed: true, deduped: false, message: msg };
	if (dedupeKey !== undefined) {
		return { file, claimed: false, deduped: true, message: readMessageFile(file) ?? msg };
	}
	return { file, claimed: false, deduped: false, message: msg };
}

/** 读队列里的所有消息，按时间排序（旧在前）。 */
export function readMessages(runDir: string): ChannelMessage[] {
	const dir = join(runDir, MSG_DIR);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => readMessageFile(join(dir, name)))
		.filter((msg): msg is ChannelMessage => !!msg)
		.sort((a, b) => a.ts - b.ts);
}

/** 给一个待发消息生成 id（去重用）。格式：`msg-<序号>`，序号从已有消息中推断。 */
/** 生成下一条消息的 id——ts+pid 避免目录计数竞态（cc-fleet queue-lock.ts:111-113 做法）。 */
let _seq = 0;
export function nextMessageId(): string {
	// 进程内单调 seq：ts+pid 在同一毫秒内会撞号（lead 连发多条答复几乎必然同毫秒），
	// 撞号后 atomicClaim 返回 claimed=false，那条消息就静默丢了（评审 P1）。
	return `msg-${Date.now()}-${process.pid}-${++_seq}`;
}

/** 需要回答的消息（question / blocker 且没有 replyTo 的）。 */
export function unansweredMessages(runDir: string): ChannelMessage[] {
	const all = readMessages(runDir);
	// 只有 type=answer 才算答复：追问（question 带 replyTo）不能把原问题移出待答列表。
	const answered = new Set(all.filter((msg) => msg.type === "answer" && msg.replyTo).map((msg) => msg.replyTo));
	return all.filter((msg) => (msg.type === "question" || msg.type === "blocker") && !answered.has(msg.id));
}

/** 为一条消息生成答复消息（自动设 replyTo + to 反向）。 */
export function replyMessage(original: ChannelMessage, body: string, id: string): ChannelMessage {
	return {
		id,
		from: "lead",
		to: original.from,
		type: "answer",
		body,
		ts: Date.now(),
		replyTo: original.id,
	};
}

/**
 * 标记一条消息已投递——写 `<msgId>.sent` 标记文件（幂等，重复调用无副作用）。
 * 为什么单独一个文件而不是改消息本身：消息是不可变的（审计要求），投递状态是可变的事实。
 */
export function markSent(runDir: string, msgId: string, method: string): void {
	const dir = ensureMessageDir(runDir);
	const marker = join(dir, `${msgId}.sent`);
	try {
		atomicClaim(marker, JSON.stringify({ method, ts: Date.now() }));
	} catch {
		/* 标记失败不影响消息本身 */
	}
}

/** 这条消息是否已经投递过（有 .sent 标记）。 */
export function isSent(runDir: string, msgId: string): boolean {
	return existsSync(join(ensureMessageDir(runDir), `${msgId}.sent`));
}

/**
 * 把一条 `to: "task-<id>"` 的消息路由到目标 run 的队列。
 *
 * 为什么不在 pushMessage 里做：跨 run 路由需要知道 dag manifest（task id → runId），
 * 那是 ArtifactPort 的职责。这里只做纯路由计算——给 manifest 和一个 task id，
 * 返回目标 runDir；找不到就返回 undefined（调用方决定：丢弃还是升级为发给 lead）。
 */
export function route(to: string, lookup: (taskId: string) => string | undefined): string | undefined {
	if (!to.startsWith("task-")) return undefined;
	return lookup(to.slice("task-".length));
}
