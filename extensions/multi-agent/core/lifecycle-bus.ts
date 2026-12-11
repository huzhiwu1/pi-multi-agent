/**
 * LifecycleEventBus —— Quality / Visibility 通过订阅这个总线协作，而不是被 orchestrator import。
 *
 * 为什么需要（第三轮评审 D 指出）：V4 文档写了 LifecycleEvent 判别联合类型，但**没有 emit/subscribe API**——
 * 没有总线，订阅者只能直接 import 端口模块，耦合原样复现，"质控是横切能力"就成了空话。
 *
 * 三条设计约束：
 * 1. **订阅者异常不影响发布者**——一个挂了的 QualityHook 不能让派发失败（这是质控，不是主路径）。
 * 2. **同步派发**——事件语义是"通知"，异步派发会让测试与排障难以复现顺序。
 * 3. **类型安全**——按 event.type 过滤，handler 拿到收窄后的类型。
 */
export type LifecycleEvent =
	| { type: "TaskStarted"; runId: string; taskId: string }
	| { type: "TaskProgress"; runId: string; phase: string }
	| { type: "TaskCompleted"; runId: string; summary: string; changedFiles: string[]; workspaceRoot?: string }
	| { type: "TaskFailed"; runId: string; code?: string; error: string }
	| { type: "TaskCancelled"; runId: string; reason: string }
	| { type: "MessageSent"; runId: string; msgId: string; msgType: string }
	| { type: "MessageDelivered"; runId: string; msgId: string; method: string }
	| { type: "AgentBlocked"; runId: string; msgId: string }
	| { type: "AgentIdle"; runId: string }
	| { type: "BoundaryAnomaly"; runId: string; code: string; detail: string };

type Handler<T extends LifecycleEvent["type"]> = (event: Extract<LifecycleEvent, { type: T }>) => void;

export interface LifecycleEventBus {
	emit(event: LifecycleEvent): void;
	subscribe<T extends LifecycleEvent["type"]>(types: T[], handler: Handler<T>): () => void;
	/** 已注册的订阅数——排障用（"为什么门禁没跑"第一件事就是看有没有订阅者）。 */
	readonly size: number;
}

export function createLifecycleBus(onError?: (event: LifecycleEvent, error: unknown) => void): LifecycleEventBus {
	const handlers = new Map<LifecycleEvent["type"], Set<(event: never) => void>>();
	// 同一订阅者的同类异常只报一次：避免刷屏，也避免"完全没痕迹"（评审 P2）。
	// 用 WeakSet 按**函数身份**去重——String(handler) 在两个闭包源码相同时会碰撞，
	// 让第二个订阅者的异常被永久静默。
	const reported = new WeakSet<object>();

	return {
		get size() {
			let total = 0;
			for (const set of handlers.values()) total += set.size;
			return total;
		},
		emit(event) {
			for (const handler of handlers.get(event.type) ?? []) {
				try {
					(handler as (e: LifecycleEvent) => void)(event);
				} catch (error) {
					// 订阅者异常不能连带发布者失败（质控坏了，派发仍要继续），
					// 但也不能零痕迹——否则门禁静默失效时无从排查。
					if (!reported.has(handler)) {
						reported.add(handler);
						if (onError) onError(event, error);
						else
							console.warn(
								`[pi-multi-agent] ${event.type} 的订阅者抛错：${error instanceof Error ? error.message : String(error)}`,
							);
					}
				}
			}
		},
		subscribe(types, handler) {
			for (const type of types) {
				if (!handlers.has(type)) handlers.set(type, new Set());
				handlers.get(type)!.add(handler as (event: never) => void);
			}
			// 返回取消订阅：QualityHook 可以按 run 生命周期挂/卸，不泄漏。
			return () => {
				for (const type of types) handlers.get(type)?.delete(handler as (event: never) => void);
			};
		},
	};
}
