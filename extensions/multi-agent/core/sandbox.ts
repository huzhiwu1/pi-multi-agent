export type SandboxKey = "read" | "workspace" | "full";
export const SANDBOX_KEYS = ["read", "workspace", "full"] as const;

export interface DispatchIntent {
	sandbox: SandboxKey;
	planOnly: boolean;
	note?: string;
}

/** 默认档位：写任务直接给最大权限（用户要求"codex/qoder 都开满"），只读任务仍走 read。 */
export const DEFAULT_SANDBOX: SandboxKey = "full";

export function resolveDispatchIntent(
	sandbox: string | undefined,
	plan: boolean,
	env: NodeJS.ProcessEnv = process.env,
): { ok: true; intent: DispatchIntent } | { ok: false; error: string } {
	const requested = sandbox ?? DEFAULT_SANDBOX;
	if (!(SANDBOX_KEYS as readonly string[]).includes(requested)) {
		return { ok: false, error: `sandbox 只能是 ${SANDBOX_KEYS.join(" | ")}，收到 ${JSON.stringify(requested)}` };
	}
	// 受限机器（公司策略）显式禁止 full：这里是唯一入口，绕不过去。
	if (requested === "full" && env.PI_AGENT_FORBID_FULL === "1") {
		return { ok: false, error: '这台机器禁止 sandbox="full"（PI_AGENT_FORBID_FULL=1）；用 workspace 或 read' };
	}
	if (plan) {
		return {
			ok: true,
			intent: {
				sandbox: "read",
				planOnly: true,
				...(requested !== "read" ? { note: `计划模式将 sandbox=${requested} 收紧为 read。` } : {}),
			},
		};
	}
	return { ok: true, intent: { sandbox: requested as SandboxKey, planOnly: false } };
}

export function resolveTaskDispatch<T extends { sandbox?: string; planOnly?: boolean; plan?: boolean }>(
	task: T,
	inheritedSandbox: string | undefined,
	inheritedPlan: boolean,
): { ok: true; spec: T & { sandbox: SandboxKey; planOnly: boolean } } | { ok: false; error: string } {
	const resolved = resolveDispatchIntent(task.sandbox ?? inheritedSandbox, Boolean(task.planOnly ?? task.plan ?? inheritedPlan));
	if (!resolved.ok) return resolved;
	return { ok: true, spec: { ...task, sandbox: resolved.intent.sandbox, planOnly: resolved.intent.planOnly } };
}

/** Compatibility wrapper for call sites that only need the normalized sandbox key. */
export function sandboxFor(sandbox: string | undefined, plan: boolean): string {
	const resolved = resolveDispatchIntent(sandbox, plan);
	if (!resolved.ok) throw new Error(resolved.error);
	return resolved.intent.sandbox;
}
