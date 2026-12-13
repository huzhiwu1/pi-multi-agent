import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agentDir, RUNS_DIR } from "../core/config.js";
import { writeSettledFact } from "../../../test/helpers/journal-fixture.js";
import { profileUsage } from "./recent-runs.js";

/**
 * 「账户有没有被用起来」必须能从台账读出来。
 *
 * 现场（用户反馈）：注册了 3 个 qoder 账户，实际一直只用默认那个。要让模型自纠，
 * 就得把"近 24h 各账户用了多少次"摆在它面前。
 * 数据源已从 meta.json 换成**编排日志的 settled 事实**（B3 收口），所以这里锁住两件事：
 * 按窗口过滤、按 profile 归并。
 */
function seed(name: string, meta: { startedAt: number; profile?: string }): void {
	// run 目录仍要存在（日志里已剪枝的 run 不该被列出来），但数据来自日志
	mkdirSync(join(RUNS_DIR, name), { recursive: true });
	writeSettledFact(agentDir(), { runId: name, name, startedAt: meta.startedAt, profile: meta.profile });
}

test("按 24h 窗口统计各 profile 的派发次数", (t) => {
	const guard = mkdtempSync(join(tmpdir(), "usage-home-"));
	t.after(() => rmSync(guard, { recursive: true, force: true }));
	const now = Date.now();
	seed(`usage-test-a-${now}`, { startedAt: now - 60_000, profile: "qoder-fe" });
	seed(`usage-test-b-${now}`, { startedAt: now - 120_000, profile: "qoder-fe" });
	seed(`usage-test-c-${now}`, { startedAt: now - 180_000, profile: "qoder-be" });
	// 窗口外：不该计入
	seed(`usage-test-d-${now}`, { startedAt: now - 48 * 60 * 60_000, profile: "qoder-be" });

	const usage = profileUsage(24 * 60 * 60_000);
	assert.equal(usage["qoder-fe"], 2, `qoder-fe 应计 2 次，实际 ${JSON.stringify(usage)}`);
	assert.equal(usage["qoder-be"], 1, "窗口外的那条不该计入");
});
