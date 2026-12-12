/**
 * 一次派发 = 一个最小假任务（B0）。
 *
 * 存在的理由：B0 只验证「任务能落盘、能重开续跑、相位判定正确」，不接真实 spawn。
 * 真实派发（B1）沿用同一相位序列，只把 spawnStub 换成外部 agent 适配器。
 *
 * 边界与契约：
 * - `prepared → launched → settled` 三段；**副作用只允许发生在 launched 之后**
 *   （B1 的 effect sandwich：先 commit intent，再起进程，再 commit outcome）。
 * - `settled` 相位必须提交终态：上游调度器把「相位 handler 没产生任何 durable progress」判 faulted，
 *   空实现会让任务永远停在 running。
 * - spawnStub 可注入：测试用它模拟「起得来」「起不来」「起了一半」。
 */
import { defineTask, type RunningTask, type TaskRuntime } from "@earendil-works/pi-durable";

export interface DispatchInput {
	readonly runId: string;
	readonly briefRef: string;
	readonly agent: string;
}

export interface DispatchResult {
	readonly runId: string;
	readonly attempts: number;
}

export type DispatchPhase = "prepared" | "launched" | "settled";

export interface DispatchState {
	readonly phase: DispatchPhase;
	readonly attemptId: string;
	readonly pid?: number;
}

export type SpawnStub = (input: DispatchInput) => Promise<{ pid: number }>;

/** 默认桩：不真的起进程，只回一个固定 pid，便于用例断言"副作用发生在 launched 之后"。 */
export const defaultSpawnStub: SpawnStub = async () => ({ pid: 4242 });

let spawnStub: SpawnStub = defaultSpawnStub;

/** 测试注入点；返回恢复函数，避免用例之间互相污染。 */
export function setSpawnStub(next: SpawnStub): () => void {
	const previous = spawnStub;
	spawnStub = next;
	return () => {
		spawnStub = previous;
	};
}

// TaskRuntime.commit 的第二个参数是 chord 的 Context（pi-durable 的传递依赖，类型拿不到）。
// 从提交签名推导类型，空对象读作"没有取消信号"；`undefined` 会让上游读 abortSignal 时抛。B1 换成 Pi 的 ctx。
type RuntimeContext = Parameters<TaskRuntime<DispatchInput, DispatchState, DispatchResult, {}>["commit"]>[1];
const taskContext = {} as unknown as RuntimeContext;

// B0 的 attemptId 用进程内计数器；B1 必须由 task 状态（checkpoint.attemptId）推进，
// 否则重开进程会从头计数，幂等键重复。
const attemptCounter = { value: 0 };
export function nextAttemptId(): string {
	attemptCounter.value += 1;
	return `a${attemptCounter.value}`;
}

export const DispatchTask = defineTask<DispatchInput, DispatchState, DispatchResult>({
	name: "dispatch",
	version: 1,
	initial: () => ({ phase: "prepared", attemptId: nextAttemptId() }),

	phases: {
		// 只落"我打算干什么"：这一步之后崩溃，恢复时知道意图已存在（intent 相位）。
		prepared: async (
			task: RunningTask<DispatchInput, DispatchState, DispatchResult>,
			rt: TaskRuntime<DispatchInput, DispatchState, DispatchResult, {}>,
		) => {
			await rt.commit(
				async (_tx, current) => ({
					status: "running",
					checkpoint: { phase: "launched", attemptId: current.state.checkpoint.attemptId },
				}),
				taskContext,
			);
		},

		// 副作用点：真实实现里这里 spawn 外部 agent；B0 用桩。
		launched: async (
			task: RunningTask<DispatchInput, DispatchState, DispatchResult>,
			rt: TaskRuntime<DispatchInput, DispatchState, DispatchResult, {}>,
		) => {
			const handle = await spawnStub(task.input);
			await rt.commit(
				async (_tx, current) => ({
					status: "running",
					checkpoint: { phase: "settled", attemptId: current.state.checkpoint.attemptId, pid: handle.pid },
				}),
				taskContext,
			);
		},

		// 必须提交终态：否则调度器判 "no durable progress" → faulted。
		settled: async (
			task: RunningTask<DispatchInput, DispatchState, DispatchResult>,
			rt: TaskRuntime<DispatchInput, DispatchState, DispatchResult, {}>,
		) => {
			await rt.commit(
				async () => ({
					status: "terminal",
					outcome: { status: "completed", result: { runId: task.input.runId, attempts: 1 } },
				}),
				taskContext,
			);
		},
	},

	abort: async (
		task: RunningTask<DispatchInput, DispatchState, DispatchResult>,
		rt: TaskRuntime<DispatchInput, DispatchState, DispatchResult, {}>,
	) => {
		await rt.commit(async () => ({ status: "terminal", outcome: { status: "aborted", reason: "caller-cancel" } }), taskContext);
	},
});
