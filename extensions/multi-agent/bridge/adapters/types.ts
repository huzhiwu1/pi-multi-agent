/**
 * Transport adapter 接口与 RunHandle 类型。
 *
 * 为什么有这个文件：
 *   当前 sdk-attempt.ts（455 行）用 if/else 区分 exec / app-server / sdk-qoder 三种传输，
 *   差异散在同一个函数里——writer 锁、降级策略、预检规则互相渗透，修一处要确认另外两处不受影响。
 *   实测后果：writer 锁修了 3 轮才稳定，每次都是「修了 app-server 路径、忘了同步改 sdk-attempt
 *   的同款逻辑」。
 *
 * adapter 把「怎么调 CLI」收进各自文件，orchestrator 只消费这个接口——不再知道底层是谁在跑。
 * 每个 adapter 自包含：自己的连接管理、事件解析、资源释放、预检规则。新增一种传输 = 加一个文件、
 *   注册一行，不碰编排层。
 *
 * 与 Pi subagent 的 runSingleAgent() 的关系：
 *   Pi 只有一种传输（spawn pi --mode json），所以它直接写在工具函数里不需要接口。
 *   我们用同一个接口抽象 3 种传输，但语义对齐：execute → AsyncIterable<RunEvent> + close。
 *
 * 边界：这里只管「一次 run 怎么发起、怎么流式拿到结果、怎么关闭」。
 *   编排（重报、恢复、detach、lease）由 orchestrator 负责；反问题（question/answer）由 questions 层负责。
 */
import type { RunResult, TaskSpec } from "../../core/types.js";

/** 一次 run 的实时事件流。 */
export type RunEvent =
	| { kind: "status"; status: "running" | "completed" | "failed" | "blocked" | "partial" | "awaiting" | "stalled" }
	| { kind: "output"; text: string }
	| { kind: "usage"; input: number; output: number; cached: number; reasoning: number }
	| { kind: "tool"; name: string; args: Record<string, unknown> }
	| { kind: "question"; blocker: string; nextStep: string }
	| { kind: "done"; result: RunResult };

/** 发起一次 run 后拿到的句柄：流式事件 + 插话 + 关闭。 */
export interface RunHandle {
	/** run 的初始元数据（runId、threadId、handshakeMs 等，不随事件流变化） */
	readonly meta: { runId: string; threadId?: string; handshakeMs?: number; warm: boolean };
	/** 异步迭代器：每来一条消息 yield 一个 RunEvent，直到 done 或失败 */
	stream: AsyncIterable<RunEvent>;
	/** 插话（如果传输支持）—— 只有流传输（app-server、sdk-qoder）能做，exec 没有 */
	steer?(text: string): Promise<void>;
	/** 关闭传输层资源（kill 子进程 / close 连接 / shutdown daemon） */
	close(): Promise<void>;
}

/** 一次 run 的参数与回调。orchestrator 负责创建，adapter 负责消费。 */
export interface AttemptParams {
	/** orchestrator 拼好的完整 spec（含 profile、model、effort 等） */
	spec: TaskSpec;
	/** 已编译的命令行参数（含 prompt、cwd、argv、label 等运行时字段） */
	spawn: import("../../core/types.js").SpawnArgs;
	/** 派发所选的传输方式（决定了用什么 adapter） */
	transport: string;
	/** 从 agents.json 解析的 CLI 二进制路径 */
	binPath: string;
	/** qoder 专用：本地 SDK 的工作目录（含 .env / PAT） */
	configDir?: string;
	/** orchestrator 推进的时机（每次 yield 后会检查是否还需继续） */
	signal?: AbortSignal;
}

/**
 * 初始化并跑一轮 turn 的入口。
 *
 * 因为三种传输的「开连接 / 发请求」步骤不同：
 *   exec：先 spawn 再写 stdin
 *   app-server：先从池 borrow 连接再 thread/resume
 *   sdk-qoder：先 startDaemon 再 query()
 *
 * 所以 execute 返回之前 adapter 就已经做完「连接/启动/握手」了——
 * 返回的 RunHandle 是「已经开始跑、正在产出事件」的句柄。
 */
export type TransportAdapter = {
	readonly canDetach: boolean;
	readonly canSteer: boolean;
	readonly canResume: boolean;
	execute(params: AttemptParams): Promise<RunHandle>;
};
