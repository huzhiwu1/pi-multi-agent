import type { AgentEvent, SdkRunSpec } from "./transport.js";

const permissionModes = {
	read: "default",
	workspace: "acceptEdits",
	full: "bypassPermissions",
} as const;

interface UserMessage {
	type: "user";
	message: { role: "user"; content: string };
	parent_tool_use_id: null;
}

interface QoderMessage {
	type: string;
	session_id?: string;
	message?: { content?: { type: string; text?: string }[] };
	is_error?: boolean;
	total_credits?: number;
	terminal_reason?: string;
}

interface QoderQuery extends AsyncIterable<QoderMessage> {
	interrupt(): Promise<unknown>;
}

export interface QoderSdkLike {
	accessTokenFromEnv(name: string): unknown;
	startDaemon(options: { auth: unknown; pathToQoderCLIExecutable: string }): Promise<object>;
	shutdownDaemon(): Promise<unknown>;
	query(input: {
		prompt: AsyncIterable<UserMessage>;
		options: {
			daemon: object;
			model?: string;
			cwd: string;
			permissionMode: (typeof permissionModes)[keyof typeof permissionModes];
		};
	}): QoderQuery;
}

export interface QoderRunOptions {
	profile: string;
	pathToQoderCLIExecutable: string;
	auth?: unknown;
}

export async function loadQoderSdk(): Promise<QoderSdkLike> {
	const packageName = "@qoder-ai/qoder-agent-sdk";
	const sdk = await import(packageName) as Partial<QoderSdkLike>;
	for (const method of ["accessTokenFromEnv", "startDaemon", "shutdownDaemon", "query"] as const) {
		if (typeof sdk[method] !== "function") throw new Error(`incompatible SDK: missing ${method}`);
	}
	return sdk as QoderSdkLike;
}

const daemons = new Map<string, { sdk: QoderSdkLike; daemon: Promise<object> }>();
let pendingShutdown: Promise<void> | undefined;

async function getDaemon(sdk: QoderSdkLike, options: QoderRunOptions): Promise<object> {
	if (pendingShutdown) await pendingShutdown;
	const cached = daemons.get(options.profile);
	if (cached) return cached.daemon;
	const daemon = Promise.resolve().then(() => sdk.startDaemon({
		auth: options.auth ?? sdk.accessTokenFromEnv("QODERCN_PERSONAL_ACCESS_TOKEN"),
		pathToQoderCLIExecutable: options.pathToQoderCLIExecutable,
	}));
	const entry = { sdk, daemon };
	daemons.set(options.profile, entry);
	try {
		return await daemon;
	} catch (error) {
		if (daemons.get(options.profile) === entry) daemons.delete(options.profile);
		throw error;
	}
}

export function shutdownAll(): Promise<void> {
	if (pendingShutdown) return pendingShutdown;
	const entries = [...daemons.values()];
	daemons.clear();
	pendingShutdown = (async () => {
		await Promise.allSettled(entries.map(({ daemon }) => daemon));
		const sdks = new Set(entries.map(({ sdk }) => sdk.shutdownDaemon));
		const outcomes = await Promise.allSettled([...sdks].map((shutdown) => Promise.resolve().then(() => shutdown())));
		const errors = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : []);
		if (errors.length) throw new AggregateError(errors, "Qoder daemon shutdown failed");
	})().finally(() => { pendingShutdown = undefined; });
	return pendingShutdown;
}

function createPrompt(initial: string) {
	const queue = [initial];
	let closed = false;
	let wake: (() => void) | undefined;
	return {
		push(text: string) {
			if (closed) throw new Error("Qoder prompt is closed");
			queue.push(text);
			wake?.();
		},
		close() {
			closed = true;
			wake?.();
		},
		async *[Symbol.asyncIterator](): AsyncIterator<UserMessage> {
			while (!closed) {
				const content = queue.shift();
				if (content !== undefined) {
					yield { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
				} else {
					await new Promise<void>((resolve) => { wake = resolve; });
					wake = undefined;
				}
			}
		},
	};
}

export async function runQoderSdk(sdk: QoderSdkLike, spec: SdkRunSpec, options: QoderRunOptions) {
	const daemon = await getDaemon(sdk, options);
	const prompt = createPrompt(spec.prompt);
	const query = sdk.query({
		prompt,
		options: { daemon, model: spec.model, cwd: spec.cwd, permissionMode: permissionModes[spec.sandbox] },
	});
	const cancel = async () => {
		try {
			await query.interrupt();
		} finally {
			prompt.close();
		}
	};
	return { events: mapMessages(query, prompt.close), steer: prompt.push, cancel, close: prompt.close };
}

async function* mapMessages(query: QoderQuery, close: () => void): AsyncIterable<AgentEvent> {
	try {
		for await (const message of query) {
			switch (message.type) {
				case "system":
					if (message.session_id) yield { kind: "session.started", id: message.session_id };
					break;
				case "assistant":
					for (const block of message.message?.content ?? []) {
						if (block.type === "text" && block.text !== undefined) yield { kind: "message.delta", text: block.text };
					}
					break;
				case "result":
					if (message.total_credits !== undefined) yield { kind: "usage", costCredits: message.total_credits };
					yield {
						kind: "turn.finished",
						status: message.is_error ? (message.terminal_reason === "blocked" ? "blocked" : "failed") : "done",
						reason: message.terminal_reason,
					};
					break;
				default:
					yield { kind: "unknown", rawType: message.type, sample: "" };
			}
		}
	} finally {
		close();
	}
}
