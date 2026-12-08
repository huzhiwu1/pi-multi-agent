export type SandboxKey = "read" | "workspace" | "full";
export const SANDBOX_KEYS = ["read", "workspace", "full"] as const;

export interface DispatchIntent {
	sandbox: SandboxKey;
	planOnly: boolean;
	note?: string;
}

export function resolveDispatchIntent(
	sandbox: string | undefined,
	plan: boolean,
): { ok: true; intent: DispatchIntent } | { ok: false; error: string } {
	const requested = sandbox ?? "workspace";
	if (!(SANDBOX_KEYS as readonly string[]).includes(requested)) {
		return { ok: false, error: `sandbox 只能是 ${SANDBOX_KEYS.join(" | ")}，收到 ${JSON.stringify(requested)}` };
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
