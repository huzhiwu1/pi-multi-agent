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

/**
 * 从 provider 的原文里解析"什么时候恢复"。
 *
 * 实测 ChatGPT 的拒绝长这样：`... try again at Dec 14th, 2026 12:06 AM.`
 * 有这句话就不该用默认 30 分钟——那会让冷却远远提前结束，然后继续撞墙。
 * 只认"能 Date.parse 的写法"，解析不出来就退回默认值（绝不猜）。
 */
export function parseResetAt(text: string | undefined, now = Date.now()): number | undefined {
	if (!text) return undefined;
	const hit = text.match(/(?:try again|resets?|reset at|retry after)\s*(?:at|on|in)?\s*([^.;\n]{4,60})/i);
	if (!hit) return undefined;
	const cleaned = hit[1]
		.replace(/(\d+)(st|nd|rd|th)/gi, "$1") // Dec 14th → Dec 14
		.replace(/\bUTC\b/i, "UTC")
		.trim();
	const at = Date.parse(cleaned);
	return Number.isFinite(at) && at > now ? at : undefined;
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

/** `/agent quota` 的渲染：把"本地冷却表"和"怎么手动查额度"摆在一起。 */
export function renderQuotaReport(profiles: Record<string, { agent?: string }>, now = Date.now()): string[] {
	const store = load();
	const lines = ["额度状态（本地记录：来自 provider 的拒绝 + 它给的恢复时间）"];
	for (const [name, profile] of Object.entries(profiles)) {
		const entry = store[name];
		const cooling = entry && entry.until > now;
		const agents = profile.agent ?? "?";
		if (!cooling) {
			lines.push(`  ${name}（${agents}）：可用（本地没记录到额度拒绝）`);
			continue;
		}
		const at = new Date(entry.until).toLocaleString();
		lines.push(`  ${name}（${agents}）：⏳ 冷却至 ${at}`);
		if (entry.reason) lines.push(`      原因：${entry.reason.replace(/\s+/g, " ").slice(0, 120)}`);
	}
	lines.push(
		"手动查额度的入口（两家都没有可靠的命令，只能看网页/诊断）：",
		"  codex：https://chatgpt.com/settings/usage ；`codex doctor` 只看环境与登录，不看额度",
		"  qoder：交互式输入 /usage（非交互会被拒：'not supported in non-interactive mode'）；看 Org Resource Package 用量",
		"本地记录不可靠时会自动过期（默认 30 分钟；provider 给了恢复时间就按它算）。",
	);
	return lines;
}
