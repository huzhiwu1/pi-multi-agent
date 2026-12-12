/**
 * 运行期开关（`/codex orchestration on|off`）。
 *
 * 为什么需要它：开关读的是进程环境变量，`/reload` 只会重建扩展、**改不了已经启动的进程环境**。
 * 没有这条命令，用户想试一次就得先退出 Pi、带 `PI_MULTI_AGENT_ORCHESTRATION=1` 重启。
 *
 * 边界：只做"打开/关闭端口"这一件事。惰性 import 仍在运行时进行——依赖没装时这里抛错由调用方
 * 转成一条可读提示，不会让扩展加载失败。
 */
import type { ExtensionState } from "../core/types.js";
import { initOrchestration } from "./init.js";
import { ensureBaseline, orchestrationRoot, orchestrationStorageRoot, setEnabledFlag } from "./paths.js";
import { pruneOrchestrationRoots, retentionDays } from "./retention.js";

export interface EnableResult {
	readonly ok: boolean;
	readonly message: string;
}

export interface EnableDeps {
	/** 注入点：测试用它替掉真实的 port 初始化（避免依赖 pi-durable）。 */
	readonly init?: (options: { storageRoot: string; runsDir?: string }) => ReturnType<typeof initOrchestration>;
}

/**
 * 进程内单例：三个入口（session_start / 命令 / 双写自愈）都可能同时想开端口。
 * 没有这道闸，两个 port 实例会各自 acquireOwnerLock 而**同 pid 的锁会被接管**（这是修
 * "残留锁把自己锁在只读"时放宽的判据），于是双可写 → main.jsonl 交叉 append → seq 冲突 →
 * 整份日志被判 log-incomplete，恢复与重派全停。
 *
 * 判据：只有"真的在跑"的那次算数，其余调用者 await 同一个 promise（结果一致，不会各开一个）。
 */
let inflightEnable: Promise<EnableResult> | undefined;

export async function enableOrchestration(state: ExtensionState, cwd: string, deps: EnableDeps = {}): Promise<EnableResult> {
	if (state.orchestration) {
		state.orchestrationEnabled = true;
		return { ok: true, message: "编排真相层已在运行。" };
	}
	if (inflightEnable) return inflightEnable; // 并发入口复用同一次打开（三入口都会走到这里）
	// 注入优先（测试）；否则走真实 port（惰性 import，见 createPortLazy）
	const init: NonNullable<EnableDeps["init"]> =
		deps.init ??
		// createPort 必须是同步返回；真实工厂是 async import，所以要先拿到模块再同步建实例
		((options) =>
			import("./port.js").then(({ createOrchestrationPort }) =>
				initOrchestration({ ...options, createPort: createOrchestrationPort }),
			));

	inflightEnable = doEnable();
	try {
		return await inflightEnable;
	} finally {
		inflightEnable = undefined;
	}

	async function doEnable(): Promise<EnableResult> {
		const ownerRoot = orchestrationRoot(cwd);
		// 记下"日志从此刻起生效"：丢写判定只认基线之后的回执（否则历史 run 会全被误报）
		ensureBaseline(ownerRoot);
		const pruned = pruneOrchestrationRoots(ownerRoot, { days: retentionDays() });
		const result = await init({ storageRoot: orchestrationStorageRoot(cwd), runsDir: state.runsDir });
		if (result.unavailable) {
			// 失败不留半开状态：orchestrationEnabled 保持原值，端口不挂（否则后续双写静默失败）
			state.orchestrationUnavailable = result.unavailable;
			return { ok: false, message: `打开失败：${result.unavailable}` };
		}
		state.orchestrationEnabled = true;
		state.orchestrationCwd = cwd; // 自愈时复用它，避免 process.cwd() 与 ctx.cwd 不一致造成两套根
		setEnabledFlag(true); // 记住选择：下次 /reload 或新会话自动开
		state.orchestration = result.port;
		state.orchestrationUnavailable = undefined;
		state.orchestrationReadOnly = result.readOnly;
		state.orchestrationRecovery = result.recovery;
		// 自动补齐提问事实：文件是权威源、日志是副本，缺的部分是**可重建的**，
		// 不该让用户去敲 `backfill`（实测用户抱怨"为什么需要我手动打"）。
		// 只补"文件有日志没有"的事实，绝不改写日志已有结论；失败不影响启用。
		let backfilled = 0;
		try {
			const { backfillQuestions, readFileQuestions } = await import("./question-reconcile.js");
			if (state.orchestration && state.runsDir) {
				const files = readFileQuestions(state.runsDir).questions;
				const applied = await backfillQuestions(state.orchestration, files, { apply: true });
				backfilled = applied.applied;
			}
		} catch {
			/* 补齐失败不影响使用：`/codex orchestration questions` 仍能看到差异 */
		}
		const interrupted = result.recovery?.filter((decision) => decision.action === "settle-interrupted").length ?? 0;
		const parts = [
			result.readOnly ? `只读（${result.readOnly}）` : "可写",
			backfilled > 0 ? `已自动补齐 ${backfilled} 条提问记录` : undefined,
			`存储：${orchestrationStorageRoot(cwd)}`,
			interrupted > 0 ? `待结算 ${interrupted} 个中断的 run` : undefined,
			pruned.removed.length > 0 ? `已清理 ${pruned.removed.length} 天旧日志` : undefined,
		];
		return { ok: true, message: `编排真相层已启用（${parts.filter(Boolean).join("；")}）` };
	}
}

export async function disableOrchestration(state: ExtensionState): Promise<EnableResult> {
	const port = state.orchestration;
	state.orchestrationEnabled = false;
	setEnabledFlag(false);
	state.orchestration = undefined;
	state.orchestrationReadOnly = undefined;
	state.orchestrationRecovery = undefined;
	if (!port) return { ok: true, message: "编排真相层已关闭（本就未运行）。" };
	try {
		await port.close();
		return { ok: true, message: "编排真相层已关闭。" };
	} catch (error) {
		return { ok: false, message: `关闭失败：${error instanceof Error ? error.message : String(error)}` };
	}
}
