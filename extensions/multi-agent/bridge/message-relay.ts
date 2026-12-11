/**
 * 消息投递：把 Pi 侧的消息推到 agent 能读到的地方（MCP 工具的返回值 / steered 提示）。
 *
 * 为什么不能复用现有的 `codex_steer`：steer 是 "下一轮边界投递一句话"，而消息通道里的
 * answer 消息需要带 `replyTo`、discovery 消息需要进共享板——结构不一样。
 *
 * 两种投递路径（按 agent 是否还在跑）：
 * 1. agent 还在跑 → `codex_steer` 把消息摘要推进去（agent 下一轮读到）。
 *    完整消息仍在队列里——agent 可以用 `pi_message({ replyTo: "msg-003" })` 来追问。
 * 2. agent 已收工 → 消息留在队列里，下次 resume / 新 agent 读得到。
 *
 * 边界：本模块**不负责**起 agent 进程、不管理 MCP 连接——只负责"把消息搬到 agent 当前能读到的地方"。
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelMessage } from "../core/message-channel.js";

export interface MessageDelivery {
	/** 把一条消息投递进 agent 的上下文。用了哪个投递方式也会写进去。 */
	deliver(msg: ChannelMessage): Promise<{ delivered: boolean; method: "steer" | "queue-only" }>;
}

/**
 * 基于 `codex_steer` 的消息投递——只对**还在跑的 app-server / qoder SDK** 传输有效。
 * exec 传输或已收工的 agent 退回 queue-only（消息留在磁盘，下次派发时读取）。
 */
export function createSteerRelay(
	steer: (run: string, message: string) => Promise<{ status: string; reason?: string }>,
	runId: string,
	runDir: string,
): MessageDelivery {
	return {
		async deliver(msg) {
			const prefix = msg.type === "answer" ? "回答" : msg.type === "discovery" ? "来自上游" : "消息";
			const attempt = await steer(runId, `[${prefix}] ${msg.body}`);
			if (attempt.status === "applied") {
				// 标注这条消息已经投递过（幂等：不重复推）
				try {
					const sentFile = join(runDir, "messages", `${msg.id}.sent`);
					writeFileSync(sentFile, JSON.stringify({ method: "steer", ts: Date.now() }));
				} catch {
					/* 标注失败不影响消息本身 */
				}
				return { delivered: true, method: "steer" };
			}
			return { delivered: false, method: "queue-only" };
		},
	};
}
