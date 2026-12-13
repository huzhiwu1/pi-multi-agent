/**
 * 运行日志的落盘接口。
 *
 * 为什么在 store 而不是 bridge：bridge 负责"跟外部进程打交道"，它不该知道文件系统布局。
 * 之前 appendRetryDetail 直接 appendFileSync(progress.log)，让 bridge 成了隐形的存储层——
 * 换日志位置要改协议层，测试也得靠真文件才能验。
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";

/** 重试细节：写不进去也不能影响重试本身（诊断信息永远不能成为失败原因）。 */
export function appendRetryDetail(runDir: string, attempt: number, detail: string): void {
	try {
		const time = new Date().toTimeString().slice(0, 8);
		appendFileSync(join(runDir, "progress.log"), `[${time}] [automatic retry ${attempt}] ${detail.slice(-1000).replace(/\r/g, " ")}\n`);
	} catch {
		/* 日志不可写时静默跳过：重试能否进行与诊断落盘无关。 */
	}
}

/**
 * 续跑留痕：每条续跑一行。与 automatic retry 分开打 tag，回执上的两个计数才对得上日志。
 *
 * `idleSec` 是「距最后一次上游事件」的秒数：原先只写进 meta.json 的 `detailLastActivityAt`
 * （且无人读），meta 退役后这个数字必须留在可查的地方——它正是 idle-stalled 关卡的实测值。
 */
export function appendContinuationDetail(runDir: string, continuation: number, threadId: string, idleSec?: number): void {
	try {
		const time = new Date().toTimeString().slice(0, 8);
		const idle = idleSec === undefined ? "" : ` · 距上次事件 ${idleSec}s`;
		appendFileSync(
			join(runDir, "progress.log"),
			`[${time}] [continuation ${continuation}] 续跑同一 thread ${threadId.slice(0, 40)}${idle}\n`,
		);
	} catch {
		/* 与 appendRetryDetail 同口径：诊断落盘失败不该挡住续跑。 */
	}
}
