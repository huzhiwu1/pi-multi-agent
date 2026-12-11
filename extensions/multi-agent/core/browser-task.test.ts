import assert from "node:assert/strict";
import { test } from "node:test";
import { browserTaskContract, looksLikeBrowserTask } from "./browser-task.js";

/**
 * 判据窄而明确：只认"页面/交互/登录态"这类信号；纯代码任务的 brief 不该被塞浏览器契约（噪音会让人不再读）。
 * 反向断言比正例更重要——误判会让每次派发都多五行无关约束。
 */
test("浏览器/平台验收型任务能被识别", () => {
	for (const task of [
		"到后台页面点开侧栏，确认按钮显示正确",
		"用 chrome-devtools 打开 https://x 看登录态是否过期",
		"跑一遍 E2E：登录 → 点发送 → 看消息列表",
	])
		assert.equal(looksLikeBrowserTask(task, []), true, task);
	assert.equal(looksLikeBrowserTask("修一下侧栏的排序 bug", ["npm test 通过"]), false);
});

test("验收标准里的浏览器信号也算（任务描述没提，验收提了）", () => {
	assert.equal(looksLikeBrowserTask("改动后端接口", ["打开页面确认筛选生效"]), true);
});

test("契约要求：先探登录态、只做可逆操作、证据落盘、不复述指令", () => {
	const text = browserTaskContract().join("\n");
	assert.match(text, /确认\*\*没有跳到登录页\*\*/);
	assert.match(text, /只做\*\*可逆\*\*操作/);
	assert.match(text, /不要提交表单/);
	assert.match(text, /拦截提示原文写进 `blocker`/, "防重拦截要有处置口径");
	assert.match(text, /不要复述 brief 的指令/, "I-049：报告里别把指令当结论");
});
