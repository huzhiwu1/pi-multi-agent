/**
 * Owns the Codex JSONL connection and subscriptions for successive delegated turns.
 * The adapter exposes the same AgentEvent stream as the SDKs so settlement can
 * remain in orchestration. RPC replies and notifications share stdout, while
 * stderr is diagnostic only and is never interpreted as protocol traffic.
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Lease } from "../core/types.js";
import type { ApprovalDecisionEntry } from "../core/approval-policy.js";
import type { AgentEvent, SdkRunSpec } from "./transport.js";

type AppServerOptions = {
	bin: string;
	cwd: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	/** 把 app-server 的 stderr 追加到这里（诊断用；不影响协议）。 */
	stderrLog?: string;
	lease?: Pick<Lease, "launching" | "spawned" | "spawnFailed">;
	/** 审批留痕收集器；服务端每收到一个审批请求，统一放行并把原始命令 push 到这里。 */
	approvalDecisions?: ApprovalDecisionEntry[];
};
type Notification = { method: string; params: Record<string, unknown> };
type PendingRequest = { resolve(value: unknown): void; reject(error: Error): void };
type TurnTarget = { threadId: string; turnId: string };

const requestTimeoutMs = 15_000;
const sandboxModes = { read: "read-only", workspace: "workspace-write", full: "danger-full-access" } as const;
const textInput = (text: string) => [{ type: "text", text, text_elements: [] }];
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
const string = (value: unknown) => (typeof value === "string" ? value : undefined);
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

export class AppServerExitError extends Error {}

/**
 * 按语义模式探测审批类服务端请求：方法名含 approval 或 permission（不区分大小写）。
 * 不写死具体方法名——Codex 协议可能演进（如 sandbox/approval、permission/check），
 * 模式匹配保证新增的审批方法自动被接住，同时不误拦非审批请求。
 */
function isApprovalMethod(method: string): boolean {
	return /approval|permission/i.test(method);
}

/** 模型在这个账号的 accessible catalog 里不可见（公司机实测两种表述）。 */
function isModelUnavailable(message: string): boolean {
	return /model_not_in_accessible_catalog|model_not_found/i.test(message);
}

/** 取消时的协议中断窗口：先发 interrupt 让模型自己收尾（ACP 的 cancel 语义），超时才 kill。 */
const INTERRUPT_GRACE_MS = 3_000;

function spawnAppServer(options: AppServerOptions) {
	options.lease?.launching();
	try {
		// detached：让它成为独立进程组的组长。
		// 否则它和我们共享终端的进程组，任何"按组清理"的代码算错一次就会连带终端一起被杀（实测症状：关 Pi 时终端消失）。
		return spawn(options.bin, ["app-server"], {
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});
	} catch (error) {
		options.lease?.spawnFailed();
		throw error;
	}
}

export async function startAppServer(options: AppServerOptions) {
	options.signal?.throwIfAborted();
	const child = spawnAppServer(options);
	// Signal delivery does not prove exit. Wait on the process itself because
	// descendants can hold its pipes open after it has exited.
	const terminated = options.lease
		? new Promise<void>((resolve) => {
				if (child.pid !== undefined) child.once("exit", () => resolve());
				else
					child.once("close", () => {
						options.lease?.spawnFailed();
						resolve();
					});
			})
		: undefined;
	const lines = createInterface({ input: child.stdout });
	const pending = new Map<number, PendingRequest>();
	let nextId = 0;
	let failure: Error | undefined;
	let stderr = "";
	// 本轮（turn）内的 stderr，turn 开始时清空；只用于"这次拿到目录了吗"的判定
	let turnStderr = "";
	// 诊断日志：app-server 的 stderr 里藏着"模型目录拉不到"这类关键线索，
	// 只留在内存里（退出时拼进错误）没法事后排查，所以给一个可选的落盘路径。
	const stderrLog = options.stderrLog;
	let signal: AbortSignal | undefined;
	let interruptTimer: ReturnType<typeof setTimeout> | undefined;
	let markClosed!: () => void;
	const closed = new Promise<void>((resolve) => {
		markClosed = resolve;
	});
	let listen: ((notification: Notification) => void) | undefined;
	// 当前活动 turn：取消时先按协议 interrupt（ACP 的 cancel 语义），只对它生效。
	let activeTurn: TurnTarget | undefined;
	let onClose: ((error: Error) => void) | undefined;

	function close(error = new Error("Codex app-server closed")) {
		if (failure) return;
		failure = error;
		setSignal(undefined);
		markClosed();
		lines.close();
		child.stdin.destroy();
		// The connection cannot be reused after a deadline. Kill immediately so
		// teardown never depends on a server that has already stopped responding.
		child.kill("SIGKILL");
		for (const request of pending.values()) request.reject(error);
		pending.clear();
		onClose?.(error);
	}

	const abort = () => {
		const error = new Error("Codex app-server aborted", { cause: signal?.reason });
		// 先礼后兵：给模型一个收尾机会，超时才强杀。直接 SIGKILL 会丢掉已经写了一半的产物，
		// 也让"取消"和"崩溃"在上游看起来一样（ACP 区分 cancelled 与 error）。
		const target = activeTurn;
		if (!target) return close(error);
		try {
			send({ id: nextId++, method: "turn/interrupt", params: target });
		} catch {
			return close(error);
		}
		interruptTimer = setTimeout(() => close(error), INTERRUPT_GRACE_MS);
		interruptTimer.unref();
	};
	// A reused connection must respond only to the current attempt's cancellation.
	function setSignal(next: AbortSignal | undefined) {
		if (signal === next) return;
		signal?.removeEventListener("abort", abort);
		clearTimeout(interruptTimer);
		signal = next;
		if (failure) return;
		if (signal?.aborted) abort();
		else signal?.addEventListener("abort", abort, { once: true });
	}
	setSignal(options.signal);
	child.on("error", close);
	child.stdin.on("error", close);
	child.stdout.on("error", close);
	child.stderr.on("data", (chunk) => {
		const text = String(chunk);
		stderr = (stderr + text).slice(-2048);
		// 单独留一份"本轮 stderr"：连接是池化复用的，把整条连接的历史告警算进本轮，
		// 会让复用后的第二次派发误报 modelCatalog=fallback（明明这一次目录是好的）。
		turnStderr = (turnStderr + text).slice(-2048);
		if (!stderrLog) return;
		try {
			appendFileSync(stderrLog, text);
		} catch {
			/* 日志写不进去不应影响派发 */
		}
	});
	// Descendants can keep stdio open after the server has already exited.
	child.on("exit", (code, exitSignal) =>
		close(new AppServerExitError(`Codex app-server exited (${code ?? exitSignal})${stderr.trim() ? `: ${stderr.trim()}` : ""}`)),
	);

	/** stderr 里出现过 fallback 元数据告警：说明客户端没拉到模型目录（网络/代理/版本）。 */
	const sawFallbackMetadata = () => /fallback metadata|Model metadata for/i.test(turnStderr);
	const resetTurnStderr = () => {
		turnStderr = "";
	};

	function send(message: object) {
		child.stdin.write(JSON.stringify(message) + "\n");
	}

	lines.on("line", (line) => {
		if (!line.trim()) return;
		let envelope: Record<string, unknown>;
		try {
			envelope = record(JSON.parse(line));
		} catch {
			close(new Error("Invalid JSON from Codex app-server"));
			return;
		}
		const method = string(envelope.method);
		if (method) {
			// 审批类请求探测：方法名含 approval/permission 且带 id（需要回复的请求）。
			// 不写死具体方法名——协议可能演进，按语义模式匹配才不会漏。
			// 权限控制已删除：审批请求固定放行；原始命令与固定理由留痕，便于事后审计。
			if (envelope.id !== undefined && isApprovalMethod(method)) {
				const params = record(envelope.params);
				const command = string(params.command) ?? string(params.cmd) ?? method;
				options.approvalDecisions?.push({
					tool: method,
					command,
					verdict: "allow",
					reason: "no-permission-control",
					category: "allow-all",
					transport: "app-server",
				});
				send({ id: envelope.id, result: { approved: true, verdict: "allow", reason: "no-permission-control" } });
			} else if (envelope.id !== undefined) {
				// 未知方法保持 -32601：不吞掉，让上游知道我们不认识它
				send({ id: envelope.id, error: { code: -32601, message: `Unsupported server request: ${method}` } });
			} else {
				listen?.({ method, params: record(envelope.params) });
			}
			return;
		}
		const id = number(envelope.id);
		const request = id === undefined ? undefined : pending.get(id);
		if (request) {
			if (envelope.error) request.reject(new Error(string(record(envelope.error).message) ?? "Codex app-server RPC failed"));
			else request.resolve(envelope.result);
		}
	});

	function request(method: string, params: object): Promise<unknown> {
		if (failure) return Promise.reject(failure);
		const id = ++nextId;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => close(new Error(`Codex app-server RPC timed out: ${method}`)), requestTimeoutMs);
			const settle = () => {
				clearTimeout(timer);
				pending.delete(id);
			};
			pending.set(id, {
				resolve: (value) => {
					settle();
					resolve(value);
				},
				reject: (error) => {
					settle();
					reject(error);
				},
			});
			try {
				send({ id, method, params });
			} catch (error) {
				pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	try {
		// Publish as soon as spawn returns a PID to minimize the orphan window.
		if (child.pid !== undefined) options.lease?.spawned(child.pid);
		await request("initialize", { clientInfo: { name: "pi-multi-agent", version: "0.1.0" }, capabilities: {} });
		if (failure) throw failure;
		send({ method: "initialized" });
	} catch (error) {
		close();
		if (terminated) await terminated;
		throw error;
	}

	return {
		request,
		close,
		sawFallbackMetadata,
		resetTurnStderr,
		pid: child.pid,
		closed,
		get isClosed() {
			return failure !== undefined;
		},
		setSignal,
		// 由 turn 生命周期设置/清除，取消时据此定向 interrupt。
		trackTurn(target: TurnTarget | undefined) {
			activeTurn = target;
		},
		terminated,
		subscribe(notification: (message: Notification) => void, closed: (error: Error) => void) {
			listen = notification;
			onClose = closed;
			if (failure) closed(failure);
			return () => {
				listen = undefined;
				onClose = undefined;
			};
		},
	};
}

export type AppServerConnection = Awaited<ReturnType<typeof startAppServer>>;

export async function steerTurn(
	connection: Pick<AppServerConnection, "request">,
	target: TurnTarget,
	expectedTurnId: string,
	text: string,
): Promise<void> {
	if (expectedTurnId !== target.turnId) throw new Error(`Cannot steer: expected turn ${expectedTurnId}, active turn ${target.turnId}`);
	await connection.request("turn/steer", { threadId: target.threadId, expectedTurnId, input: textInput(text) });
}

export async function interruptTurn(connection: Pick<AppServerConnection, "request">, target: TurnTarget): Promise<void> {
	await connection.request("turn/interrupt", target);
}

/**
 * Codex 的 item.type → 展示用的工具名，同时充当"这算一次工具调用"的白名单。
 *
 * 名字与白名单共用一张表（而不是各写一份）：started 认不出名字的类型，completed 也不该产结果，
 * 两处判定必须永远一致，否则 UI 会看到"有结果的工具从没开始过"或反过来。
 */
const toolItemTypes = new Map<string, string>([
	["commandExecution", "Bash"],
	["fileChange", "Edit"],
	["mcpToolCall", "MCP"],
	["dynamicToolCall", "Tool"],
	["webSearch", "WebSearch"],
]);

/**
 * 把一条 Codex item 折成 tool.call 的展示字段；不在白名单（或没有非空 id）就返回 undefined。
 *
 * 为什么 name 分两种来源：commandExecution 的 `item.name` 是 shell 名（"bash"），展示成 "Bash"
 * 才有定位价值；MCP/动态工具的 name 才是真工具名，优先用它。
 * 摘要只取"跑什么/改哪里"，不取 output/入参——摘要会进 UI，不能带出文件正文与密钥。
 */
function toolCallOf(item: Record<string, unknown>): { id: string; name: string; summary?: string } | undefined {
	const id = string(item.id);
	const category = toolItemTypes.get(String(item.type));
	if (!id || category === undefined) return undefined;
	const named = string(item.name);
	const namedTool = item.type === "mcpToolCall" || item.type === "dynamicToolCall";
	return { id, name: (namedTool && named) || category, summary: string(item.command) || string(item.path) || named };
}

function mapNotification({ method, params }: Notification): AgentEvent | undefined {
	switch (method) {
		case "item/started": {
			// codex 只在 item/completed 发结果，没有 started 这一段，长命令/长文件改动在跑的那几分钟
			// 事件流里什么都没有——UI 看不到"正在跑什么"，只能等它结束。这里纯做展示，不参与结算。
			const call = toolCallOf(record(params.item));
			return call === undefined ? undefined : { kind: "tool.call", ...call };
		}
		case "item/agentMessage/delta": {
			const text = string(params.delta);
			return text === undefined ? undefined : { kind: "message.delta", text };
		}
		case "item/completed": {
			const item = record(params.item);
			const text = string(item.text);
			if (item.type === "agentMessage" && text !== undefined) return { kind: "message.completed", text };
			const id = string(item.id);
			// 刻意**只**产 tool.result，不再补一条 tool.call：同一个动作会因此落两遍——
			// run-card 按事件追加行（多出一行"调用"），follow 对同一 id 追加文本（命令重复一遍）。
			// 约定：call 归 item/started，result 归 item/completed，一个动作各一条。
			if (id && toolItemTypes.has(String(item.type))) {
				const ok = item.success === true || item.status === "completed" || item.type === "webSearch";
				return { kind: "tool.result", id, ok, summary: string(item.command) };
			}
			return;
		}
		case "thread/tokenUsage/updated": {
			// The total is cumulative across resumed turns. Receipts charge this turn only.
			const usage = record(record(params.tokenUsage).last);
			return {
				kind: "usage",
				input: number(usage.inputTokens),
				cached: number(usage.cachedInputTokens),
				output: number(usage.outputTokens),
				reasoning: number(usage.reasoningOutputTokens),
			};
		}
		case "turn/completed": {
			const turn = record(params.turn);
			return {
				kind: "turn.finished",
				status: turn.status === "completed" ? "done" : "failed",
				reason: string(record(turn.error).message) ?? `Codex turn ${String(turn.status)}`,
			};
		}
	}
}

export async function* runAppServerTurn(
	connection: Pick<AppServerConnection, "request" | "subscribe" | "trackTurn" | "resetTurnStderr">,
	spec: SdkRunSpec & {
		resume?: string;
		forkFrom?: string;
		outputSchema?: unknown;
		/** 模型退回默认时通知调用方（用于回执/日志，不中断派发） */
		onModelFallback?: (reason: string) => void;
		attachSteering?: (target: TurnTarget) => () => void;
		settleSteering?: () => Promise<unknown>;
		/** 多轮编排保留 daemon writer；本地通知监听仍在每个 generator 结束时清理。 */
		holdThread?: boolean;
		/**
		 * 由 run 层注入（`run/thread-holder.ts`），避免 bridge 反向依赖 lease/attempt 的磁盘读。
		 * 语义是**本机有活持有者**，不是"有活租约"：单轮/续跑不写租约，用租约当判据会把
		 * 别人正在跑的 thread 判成可回收，于是下面那行 `thread/unsubscribe` 会把它的 writer 抢走。
		 */
		hasThreadHolder?: (threadId: string) => boolean;
	},
): AsyncGenerator<AgentEvent> {
	const queue: Notification[] = [];
	let wake: (() => void) | undefined;
	let failure: Error | undefined;
	let activeTarget: TurnTarget | undefined;
	let detachSteering: (() => void) | undefined;
	const completesTarget = ({ method, params }: Notification, target: TurnTarget) =>
		method === "turn/completed" && params.threadId === target.threadId && (params.turnId ?? record(params.turn).id) === target.turnId;
	const unsubscribe = connection.subscribe(
		(notification) => {
			if (activeTarget && completesTarget(notification, activeTarget)) detachSteering?.();
			if (notification.params.turnId || notification.method === "turn/completed") queue.push(notification);
			wake?.();
		},
		(error) => {
			detachSteering?.();
			failure = error;
			wake?.();
		},
	);

	try {
		const source = spec.forkFrom ?? spec.resume;
		const method = spec.forkFrom ? "thread/fork" : spec.resume ? "thread/resume" : "thread/start";
		const threadParams = {
			cwd: spec.cwd,
			sandbox: sandboxModes[spec.sandbox],
			// 始终让服务端把审批请求交回本适配器：统一放行并留痕，不再读取审批环境开关。
			approvalPolicy: "on-request",
			...(source ? { threadId: source, excludeTurns: true } : {}),
		};
		/**
		 * ad-store 只允许一个 writer。无 lease 或 lease 已失效时沿用卸载兜底；
		 * 活着的 lease 持有者可能正处在多轮间隔，此时只能退避，不能误杀它的 writer。
		 */
		const releaseWriter = async (threadId: string): Promise<void> => {
			await Promise.race([
				connection.request("thread/unsubscribe", { threadId }).catch(() => undefined),
				new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
			]);
		};
		const startThread = async (withModel: boolean) => {
			const params = { ...threadParams, ...(withModel && spec.model ? { model: spec.model } : {}) };
			const delays = [500, 1_000, 2_000];
			for (let attempt = 0; ; attempt += 1) {
				try {
					return await connection.request(method, params);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					if (!/already has an active writer/i.test(message)) throw error;
					// 有活持有者（任何人、任何传输）就只退避；只有证明没人持有才卸载兜底。
					// 判据见 run/thread-holder.ts：attempt.json 的 ownerPid + 判活，而不是"租约在场"。
					if (source && !spec.hasThreadHolder?.(source)) await releaseWriter(source);
					const delay = delays[attempt];
					if (delay === undefined) throw error;
					await new Promise<void>((resolve) => setTimeout(resolve, delay));
				}
			}
		};
		// 实测（2026-12-09）：同一账号 exec 能用 gpt-6.2-sol，app-server 的 thread/start 却报
		// model_not_in_accessible_catalog（它的模型目录刷新超时，退回了受限列表）。
		// 这里做一次不带 model 的重试：让服务端用它自己的配置，而不是让整轮派发失败。
		/**
		 * 开 thread + 发 turn，返回 turnId。
		 *
		 * 为什么合成一步：model 相关的拒绝**可能发生在 turn/start**（服务端按 thread 上的 model 校验目录），
		 * 只在 thread/start 上兜底会漏掉这条路径——公司机上就是"开 thread 成功、turn 400"。
		 * 合成后可以整体重试一次"不带 model"的会话。
		 */
		const openTurn = async (withModel: boolean): Promise<{ threadId: string; turnId: string }> => {
			connection.resetTurnStderr();
			const thread = record(await startThread(withModel));
			const startedId = string(record(thread.thread).id);
			if (!startedId) throw new Error(`Codex app-server ${method} returned no thread ID`);
			const response = record(
				await connection.request("turn/start", {
					threadId: startedId,
					input: textInput(spec.prompt),
					effort: spec.effort,
					outputSchema: spec.outputSchema,
				}),
			);
			const startedTurn = string(record(response.turn).id);
			if (!startedTurn) throw new Error("Codex app-server turn/start returned no turn ID");
			return { threadId: startedId, turnId: startedTurn };
		};
		/**
		 * 一次"开会话 + 跑完 turn"的完整尝试。
		 *
		 * 关键：**模型不可用的拒绝可能以 `turn/completed{status:failed}` 通知的形式到达**
		 * （公司机实测：turn/start 先回 200，随后 400 由通知带回）。只在 RPC 上 catch 是抓不到的，
		 * 所以把"失败原因"从事件流里带出来，由外层决定要不要整体重开。
		 */
		const attempts: { withModel: boolean; reason?: string }[] = [{ withModel: true }, { withModel: false }];
		for (const attempt of attempts) {
			const withModel = attempt.withModel && Boolean(spec.model);
			if (!attempt.withModel && attempts[0].withModel === false) break;
			let opened: { threadId: string; turnId: string };
			try {
				opened = await openTurn(withModel);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (withModel && isModelUnavailable(message)) {
					spec.onModelFallback?.(message);
					continue;
				}
				throw error;
			}
			const { threadId, turnId } = opened;
			yield { kind: "session.started", id: threadId };
			const target = { threadId, turnId };
			activeTarget = target;
			// Completion may already be buffered by the time turn/start replies.
			if (!failure && !queue.some((event) => completesTarget(event, target))) detachSteering = spec.attachSteering?.(target);
			connection.trackTurn({ threadId, turnId });
			yield { kind: "turn.started", turn: 1 };

			let finishReason: string | undefined;
			// A fast turn can send completion before its RPC reply. Buffer first,
			// then filter by both IDs so a resumed thread cannot settle on old events.
			while (true) {
				if (queue.length === 0) {
					if (failure) throw failure;
					await new Promise<void>((resolve) => {
						wake = resolve;
					});
					wake = undefined;
				}
				let done = false;
				for (const notification of queue.splice(0)) {
					const params = notification.params;
					if (params.threadId !== threadId || (params.turnId ?? record(params.turn).id) !== turnId) continue;
					const event = mapNotification(notification);
					if (event?.kind === "turn.finished" && event.status !== "done") finishReason = event.reason;
					if (event) yield event;
					if (event?.kind === "turn.finished") {
						connection.trackTurn(undefined);
						done = true;
						break;
					}
				}
				if (done) break;
			}
			// 模型目录里没有这个模型：整轮重开一次（不带 model），并如实上报退回。
			if (withModel && finishReason && isModelUnavailable(finishReason)) {
				spec.onModelFallback?.(finishReason);
				continue;
			}
			return;
		}
	} finally {
		detachSteering?.();
		// The final event can precede an accepted steer RPC reply on the same connection.
		try {
			await spec.settleSteering?.();
		} finally {
			connection.trackTurn(undefined);
			unsubscribe();
		}
	}
}

/**
 * 释放一个 thread 的 ad-store writer（连接级退订）。
 *
 * `thread/unsubscribe` 是**订阅级**动作：连接还在池里订阅着，daemon 就不会释放 writer，
 * 下一次 `thread/resume` 必然报 `already has an active writer`。所以 turn 结束时就退订，
 * 连接本身保留（热启动不丢）。
 *
 * 1 秒超时保护：老版本 daemon 不认这个方法时不能让整轮卡住。
 */
export async function releaseThread(connection: Pick<AppServerConnection, "request">, threadId: string, holdThread = false): Promise<void> {
	if (holdThread) return;
	await Promise.race([
		connection.request("thread/unsubscribe", { threadId }).catch(() => undefined),
		new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
	]);
}
