/**
 * 回归：verify 命令依赖临时目录时必须给出警告（ISSUES 2026-12-10「/tmp 下的 venv 被清理」）。
 *
 * 现场：主 agent 把验收写成 `/tmp/wvenv/bin/python -m unittest`。`/tmp` 在一次会话里被系统清理
 * 3 次，venv 没了 → agent 回落系统 Python → 依赖 numpy/pillow 的测试模块**导入期**就失败，
 * unittest 把 import error 记成 `_FailedTest`，于是用例总数从 549 悄悄掉到 480 而不报错。
 * agent 据此报告"14 failures"，结论方向完全反了。
 *
 * 断言的是契约（"必须提示这层风险、且不许拦派发"），不是某句文案：
 * 这条命令本身能不能跑通与本用例无关，所以用 `bash -c` 包一层，避免依赖某台机器的 /tmp 状态。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lintDelegationBrief } from "../../extensions/multi-agent/core/brief-lint.js";

test("verify 依赖 /tmp 时给出警告，但不拦派发", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pma-verify-tmp-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "a.txt"), "x\n");
	const result = lintDelegationBrief({ task: "跑测试", allowNonGit: true, verify: "bash -c 'echo /tmp/wvenv/bin/python'" }, cwd);
	assert.equal(result.errors.length, 0, "只是警告，不能拦派发");
	assert.ok(
		result.warnings.some((entry) => /临时路径/.test(entry.message)),
		`应提示临时路径风险：${JSON.stringify(result.warnings)}`,
	);
	// 反向断言：持久路径不该被提示（否则警告退化成噪音，真警告就没人看了）
	const clean = lintDelegationBrief({ task: "跑测试", allowNonGit: true, verify: "bash -c 'echo ~/.cache/v/bin/python'" }, cwd);
	assert.ok(!clean.warnings.some((entry) => /临时路径/.test(entry.message)));
});
