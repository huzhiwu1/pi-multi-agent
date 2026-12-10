import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	availableProfiles,
	coolingUntil,
	describeCooldown,
	markQuotaExhausted,
	parseResetAt,
	renderQuotaReport,
} from "./quota-cooldown.js";

/**
 * 额度冷却的三个性质：只延长不缩短、过期自动恢复、全冷却时不要把人卡死。
 * 第三条最容易写错——如果"全在冷却"就抛错，用户会以为工具坏了（调度器那边踩过一模一样的坑）。
 */
test("标记后进入冷却，过期自动失效；只延长不缩短", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "quota-"));
	const original = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = dir;
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
		if (original === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = original;
	});
	const now = Date.now();
	const later = markQuotaExhausted("codex", { now, retryAfterMs: 60_000 });
	assert.equal(coolingUntil("codex", now + 1000), later);
	assert.equal(coolingUntil("codex", now + 61_000), undefined, "到点自动恢复");
	const shorter = markQuotaExhausted("codex", { now, retryAfterMs: 1000 });
	assert.equal(shorter, later, "已有一个更远的冷却时不能被缩短");
});

test("选择时跳过冷却账户；全在冷却时返回空（由调用方保留原选择，不报错）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "quota-2-"));
	const original = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = dir;
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
		if (original === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = original;
	});
	assert.deepEqual(availableProfiles(["a", "b"]), ["a", "b"]);
	markQuotaExhausted("a");
	assert.deepEqual(availableProfiles(["a", "b"]), ["b"]);
	markQuotaExhausted("b");
	assert.deepEqual(availableProfiles(["a", "b"]), [], "全冷却时返回空，让调用方自己决定");
	assert.match(String(describeCooldown("a")), /额度冷却至 \d{2}:\d{2}/);
});

/**
 * provider 会直接给恢复时间（实测：`try again at Dec 14th, 2026 12:06 AM`）。
 * 读到它就不用默认 30 分钟——否则冷却会提前几小时结束，然后继续撞墙。
 * 解析不出来时绝不猜（返回 undefined，由调用方退回默认值）。
 */
test("从 provider 原文解析恢复时间；解析不出来就不猜", () => {
	const now = Date.parse("2026-12-10T08:00:00Z");
	const at = parseResetAt("You've hit your usage limit. ... or try again at Dec 14th, 2026 12:06 AM.", now);
	assert.ok(at && at > now, `应解析出恢复时间，实际 ${at}`);
	assert.equal(new Date(at!).getUTCMonth(), 11, "解析出来应该是 12 月");
	assert.equal(parseResetAt("quota exceeded", now), undefined, "没有时间就不猜");
	assert.equal(parseResetAt("try again at sometime soon", now), undefined, "不可解析的写法也退回默认");
});

/**
 * `/agent quota` 的价值在于**不假装能查到额度**：codex 没有 usage 子命令（`doctor` 只看环境、
 * `login status` 只看登录），qoder 的 `status` 只给账号类型。能给的是"本地记录 + 手动入口"。
 */
test("额度报告：区分可用/冷却，并给出两家各自的手动查询入口", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "quota-3-"));
	const original = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = dir;
	t.after(() => {
		rmSync(dir, { recursive: true, force: true });
		if (original === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = original;
	});
	markQuotaExhausted("codex", { retryAfterMs: 3600_000, reason: "You've hit your usage limit" });
	const lines = renderQuotaReport({ codex: { agent: "codex" }, "qoder-be": { agent: "qoder" } });
	const text = lines.join("\n");
	assert.match(text, /codex（codex）：⏳ 冷却至/);
	assert.match(text, /原因：You've hit your usage limit/);
	assert.match(text, /qoder-be（qoder）：可用/);
	assert.match(text, /chatgpt\.com\/settings\/usage/, "要给出 codex 的手动入口");
	assert.match(text, /\/usage/, "qoder 只能交互式看（这是实测结论，不是猜）");
	assert.match(text, /Org Resource Package/, "要指出看哪个数字");
});
