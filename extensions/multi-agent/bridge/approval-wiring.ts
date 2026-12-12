/**
 * 审批策略与传输之间的那一小段接线（为什么单独一个文件）：
 * `run/orchestrator/sdk-attempt.ts` 已经顶到 450 行上限，而这段逻辑要在两个传输分支里各写一次。
 * 抽出来后 sdk-attempt 只留一行调用，接线本身也有地方放用例。
 *
 * 边界：只决定"这次运行要不要开收集器"以及"exec 该记什么"，不做判定（判定在 core/approval-policy.ts）。
 *
 * 契约（与审批口径一致，改之前先读）：
 *  - 默认 off：不建收集器、回执不出现 approvalDecisions（默认关必须与今天逐字节一致）；
 *  - exec 没有中途通道：策略非 off 时记一条 `deny(no-backchannel)`，**不许记成"已询问"**——
 *    没有通道的"问了"是谎言，会让回执把没批准的命令洗成已批准。
 */
import { approvalPolicyFromEnv, createApprovalCollector, type ApprovalDecisionEntry } from "../core/approval-policy.js";
import type { TransportName } from "./transport.js";

/** 策略非 off 时给这条传输开一个收集器；off 档返回 undefined，调用方据此不加字段。 */
export function approvalCollectorFor(transport: TransportName): ApprovalDecisionEntry[] | undefined {
	if (approvalPolicyFromEnv() === "off") return undefined;
	return createApprovalCollector(transport);
}

/**
 * exec 分支的唯一留痕：它一次性 spawn、跑完才回，模型根本没有机会中途问。
 * 所以这里记的**不是**某条具体命令被拒，而是"这条传输结构上无法审批"这一事实。
 */
export function noBackchannelDecisions(): ApprovalDecisionEntry[] | undefined {
	const decisions = approvalCollectorFor("exec");
	decisions?.push({
		tool: "exec",
		command: "*",
		verdict: "deny",
		reason: "no-backchannel",
		category: "deny-no-backchannel",
		transport: "exec",
	});
	return decisions;
}
