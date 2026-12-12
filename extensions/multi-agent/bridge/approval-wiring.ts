/**
 * 审批审计与传输之间的接线（为什么单独一个文件）：
 * `run/orchestrator/sdk-attempt.ts` 已经顶到 450 行上限，而这段逻辑要在两个传输分支里各写一次。
 * 抽出来后 sdk-attempt 只留一行调用，接线本身也有地方放用例。
 *
 * 边界：权限控制已删除，这里只创建有界收集器，不做任何命令判定。
 * qoder / app-server 收到审批请求时固定 allow 并逐条留痕；文件工具没有审批往返，不伪造条目。
 */
import { createApprovalCollector, type ApprovalDecisionEntry } from "../core/approval-policy.js";
import type { TransportName } from "./transport.js";

/** 每条传输都创建收集器：放行也必须可审计，不再存在关闭留痕的审批档位。 */
export function approvalCollectorFor(transport: TransportName): ApprovalDecisionEntry[] {
	return createApprovalCollector(transport);
}
