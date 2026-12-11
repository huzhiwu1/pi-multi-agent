/**
 * 消息时间线视图——把"agent 在想什么"变成人能扫一眼的东西（ARCHITECTURE-V4 §8）。
 *
 * 为什么需要：V3 只有回执里一行摘要，agent 到底问了什么、发现了什么、Pi 答了什么，
 * 全在 messages/*.json 里没人看见。质控与可见性都订阅同一条通道之后，
 * "谁在等答案、等多久"必须一眼可见——否则待裁决/待回答会一直堆着。
 *
 * 只读投影：不改任何状态；answer/cancel 仍走 ControlService。
 */
import { readMessages, type ChannelMessage } from "../core/message-channel.js";

/** 类型标注：让人不用记 type 的名字。 */
const LABEL: Record<ChannelMessage["type"], string> = {
	question: "问",
	answer: "答",
	blocker: "阻",
	discovery: "发现",
	info: "通知",
};

function ago(ts: number, now: number): string {
	const sec = Math.max(0, Math.round((now - ts) / 1000));
	if (sec < 60) return `${sec}s 前`;
	const min = Math.round(sec / 60);
	if (min < 60) return `${min}m 前`;
	const hour = Math.round(min / 60);
	return hour < 24 ? `${hour}h 前` : `${Math.round(hour / 24)}d 前`;
}

/** 折叠长正文——时间线要能扫，不该被一条长消息占满屏。 */
function clip(text: string, limit = 80): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length > limit ? `${oneLine.slice(0, limit)}…` : oneLine;
}

export interface TimelineOptions {
	/** 只列未答的 question/blocker（页脚/待办视角） */
	onlyUnanswered?: boolean;
	limit?: number;
	now?: number;
}

export function renderTimeline(runDir: string, options: TimelineOptions = {}): string[] {
	const now = options.now ?? Date.now();
	const all = readMessages(runDir);
	const answered = new Set(all.filter((m) => m.replyTo).map((m) => m.replyTo));
	const shown = options.onlyUnanswered ? all.filter((m) => (m.type === "question" || m.type === "blocker") && !answered.has(m.id)) : all;
	const limit = options.limit ?? (options.onlyUnanswered ? 5 : 20);
	if (!shown.length) return [options.onlyUnanswered ? "（没有待答消息）" : "（这个 run 还没有消息）"];
	return shown.slice(-limit).map((msg) => {
		const dir = msg.from === "agent" ? `${msg.to} ←` : `${msg.to} →`;
		return `${LABEL[msg.type] ?? msg.type} ${dir} ${clip(msg.body)}（${ago(msg.ts, now)}）`;
	});
}

/** 待答计数——页脚与 board 用它，替代原来读 questions.json 的口径。 */
export function unansweredCount(runDir: string): number {
	const all = readMessages(runDir);
	const answered = new Set(all.filter((m) => m.replyTo).map((m) => m.replyTo));
	return all.filter((m) => (m.type === "question" || m.type === "blocker") && !answered.has(m.id)).length;
}
