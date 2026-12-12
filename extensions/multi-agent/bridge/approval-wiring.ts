/**
 * 审批审计与传输之间的接线（为什么单独一个文件）：
 * `run/orchestrator/sdk-attempt.ts` 已经顶到 450 行上限，而这段逻辑要在两个传输分支里各写一次。
 * 抽出来后 sdk-attempt 只留一行调用，接线本身也有地方放用例。
 *
 * 边界：权限控制已删除，这里只创建有界收集器并描述 exec 的结构限制，不做任何命令判定。
 * qoder / app-server 收到审批请求时固定 allow 并逐条留痕；文件工具没有审批往返，不伪造条目。
 *
 * exec 没有中途通道：记一条 `deny(no-backchannel)` 表示「无法应答审批」，不是拒绝命令执行，
 * 更不许记成「已询问」——没有通道的「问了」会让回执失真。
 */
import { createApprovalCollector, type ApprovalDecisionEntry } from "../core/approval-policy.js";
import type { TransportName } from "./transport.js";

/** 每条传输都创建收集器：放行也必须可审计，不再存在关闭留痕的审批档位。 */
export function approvalCollectorFor(transport: TransportName): ApprovalDecisionEntry[] {
	return createApprovalCollector(transport);
}

/**
 * exec 分支的唯一留痕：它一次性 spawn、跑完才回，模型根本没有机会中途问。
 * 所以这里记的**不是**某条具体命令被拒，而是「这条传输结构上无法审批」这一事实。
 */
export function noBackchannelDecisions(): ApprovalDecisionEntry[] {
	const decisions = approvalCollectorFor("exec");
	decisions.push({
		tool: "exec",
		command: "*",
		verdict: "deny",
		reason: "no-backchannel",
		category: "deny-no-backchannel",
		transport: "exec",
	});
	return decisions;
}
