/**
 * 查 codex 账户的额度（等价于交互式 CLI 里 `/status` 的那两行进度条）。
 *
 * 为什么能查：codex app-server 有 RPC `account/rateLimits/read`（还有 `account/rateLimits/updated` 通知）。
 * 交互式 `/status` 显示的就是它；我们复用它，就不必靠"撞一次 429 才知道没额度"。
 *
 * 边界：qoder 一侧**没有**对应接口（`qoderclicn status --output json` 只给账号类型/邮箱），
 * 所以那里只能显示"未知"，绝不猜测。查询失败一律返回 undefined，不抛给调用方——
 * 额度查询不该让派发失败。
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface RateLimitWindow {
	/** 已用百分比（0~100），与 `/status` 的"xx% left"互为补数 */
	usedPercent?: number;
	windowMinutes?: number;
	resetsAt?: number;
}
export interface QuotaSnapshot {
	planType?: string;
	primary?: RateLimitWindow;
	secondary?: RateLimitWindow;
	credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string };
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});

function readWindow(raw: unknown): RateLimitWindow | undefined {
	const entry = record(raw);
	if (!Object.keys(entry).length) return undefined;
	const used = num(entry.used_percent) ?? num(entry.usedPercent);
	const minutes = num(entry.window_minutes) ?? num(entry.windowMinutes);
	const resets = num(entry.resets_at) ?? num(entry.resetsAt) ?? num(entry.resets_in_seconds);
	if (used === undefined && minutes === undefined && resets === undefined) return undefined;
	return {
		...(used !== undefined ? { usedPercent: used } : {}),
		...(minutes !== undefined ? { windowMinutes: minutes } : {}),
		...(resets !== undefined ? { resetsAt: resets < 1e12 ? resets * 1000 : resets } : {}),
	};
}

/** 把 RPC 返回体解析成快照；字段名兼容 snake_case / camelCase（协议在不同版本间变过）。 */
export function parseRateLimits(payload: unknown): QuotaSnapshot {
	const root = record(payload);
	const snapshot = record(root.rateLimits ?? root.rate_limits ?? root);
	const credits = record(snapshot.credits);
	const parsed: QuotaSnapshot = {
		...(typeof snapshot.plan_type === "string" ? { planType: snapshot.plan_type } : {}),
		...(typeof snapshot.planType === "string" ? { planType: snapshot.planType } : {}),
	};
	const primary = readWindow(snapshot.primary ?? snapshot.primary_window);
	const secondary = readWindow(snapshot.secondary ?? snapshot.secondary_window);
	if (primary) parsed.primary = primary;
	if (secondary) parsed.secondary = secondary;
	if (Object.keys(credits).length)
		parsed.credits = {
			...(typeof credits.has_credits === "boolean" ? { hasCredits: credits.has_credits } : {}),
			...(typeof credits.unlimited === "boolean" ? { unlimited: credits.unlimited } : {}),
			...(typeof credits.balance === "string" ? { balance: credits.balance } : {}),
		};
	return parsed;
}

/** `/status` 那两行的等价文本：`5h limit 65% left (resets 19:30)`。 */
export function describeWindow(label: string, window: RateLimitWindow | undefined): string | undefined {
	if (!window) return undefined;
	const left = window.usedPercent === undefined ? undefined : Math.max(0, 100 - window.usedPercent);
	const reset = window.resetsAt ? new Date(window.resetsAt).toLocaleString() : undefined;
	const parts = [left !== undefined ? `${Math.round(left)}% left` : "用量未知", reset ? `resets ${reset}` : ""].filter(Boolean);
	return `${label}: ${parts.join(" ")}`;
}

/**
 * 用**结构化快照**判定"该账户是否已无额度"——这是 `/status` 看到的那两行数据的直接判断，
 * 不依赖任何措辞。任一窗口 usedPercent >= 100，或明说没有 credits 且余额为 0，即判定用尽。
 */
export function isExhausted(snapshot: QuotaSnapshot | undefined): { exhausted: boolean; reason: string; resetsAt?: number } | undefined {
	if (!snapshot) return undefined;
	const windows: [string, RateLimitWindow | undefined][] = [
		["5h", snapshot.primary],
		["weekly", snapshot.secondary],
	];
	for (const [label, window] of windows) {
		if (window?.usedPercent !== undefined && window.usedPercent >= 100) {
			const reset = window.resetsAt ? `，${new Date(window.resetsAt).toLocaleString()} 恢复` : "";
			// resetsAt 要带出去：冷却表的到期时间应该用 provider 给的时间，而不是默认 30 分钟
			// （实测踩过：写了 30 分钟，结果 12/14 才恢复，冷却提前结束继续撞墙）。
			return {
				exhausted: true,
				reason: `${label} 额度已用尽（${window.usedPercent}% 已用${reset}）`,
				...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
			};
		}
	}
	if (snapshot.credits?.unlimited === false && snapshot.credits.hasCredits === false)
		return { exhausted: true, reason: "credits 已用尽（rateLimits 报告无可用额度）" };
	return { exhausted: false, reason: "" };
}

export async function probeCodexQuota(options: {
	bin: string;
	cwd?: string;
	configDir?: string;
	timeoutMs?: number;
}): Promise<QuotaSnapshot | undefined> {
	const timeoutMs = options.timeoutMs ?? 5_000;
	const env = { ...process.env } as NodeJS.ProcessEnv;
	if (options.configDir) env.CODEX_HOME = options.configDir;
	const child = spawn(options.bin, ["app-server"], {
		cwd: options.cwd ?? process.cwd(),
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	const lines = createInterface({ input: child.stdout });
	let nextId = 0;
	const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	const request = (method: string, params: unknown) =>
		new Promise<unknown>((resolve, reject) => {
			const id = ++nextId;
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`timeout waiting for ${method}`));
			}, timeoutMs);
			pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					pending.delete(id);
					resolve(value);
				},
				reject: (error) => {
					clearTimeout(timer);
					pending.delete(id);
					reject(error);
				},
			});
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});
	lines.on("line", (line) => {
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		const id = num(parsed.id);
		if (id === undefined) return;
		const waiter = pending.get(id);
		if (!waiter) return;
		const error = record(parsed.error);
		if (Object.keys(error).length) waiter.reject(new Error(String(error.message ?? "rpc error")));
		else waiter.resolve(parsed.result);
	});
	// spawn 失败（bin 不存在）走异步 'error' 事件：不挂监听会变成 unhandled error 把进程带崩。
	let spawnFailed: Error | undefined;
	child.once("error", (error) => {
		spawnFailed = error instanceof Error ? error : new Error(String(error));
		for (const waiter of pending.values()) waiter.reject(spawnFailed);
		pending.clear();
	});
	// 进程提前退出（例如 bin 根本不是 codex）：立刻放掉等待者，
	// 否则每个调用都要白等到超时才返回（实测让一次派发多花 12 秒）。
	child.once("exit", () => {
		for (const waiter of pending.values()) waiter.reject(new Error("app-server exited before replying"));
		pending.clear();
	});
	const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs + 3_000);
	try {
		await request("initialize", { clientInfo: { name: "pi-multi-agent", version: "0.1.0" }, capabilities: {} });
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized" })}\n`);
		const result = await request("account/rateLimits/read", {});
		return parseRateLimits(result);
	} catch {
		// 查额度失败不该让调用方（例如 /agent quota）报错：没有数据就说没有。
		return undefined;
	} finally {
		if (spawnFailed) child.stdin.destroy();
		clearTimeout(timer);
		lines.close();
		child.stdin.end();
		child.kill("SIGTERM");
	}
}

/**
 * 带 TTL 的探测缓存：同一个 bin 在 5 分钟内只起一次 app-server。
 * 上限 8 条（账户数量级就这么大），超了先淘汰最旧的——模块级缓存必须有界。
 */
const cache = new Map<string, { at: number; value: QuotaSnapshot | undefined }>();
const CACHE_TTL_MS = 300_000;

export async function probeCodexQuotaCached(options: {
	bin: string;
	configDir?: string;
	cwd?: string;
}): Promise<QuotaSnapshot | undefined> {
	const key = `${options.bin}|${options.configDir ?? ""}`;
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
	const value = await probeCodexQuota(options);
	cache.set(key, { at: Date.now(), value });
	while (cache.size > 8) cache.delete(cache.keys().next().value as string);
	return value;
}
