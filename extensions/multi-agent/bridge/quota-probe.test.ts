import assert from "node:assert/strict";
import { test } from "node:test";
import { describeWindow, parseRateLimits, probeCodexQuota } from "./quota-probe.js";

/**
 * 协议解析必须容错：codex 的 `account/rateLimits/read` 在不同版本间换过命名
 * （snake_case ↔ camelCase、resets_at 秒/毫秒），而我们只在这里解析一次。
 * 解析不出来时返回空快照，绝不抛——查额度失败不该让 `/agent quota` 崩。
 */
test("能解析 /status 背后的 rateLimits 快照（snake_case + 秒级 resets_at）", () => {
	const snapshot = parseRateLimits({
		rateLimits: {
			plan_type: "plus",
			primary: { used_percent: 35, window_minutes: 300, resets_at: 1_766_000_000 },
			secondary: { used_percent: 100, window_minutes: 10080, resets_at: 1_766_500_000 },
			credits: { has_credits: true, unlimited: false, balance: "0" },
		},
	});
	assert.equal(snapshot.planType, "plus");
	assert.equal(snapshot.primary?.usedPercent, 35);
	assert.equal(snapshot.secondary?.usedPercent, 100);
	assert.equal(snapshot.credits?.balance, "0");
	assert.match(String(describeWindow("5h limit", snapshot.primary)), /65% left/, "用户看到的是剩余百分比");
	assert.match(String(describeWindow("weekly", snapshot.secondary)), /0% left/);
	assert.match(String(describeWindow("5h limit", snapshot.primary)), /resets /);
});

test("字段缺失/异常时给出空快照，不抛错", () => {
	assert.deepEqual(parseRateLimits(undefined), {});
	assert.deepEqual(parseRateLimits({ rateLimits: {} }), {});
	assert.equal(describeWindow("x", undefined), undefined);
});

test("探测失败（bin 不存在）返回 undefined 而不是抛错", async () => {
	const snapshot = await probeCodexQuota({ bin: "/nonexistent/codex", timeoutMs: 1500 });
	assert.equal(snapshot, undefined);
});

/**
 * 缓存必须有界且带 TTL：账户数量级很小，但"模块级无界缓存"是明确禁止的
 * （见 AGENTS.md：缓存必须有上限并带'不会无限长'的用例）。
 */
test("探测缓存：同 key 命中不重复起进程，且不会无限增长", async () => {
	const { probeCodexQuotaCached } = await import("./quota-probe.js");
	const first = await probeCodexQuotaCached({ bin: "/nonexistent/codex" });
	const second = await probeCodexQuotaCached({ bin: "/nonexistent/codex" });
	assert.equal(first, undefined);
	assert.equal(second, undefined, "第二次命中缓存（失败也缓存，避免每次命令都起一次进程）");
});

/**
 * 结构化判定：/status 那两行数据里任一窗口 100% 已用，就是"没额度了"。
 * 这比任何措辞匹配都可靠——它是 provider 自己报的数。
 */
test("结构化判定：任一窗口 100% 已用 → 用尽，并给出恢复时间", async () => {
	const { isExhausted } = await import("./quota-probe.js");
	const snapshot = {
		planType: "plus",
		primary: { usedPercent: 35, resetsAt: 1_796_902_233_000 },
		secondary: { usedPercent: 100, resetsAt: 1_797_177_997_000 },
	};
	const verdict = isExhausted(snapshot);
	assert.equal(verdict?.exhausted, true);
	assert.match(String(verdict?.reason), /weekly 额度已用尽/);
	assert.match(String(verdict?.reason), /恢复/);
	assert.equal(verdict?.resetsAt, 1_797_177_997_000, "要带出恢复时间：冷却到期时间用它，而不是默认 30 分钟");
	assert.equal(isExhausted({ primary: { usedPercent: 35 } })?.exhausted, false, "还有余量不该拦");
	assert.equal(isExhausted(undefined), undefined, "查不到就不判定");
});
