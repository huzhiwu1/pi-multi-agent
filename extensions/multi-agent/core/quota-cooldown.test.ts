import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { availableProfiles, coolingUntil, describeCooldown, markQuotaExhausted } from "./quota-cooldown.js";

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
