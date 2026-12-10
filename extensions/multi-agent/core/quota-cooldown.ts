/**
 * 账户额度冷却：某个 profile 被 provider 拒绝"额度用尽"后，一段时间内不再选它。
 *
 * 现场（2026-12-10）：codex 账户额度打满，回执只有「已自动重试 3 次后放弃」；
 * 修好文案之后还有第二个问题——**下一次派发仍然会选同一个账户**，于是连着几次都是 0 token 失败。
 * 只在开了 scheduler 时才有冷却（`run/scheduler.ts` 的 group.until），默认派发路径没有。
 *
 * 边界：冷却只是"选择时的偏好"，不是封锁——到点自动恢复；全部账户都在冷却时仍然照选（并在回执里说），
 * 否则用户会以为工具坏了。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR } from "./config.js";
import { atomicJson } from "./sys.js";

const FILE = join(AGENT_DIR, "quota-cooldown.json");
const DEFAULT_MINUTES = Number(process.env.PI_QUOTA_COOLDOWN_MIN ?? 30);

type Store = Record<string, { until: number; reason?: string }>;

function load(): Store {
	try {
		return JSON.parse(readFileSync(FILE, "utf8")) as Store;
	} catch {
		return {};
	}
}

function save(store: Store): void {
	try {
		atomicJson(FILE, store);
	} catch {
		/* 冷却表写失败不该拦住派发 */
	}
}

export function markQuotaExhausted(profile: string, options: { retryAfterMs?: number; reason?: string; now?: number } = {}): number {
	const now = options.now ?? Date.now();
	const until = now + (options.retryAfterMs ?? DEFAULT_MINUTES * 60_000);
	const store = load();
	// 只延长不缩短：同一账户被两个并发任务同时报额度时，取更远的那个。
	const previous = store[profile]?.until ?? 0;
	store[profile] = { until: Math.max(previous, until), ...(options.reason ? { reason: options.reason.slice(0, 200) } : {}) };
	save(store);
	return store[profile].until;
}

export function coolingUntil(profile: string, now = Date.now()): number | undefined {
	const entry = load()[profile];
	return entry && entry.until > now ? entry.until : undefined;
}

/** 从候选里挑第一个不在冷却中的；全在冷却就返回空数组（调用方保留原选择并给出说明）。 */
export function availableProfiles(candidates: readonly string[], now = Date.now()): string[] {
	return candidates.filter((name) => coolingUntil(name, now) === undefined);
}

/** 回执/面板用的人话：`qoder-be（冷却至 14:20）`。 */
export function describeCooldown(profile: string, now = Date.now()): string | undefined {
	const until = coolingUntil(profile, now);
	if (!until) return undefined;
	const at = new Date(until).toTimeString().slice(0, 5);
	return `${profile}（额度冷却至 ${at}）`;
}
