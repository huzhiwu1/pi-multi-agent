/**
 * 结构化边界错误码——移植自 cc-fleet teammate/types.go（Apache 2.0）。
 *
 * cc-fleet 的做法（types.go:38-50）：11 个 CODE 枚举常量供机器决策 + detail 词表供人诊断 +
 * 错误包装"never data"（atomic.go:44-45）。我们的映射：BOUNDARY_CODES 对应 GO 枚举，
 * formatBoundaryError 对应 detail 词表，HookDetail 不含 body 原文。
 *
 * 与 boundary-evidence.ts 的关系：boundary-evidence 是"事后取证"（写 JSONL），
 * 本模块是"同步 forward-fail 通道"（spawn/connect 失败时直接返回结构化错误码给 Pi）。
 * 两者互补——forward-fail 让 Pi 立刻知道发生了什么，取证留作回溯。
 */
export const BOUNDARY_CODES = {
	SPAWN_FAILED: "SPAWN_FAILED",
	SPAWN_TIMEOUT: "SPAWN_TIMEOUT",
	MCP_MISSING: "MCP_MISSING",
	MCP_MISMATCH: "MCP_MISMATCH",
	CONNECT_FAILED: "CONNECT_FAILED",
	REPORT_REJECTED: "REPORT_REJECTED",
	REPORT_MISSING: "REPORT_MISSING",
	STEER_LOST: "STEER_LOST",
	CANCEL_LOST: "CANCEL_LOST",
	MERGE_REFUSED: "MERGE_REFUSED",
} as const;

export type BoundaryCode = (typeof BOUNDARY_CODES)[keyof typeof BOUNDARY_CODES];

/** detail 词表（对应 cc-fleet types.go:66-89 的 DetailAgentDefShadowed 等）。 */
const DETAIL_WORDS: Record<BoundaryCode, string> = {
	[BOUNDARY_CODES.SPAWN_FAILED]: "agent 进程启动失败",
	[BOUNDARY_CODES.SPAWN_TIMEOUT]: "agent 进程启动超时",
	[BOUNDARY_CODES.MCP_MISSING]: "MCP server 未连接",
	[BOUNDARY_CODES.MCP_MISMATCH]: "MCP server 列表与预期不符",
	[BOUNDARY_CODES.CONNECT_FAILED]: "传输层连接失败",
	[BOUNDARY_CODES.REPORT_REJECTED]: "报告校验未通过",
	[BOUNDARY_CODES.REPORT_MISSING]: "未收到最终报告",
	[BOUNDARY_CODES.STEER_LOST]: "steer 消息投递失败",
	[BOUNDARY_CODES.CANCEL_LOST]: "cancel 操作未送达",
	[BOUNDARY_CODES.MERGE_REFUSED]: "merge 门禁未通过",
};

/**
 * 格式化边界错误——cc-fleet 风格：CODE + ":" + detail + ":" + context。
 * 机器可 grep、可统计、可测试；不含消息正文（atomic.go:44-45 "never data"）。
 */
export function formatBoundaryError(code: BoundaryCode, context: string): string {
	return `${code}: ${DETAIL_WORDS[code]}: ${context}`;
}

/** 用了哪个 agent/profile/sandbox 的元信息——加进 code 的行尾，方便聚合。 */
export function formatBoundaryMeta(agent: string, profile: string, sandbox: string): string {
	return `agent=${agent} profile=${profile} sandbox=${sandbox}`;
}
