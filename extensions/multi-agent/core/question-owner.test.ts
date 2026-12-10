import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyQuestionOwner, previewQuestion } from "./question-owner.js";

/**
 * 判据要**窄而明确**：默认归 Pi（它能查仓库、跑只读命令），只有真正需要人拍板的才归人。
 * 反例同样重要：把"请 Pi 代为执行 git show"判成"待人工回答"，就是用户抱怨的那次。
 */
test("只读核对类问题归 Pi（不需要人当传话筒）", () => {
	for (const text of [
		"请 Pi 代为执行两项只读核对：git show 7768dc4 --stat 与 git diff；确认该提交是否新增 D.click 调用",
		"无法运行 git diff，请 Pi 帮忙确认提交 7768dc4 改了什么",
		"本会话读不到 .pi-tmp/log-1210.log，需要 Pi 核对里面有没有 send click 行",
	])
		assert.equal(classifyQuestionOwner(text), "pi", `应归 Pi：${text}`);
});

test("需要人拍板的才归人", () => {
	for (const text of [
		"这两个方案要不要合并：A 保留白名单 / B 改成拒绝表？",
		"生产发布窗口选哪个时间？",
		"需要你的飞书 token 才能继续",
		"要不要删除这三个历史 run 目录",
	])
		assert.equal(classifyQuestionOwner(text), "user", `应归人：${text}`);
});

test("空文本与非判定类默认归 Pi；预览压成一行", () => {
	assert.equal(classifyQuestionOwner(""), "pi");
	assert.equal(classifyQuestionOwner("帮我看看这个报错是什么原因"), "pi");
	assert.match(previewQuestion("a\n\nb   c"), /^a b c$/);
	assert.ok(previewQuestion("x".repeat(200)).length <= 80);
});
