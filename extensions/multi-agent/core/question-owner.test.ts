import assert from "node:assert/strict";
import { test } from "node:test";
import { previewQuestion } from "./question-owner.js";

/**
 * 契约变更（2026-12-13 用户裁决）：**再也没有"外部 agent 的问题归人"这条路**。
 *
 * 现场：一条独立的讨论问题（"编排状态真相层该用哪种"）被推到用户面前，他上下文不足、答不了。
 * 规矩改成：agent 的问题一律 Pi 答；真要人拍板的，由 Pi 用 `ask_user` 带背景重新表述后去问。
 * 所以这个文件只剩预览函数——分类器删掉，用它"证明还能分类"的用例也就不该存在。
 */
test("问题预览压成一行且限长（页脚/列表用）", () => {
	assert.match(previewQuestion("a\n\nb   c"), /^a b c$/);
	assert.ok(previewQuestion("x".repeat(200)).length <= 80);
});
