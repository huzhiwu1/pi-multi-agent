/**
 * 编排端口的启动序列（B0.6）。抽出来是为了**可测**：入口只留三行调用。
 *
 * 固定顺序：`open({paused:true}) → inspectLive() → recover() → resume()`。
 * 先 resume 会让调度器抢在足迹判定之前重进 handler（等于把已执行的活再跑一遍）。
 *
 * 失败语义（评审 F3/F4/F5 要求）：
 * - open 成功但后面任一步抛错 → **close 掉已打开的端口**，不留孤儿 harness；
 * - 只读（存储被别的活进程占用 / 打不开）时**仍然返回端口**，让 `/codex orchestration` 能显示原因；
 * - 失败与恢复决策都要留痕（返回给调用方，由入口提示一次），不许静默。
 */
import type { OrchestrationPort, RecoveryDecision } from "./port.js";

export interface InitOptions {
	readonly storageRoot: string;
	/** 传进 port.open：launched 的 run 要交叉查磁盘回执 */
	readonly runsDir?: string;
	/** 注入点：测试用它模拟"依赖缺失/打不开"。 */
	readonly createPort: () => OrchestrationPort;
}

export interface InitResult {
	readonly port?: OrchestrationPort;
	/** 不可用原因（依赖缺失、存储损坏……）。与 port 互斥：只读时给 port，给不 port 时给原因。 */
	readonly unavailable?: string;
	readonly readOnly?: string;
	readonly recovery?: readonly RecoveryDecision[];
}

export async function initOrchestration(options: InitOptions): Promise<InitResult> {
	let port: OrchestrationPort | undefined;
	try {
		// createPort 也可能抛（依赖没装时 import 就失败）：必须在 try 里，否则入口的 catch 兜不住。
		port = options.createPort();
		await port.open({ storageRoot: options.storageRoot, runsDir: options.runsDir, paused: true });
		const readOnly = port.readOnly();
		if (readOnly !== undefined) {
			// 只读不是"没开成"：保留端口，让观测面能显示原因（F7）
			return { port, readOnly, unavailable: undefined };
		}
		await port.inspectLive();
		const recovery = await port.recover();
		port.resume();
		return { port, recovery };
	} catch (error) {
		// 半途失败：必须把已打开的 harness 关掉（否则 fd/watcher 泄漏，reload 后还会双开）
		await port?.close().catch(() => undefined);
		return { unavailable: error instanceof Error ? error.message : String(error) };
	}
}
