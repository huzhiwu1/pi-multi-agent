/**
 * 审批审计层：权限控制已删除，审批请求由各传输直接放行；本模块只保留
 * 有界留痕收集器与「传输有没有中途审批通道」的结构事实，不判定命令、不读环境开关。
 *
 * 契约边界：
 *  - qoder / app-server 每收到一次审批请求，都回复 allow 并写入 approvalDecisions；
 *    文件工具按 SDK 既有权限约定直接放行，不制造一条并未发生的审批记录。
 *  - approvalCapability(exec)=false 只表示一次性 spawn 没有 backchannel，不表示拒绝执行。
 *    exec 的 no-backchannel 条目同样是审计事实，不是权限策略。
 *  - 回执恒写 effectiveApprovalPolicy="allow-all"，回答本次运行采用的无权限控制口径。
 */

import type { TransportName } from "../bridge/transport.js";

/** 审批请求放行使用 allow-all；exec 无中途通道另用 deny-no-backchannel 描述结构事实。 */
export type ApprovalCategory = "deny-no-backchannel" | "allow-all";
/** deny 仅用于 exec 的 no-backchannel 审计；实际审批请求只会产生 allow。 */
export type ApprovalVerdict = "allow" | "deny";

/** 这条传输能否在中途回审批应答。exec 没有 backchannel → false；三条 SDK/服务协议都能回 → true。 */
export function approvalCapability(transport: TransportName): { approvalResponse: boolean } {
	return { approvalResponse: transport !== "exec" };
}

/**
 * 单次审批留痕条目，汇聚到回执的 approvalDecisions 数组里。
 * transport 字段区分 qoder canUseTool 与 app-server 服务端请求；原始 command 与响应理由一并保留。
 */
export interface ApprovalDecisionEntry {
	tool: string;
	command: string;
	verdict: ApprovalVerdict;
	reason: string;
	category: ApprovalCategory;
	transport: TransportName;
}

/** 回执里 approvalDecisions 数组的硬上限：超出后丢弃最旧条目，防止无限增长。 */
export const APPROVAL_DECISIONS_LIMIT = 20;

/**
 * 有界收集器：push 到上限后静默丢弃最旧条目（不抛错——运行中抛错会打断派发）。
 * 为什么不用 Ring Buffer：条目数量极少（≤20），Array.shift 的 O(n) 在此规模下无实际开销。
 * 调用方传完整 ApprovalDecisionEntry（含 transport），收集器只负责限界。
 */
export function createApprovalCollector(transport: TransportName): ApprovalDecisionEntry[] {
	const entries: ApprovalDecisionEntry[] = [];
	const nativePush = entries.push.bind(entries);
	// 重写 push 加上限界逻辑；类型签名不变，调用方无感。transport 由工厂闭包提供默认值，
	// 调用方若显式传了 transport 则以传入值为准（覆盖闭包默认）。
	entries.push = ((...items: ApprovalDecisionEntry[]) => {
		for (const item of items) {
			if (entries.length >= APPROVAL_DECISIONS_LIMIT) entries.shift();
			nativePush(item.transport ? item : { ...item, transport });
		}
		return entries.length;
	}) as typeof entries.push;
	return entries;
}
