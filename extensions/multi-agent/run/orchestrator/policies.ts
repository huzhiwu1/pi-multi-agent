/**
 * 派发策略判定：哪些结果值得重试、哪些报告值得修复。
 *
 * 原来的 orchestrator.ts 已顶到 450 行的 lint 上限，这两个判定是纯函数
 * （只依赖配置与结果），搬出来既降行数也让它们能被单独测试。
 */
import type { RunResult } from "../../core/types.js";
import { isTransportFailure } from "../../bridge/termination.js";

export interface PolicyContext {
	/** PI_CODEX_VALIDATE === "1" */
	validationEnabled: boolean;
	/** 配置了重试（PI_CODEX_RETRY !== "0"） */
	retryTransport: boolean;
	/** 装了调度器（并行/租约模式） */
	schedulerEnabled: boolean;
}

export const shouldRetryTransport = (result: RunResult, signal: AbortSignal | undefined, policy: PolicyContext): boolean =>
	!!(
		policy.retryTransport &&
		isTransportFailure(result) &&
		!signal?.aborted &&
		!result.bridgeError &&
		// 额度用尽与开关无关：重试只是把同一句 "usage limit" 再说三遍（实测 0 token、4 秒、3 次）。
		!result.feedback?.quotaExhausted &&
		(!policy.validationEnabled || !result.validation?.ok) &&
		(!policy.schedulerEnabled || (result.feedback?.transport && !result.feedback.quotaExhausted))
	);

export const shouldRepairReport = (result: RunResult, agent: string, signal: AbortSignal | undefined, policy: PolicyContext): boolean =>
	policy.validationEnabled &&
	result.status === "completed" &&
	result.validation?.repairable === true &&
	!result.bridgeError &&
	!signal?.aborted &&
	// 报告返工对两家都开：qoder 侧（DeepSeek-V4-Pro / GLM-5.4）同样经常不守 JSON 契约，
	// 而"整轮重派"比"同会话修格式"贵一个数量级（brief + ~17k 前缀 + 重读仓库）。
	// 安全性靠 reportOnly：repair 那一轮检测到任何工具调用立即中断（见 sdk-attempt 的 tool.result 分支）。
	(agent === "codex" || agent === "qoder");
