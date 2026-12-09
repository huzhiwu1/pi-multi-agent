import { importSdk } from "../core/sdk-install.js";
/**
 * Adapts SDK thread events to the bridge event contract so callers can share settlement logic.
 * Each streamed invocation has its own CLI process lifetime and receives that run’s abort signal.
 * A resumed thread supplies a conversation ID, so resuming does not require keeping the CLI alive.
 */
import type { AgentEvent, SdkRunSpec } from "./transport.js";

const sandboxModes = {
	read: "read-only",
	workspace: "workspace-write",
	full: "danger-full-access",
} as const;

interface ThreadOptions {
	model?: string;
	sandboxMode: (typeof sandboxModes)[keyof typeof sandboxModes];
	workingDirectory: string;
	/** 允许的取值来自上游 ModelReasoningEffort；这里不校验，交由 SDK 报错 */
	modelReasoningEffort?: string;
}

export interface CodexOptions {
	/** 透传给 CLI 的 --config 覆盖（JSON 对象，SDK 负责展平） */
	config?: Record<string, unknown>;
	/** 传给 CLI 的环境变量；不传则继承 */
	env?: Record<string, string>;
}

interface ThreadEvent {
	type: string;
	thread_id?: string;
	message?: string;
	error?: { message: string };
	item?: { id: string; type: string; text?: string; status?: string; exit_code?: number };
	usage?: { input_tokens: number; cached_input_tokens: number; output_tokens: number; reasoning_output_tokens?: number };
}

export interface ThreadLike {
	runStreamed(prompt: string, options?: { signal?: AbortSignal }): Promise<{ events: AsyncIterable<ThreadEvent> }>;
}

export interface CodexLike {
	startThread(options: ThreadOptions): ThreadLike;
	resumeThread(id: string, options: ThreadOptions): ThreadLike;
}

export async function loadCodexSdk(options: CodexOptions = {}): Promise<CodexLike> {
	// Keep the SDK optional so installations using other transports can still load the bridge.
	const sdk = (await importSdk("codex")) as { Codex?: new () => CodexLike };
	if (typeof sdk.Codex !== "function") throw new Error("incompatible SDK: missing Codex");
	const codex = new (sdk.Codex as new (o?: CodexOptions) => CodexLike)(options);
	if (typeof codex.startThread !== "function" || typeof codex.resumeThread !== "function") {
		throw new Error("incompatible SDK: missing thread methods");
	}
	return codex;
}

export async function* runCodexSdk(codex: CodexLike, spec: SdkRunSpec & { resume?: string }): AsyncIterable<AgentEvent> {
	const options = {
		model: spec.model,
		sandboxMode: sandboxModes[spec.sandbox],
		workingDirectory: spec.cwd,
		...(spec.effort === undefined ? {} : { modelReasoningEffort: spec.effort }),
	};
	const thread = spec.resume ? codex.resumeThread(spec.resume, options) : codex.startThread(options);
	const { events } = await thread.runStreamed(spec.prompt, { signal: spec.signal });
	let turn = 0;
	for await (const event of events) {
		switch (event.type) {
			case "thread.started":
				if (event.thread_id) yield { kind: "session.started", id: event.thread_id };
				break;
			case "turn.started":
				yield { kind: "turn.started", turn: ++turn };
				break;
			case "item.completed": {
				const item = event.item;
				if (item?.type === "agent_message" && item.text !== undefined) {
					yield { kind: "message.completed", text: item.text };
				} else if (item && ["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(item.type)) {
					yield { kind: "tool.result", id: item.id, ok: item.status !== "failed" && (item.exit_code ?? 0) === 0 };
				} else {
					yield { kind: "unknown", rawType: item?.type ?? event.type, sample: "" };
				}
				break;
			}
			case "turn.completed":
				if (event.usage) {
					yield {
						kind: "usage",
						input: event.usage.input_tokens,
						cached: event.usage.cached_input_tokens,
						output: event.usage.output_tokens,
						reasoning: event.usage.reasoning_output_tokens,
					};
				}
				yield { kind: "turn.finished", status: "done" };
				return;
			case "turn.failed":
			case "thread.error":
			case "error":
				yield { kind: "turn.finished", status: "failed", reason: event.error?.message ?? event.message };
				return;
			default:
				yield { kind: "unknown", rawType: event.type, sample: "" };
		}
	}
}
