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
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync, rmSync } from "node:fs";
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
}

const MSG_DIR = "messages";

export function ensureMessageDir(runDir: string): string {
	const dir = join(runDir, MSG_DIR);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	return dir;
}

/** 推一条消息进队列——原子写（temp+rename），防并发覆盖 + 去重。 */
export function pushMessage(runDir: string, msg: ChannelMessage): string {
	const dir = ensureMessageDir(runDir);
	const file = join(dir, `${msg.id}.json`);
	if (existsSync(file)) return file; // 幂等：已存在的不覆盖
	const tmp = file + ".tmp";
	try {
		writeFileSync(tmp, JSON.stringify(msg, null, 2));
		renameSync(tmp, file);
	} catch (e) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			/* best effort */
		}
		throw e;
	}
	return file;
}

/** 读队列里的所有消息，按时间排序（旧在前）。 */
export function readMessages(runDir: string): ChannelMessage[] {
	const dir = join(runDir, MSG_DIR);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => {
			try {
				return JSON.parse(readFileSync(join(dir, name), "utf8")) as ChannelMessage;
			} catch {
				return undefined;
			}
		})
		.filter((msg): msg is ChannelMessage => !!msg?.id)
		.sort((a, b) => a.ts - b.ts);
}

/** 给一个待发消息生成 id（去重用）。格式：`msg-<序号>`，序号从已有消息中推断。 */
/** 生成下一条消息的 id——用目录文件数而非内存计数，防并发。 */
export function nextMessageId(runDir: string): string {
	const dir = ensureMessageDir(runDir);
	const count = readdirSync(dir).filter((name) => name.endsWith(".json")).length;
	return `msg-${String(count + 1).padStart(3, "0")}`;
}

/** 需要回答的消息（question / blocker 且没有 replyTo 的）。 */
export function unansweredMessages(runDir: string): ChannelMessage[] {
	const all = readMessages(runDir);
	const answered = new Set(all.filter((msg) => msg.replyTo).map((msg) => msg.replyTo));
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
