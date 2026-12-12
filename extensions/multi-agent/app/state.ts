/**
 * 装配根负责选择会话服务并把同一实例注入各层。
 * 依赖 UI、run、bridge 和 store 是此处的职责，业务层无需导入装配根。
 * 初始化顺序保留恢复任务先于看板订阅，首次展示即可读取恢复后的状态。
 */
import { createAppServerPool } from "../bridge/app-server-pool.js";
import { createLiveSessions } from "../bridge/live-sessions.js";
import { createQuestions } from "../ui/questions.js";
import type { Board, ExtensionState } from "../core/types.js";
import { ensureOrchestrationPort } from "../orchestration/mirror.js";
import { orchestrationEnabled } from "../orchestration/paths.js";
import { createBoard, subscribeBoard } from "../ui/board.js";
import type { RunnerHooks } from "../bridge/runner-hooks.js";
import { createLifecycleBus } from "../core/lifecycle-bus.js";
import { createRunnerSettlement } from "../run/runner-settlement.js";
import { createScheduler } from "../run/scheduler.js";
import { createBridgeEvents } from "../bridge/bridge-events.js";
import { createCostLedger } from "../store/cost.js";
import { getMaxParallel, RUNS_DIR } from "../core/config.js";
import { loadAgentsConfig } from "../core/agents-config.js";
import { createSharedLeases, type SharedLeases } from "../run/leases.js";
import { createRunRecovery } from "../store/runs.js";
import { readRepositoryFacts } from "../bridge/git.js";
import { createMemory } from "../store/memory.js";
import { createCostMetrics } from "../store/metrics.js";

/**
 * @param options.runsDir 覆盖 run 产物根目录：测试必须显式传入。
 *   否则 fixture 会被写进真实的 ~/.pi/agent/codex-runs —— 实测堆积了几十个
 *   `Which option?` 假问题，出现在用户的待答列表里，点了还会报 cwd 不存在。
 */
export function createExtensionState(leaseService?: SharedLeases, options: { runsDir?: string; questions?: boolean } = {}): ExtensionState {
	// 跨进程仓库锁默认关：它会让**同仓库的任务串行**，与"会话级并发"的目标直接冲突。
	// 只有 agents.json 里显式 `"sharedLeases": true` 才启用。
	const leases = loadAgentsConfig().sharedLeases === true ? (leaseService ?? createSharedLeases()) : undefined;
	// questions 与 orchestrator 必须用同一个根：分开取会让 finish() 写到不存在的父目录。
	const runsDir = options.runsDir ?? RUNS_DIR;
	// 提问通道默认开：扩展装完就该能用（没有 agent 提问时零成本）。
	// 优先级：构造参数 > 环境变量（显式 0/1）> agents.json > 默认开。
	const envQuestions = process.env.PI_CODEX_QUESTIONS;
	const questionsOn = options.questions ?? (envQuestions === undefined ? (loadAgentsConfig().questions ?? true) : envQuestions === "1");
	// 编排真相层默认关：关掉时不 import port.js（它静态依赖 pi-durable）、不 open、不写文件。
	const orchestrationOn = orchestrationEnabled();
	const state: ExtensionState & { runnerHooks: RunnerHooks } = {
		orchestrationEnabled: orchestrationOn,
		orchestrationPending: new Set(),
		lifecycle: createLifecycleBus(),
		runnerHooks: createRunnerSettlement(),
		runsDir,
		liveSessions: createLiveSessions(),
		appServerPool: createAppServerPool(),
		...(process.env.PI_CODEX_COST === "1" ? { metrics: createCostMetrics() } : {}),
		...(process.env.PI_CODEX_MEMORY_V2 === "1" ? { memory: createMemory(readRepositoryFacts) } : {}),
		...(leases ? { leases, runRecovery: createRunRecovery(undefined, undefined, leases, process.cwd()) } : {}),
		delegations: 0,
		// 日志是提问的唯一真源；端口不可用时写端显式失败，不退回内存或文件。
		questions: questionsOn
			? createQuestions(runsDir, {
					ensure: async () => {
						if (!(await ensureOrchestrationPort(state)) || !state.orchestration)
							throw new Error(state.orchestrationUnavailable ?? "orchestration port unavailable");
					},
					write: async (facts) => {
						if (!state.orchestration) throw new Error("orchestration port unavailable");
						await state.orchestration.recordQuestions(facts);
					},
					claim: async (runId, questionId, answer) => {
						if (!state.orchestration) throw new Error("orchestration port unavailable");
						return state.orchestration.claimQuestionAnswer(runId, questionId, answer);
					},
					hydrate: async () => {
						if (!state.orchestration) throw new Error("orchestration port unavailable");
						const folded = await state.orchestration.journalQuestions();
						if (folded.status !== "ok") throw new Error(`question journal incomplete: ${folded.reason}`);
						return folded.questions;
					},
				})
			: undefined,
		costs: createCostLedger(),
		scheduler:
			process.env.PI_CODEX_SCHEDULER === "1" || leases ? createScheduler({ maxParallel: getMaxParallel(), leases }) : undefined,
		lastCtx: undefined,
		uiCtx: undefined,
		jobs: new Map(),
		boardRows: new Map(),
		boardTimer: undefined,
		board: undefined as unknown as Board,
		reset() {
			state.delegations = 0;
		},
	};
	state.runRecovery?.refresh(state.jobs);
	state.board = createBoard(() => state.uiCtx, state, process.env.PI_CODEX_BRIDGE_EVENTS === "1" || !!state.metrics);
	if (process.env.PI_CODEX_BRIDGE_EVENTS === "1" || state.metrics) {
		state.bridgeEvents = createBridgeEvents(state.costs, () => state.scheduler?.stop());
		subscribeBoard(state.board, state.bridgeEvents);
	}
	return state;
}
