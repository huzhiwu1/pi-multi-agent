/**
 * 唤醒回执：`<runDir>/wake.json` —— 记录"这条 run 完成后，我们到底有没有/怎么叫醒主 agent"。
 *
 * 为什么需要（I-091，2026-12-14）：作业 `mxnf2w9-4m6` 15:04:33 结束，`codex-job` 条目与存档卡都在，
 * 但报告正文进上下文是十几分钟后——因为主 agent 正忙，走了 `deliverAs:"followUp"`。
 * 当时唯一的证据是"什么都没有"：既没写成功，也没写失败，更分不清"延迟/被吞/没发"。
 * 这个文件把三种投递模式与成功与否落盘，让"完成会主动唤醒"这句话变成可对账的事实。
 *
 * 边界：**只记录，不重试**。补偿（下次 turn 补摘要）是另一件事，别把两者混在一个模块里——
 * 记录失败不该影响唤醒，唤醒失败也不该让回执缺失。
 */
import { join } from "node:path";
import { atomicWriteJson } from "../core/atomic-write.js";

/** 投递模式与 `pi.sendMessage` 的对应关系（`ui/` 之外不应该出现这些字面量）。 */
export type WakeMode = "triggerTurn" | "followUp" | "nextTurn" | "skipped";

export interface WakeRecord {
	at: number;
	jobId: string;
	mode: WakeMode;
	/** 决定走哪个分支时的空闲判定（`state.lastCtx.isIdle()`；拿不到 ctx 时为 true）。 */
	idle: boolean;
	/** `sendMessage` 是否成功返回（抛错记 false，仍会写下这条）。 */
	delivered: boolean;
	/** 失败原因（delivered=false 时尽量给一句人话）。 */
	error?: string;
}

/**
 * 给一条 job 的每个 run 目录写同一份回执。
 *
 * 反直觉处：**目录不存在也静默跳过**。run 可能被 `/codex cleanup` 删掉，或是回执落盘前进程被 kill——
 * 这时抛错会把"作业已结束"的收尾流程打断，代价远大于少一条审计记录。
 */
export function recordWake(runDirs: readonly string[], record: WakeRecord): void {
	for (const dir of runDirs) {
		// 缺目录/不可写都由下面这个 try 吞掉：ENOENT 与 EACCES 的处理完全一样，
		// 再加一层 existsSync 只会多一次 TOCTOU（评审 Low）。
		try {
			atomicWriteJson(join(dir, "wake.json"), record);
		} catch {
			/* 审计失败不阻断收尾：唤醒本身已经发生或已失败，回执只是补充证据 */
		}
	}
}
