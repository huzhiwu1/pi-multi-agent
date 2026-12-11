/**
 * 回归：浏览器/页面型任务的契约要真的进 brief，且只读沙箱要提前警告（ISSUES I-047~I-052 同源）。
 *
 * 现场：外派"去页面上验证一下"时反复出现——只读沙箱下不敢点按钮（验收退化成"看渲染"）、
 * 登录态过期无从自救、平台防重拦截后只剩旁白、结论没落盘、工具提示被当正文复述。
 * 根因不是模型能力，是这类任务的契约没写进 brief。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lintDelegationBrief } from "../../extensions/multi-agent/core/brief-lint.js";
import { buildBriefing } from "../../extensions/multi-agent/run/brief.js";

test("浏览器任务进 brief 的契约：先探登录态 / 只做可逆操作 / 证据落盘 / 不复述指令", () => {
	const brief = buildBriefing({ task: "打开后台页面，点开侧栏确认按钮显示正确", acceptance: ["截图 + 元素文本"] } as never, "/tmp");
	for (const marker of ["没有跳到登录页", "可逆", "不要提交表单", "拦截提示原文", "不要复述 brief 的指令"])
		assert.match(brief, new RegExp(marker), `brief 缺少：${marker}`);
});

test("纯代码任务不塞浏览器契约（噪音会让人不再读）", () => {
	const brief = buildBriefing({ task: "修一下侧栏排序 bug", acceptance: ["npm test 通过"] } as never, "/tmp");
	assert.doesNotMatch(brief, /没有跳到登录页/);
});

test("只读沙箱 + 浏览器任务 → 派发前警告（点不了按钮，验收会退化）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "browser-lint-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const result = lintDelegationBrief({ task: "打开页面点击导出按钮确认下载", allowNonGit: true, sandbox: "read" }, dir);
	assert.equal(result.errors.length, 0, "只是警告，不拦派发");
	assert.ok(
		result.warnings.some((w) => /sandbox=read/.test(w.message)),
		`要提示交互受限：${JSON.stringify(result.warnings)}`,
	);
});
