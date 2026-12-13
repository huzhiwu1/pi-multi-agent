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
import { isSent, markSent, readRequestIdMessage, type ChannelMessage } from "../core/message-channel.js";

export type MessageDeliveryResult = {
	delivered: boolean;
	method: "steer" | "queue-only" | "already-sent" | "duplicate";
};
export type DeliveryMetadata = { runDir: string; messageId: string };

export interface MessageDelivery {
	/** 把一条消息投递进 agent 的上下文。用了哪个投递方式也会写进去。 */
	deliver(msg: ChannelMessage): Promise<MessageDeliveryResult>;
}

/**
 * 基于 `codex_steer` 的消息投递——只对**还在跑的 app-server / qoder SDK** 传输有效。
 * exec 传输或已收工的 agent 退回 queue-only（消息留在磁盘，下次派发时读取）。
 */
export function createSteerRelay(
	steer: (run: string, message: string, metadata?: DeliveryMetadata) => Promise<{ status: string; reason?: string }>,
	runId: string,
	runDir: string,
): MessageDelivery {
	// 同一个 relay 的并发调用共享 Promise；否则两个调用都可能在对方写 .sent 前通过检查。
	const inFlight = new Map<string, Promise<MessageDeliveryResult>>();
	return {
		deliver(msg) {
			if (isSent(runDir, msg.id)) return Promise.resolve({ delivered: true, method: "already-sent" });
			// requestId 去重：claim 已被**另一条**消息占有时，本条是重复投递——不 steer、不 markSent。
			// 与上面 isSent 的区别：isSent 按消息 id 查投递状态，这里按 requestId 查"这笔逻辑请求
			// 是否已经入队"，挡住"同一请求换个 id 再来一次"的重复派发。与 isSent 一样是读盘判定，
			// 不引入写竞争——claim 的写入在 pushMessage 里已经原子完成。
			if (msg.requestId !== undefined) {
				const owner = readRequestIdMessage(runDir, msg.requestId);
				if (owner !== undefined && owner.id !== msg.id) {
					return Promise.resolve({ delivered: false, method: "duplicate" });
				}
			}
			const pending = inFlight.get(msg.id);
			if (pending) return pending;
			const delivery = (async (): Promise<MessageDeliveryResult> => {
				const prefix = msg.type === "answer" ? "回答" : msg.type === "discovery" ? "来自上游" : "消息";
				try {
					const attempt = await steer(runId, `[${prefix}] ${msg.body}`, { runDir, messageId: msg.id });
					if (attempt.status === "applied") {
						// 走统一原语 markSent（atomicClaim 语义），不要自己 writeFileSync：
						// 消息目录只经 atomicClaim 写入是不变量，绕过去就变成"两套写路径"（评审 P2）。
						markSent(runDir, msg.id, "steer");
						return { delivered: true, method: "steer" };
					}
				} catch {
					// LiveSessions 已记录传输错误；磁盘消息保留给 resume，不能把传输异常变成消息丢失。
				}
				return { delivered: false, method: "queue-only" };
			})().finally(() => inFlight.delete(msg.id));
			inFlight.set(msg.id, delivery);
			return delivery;
		},
	};
}
