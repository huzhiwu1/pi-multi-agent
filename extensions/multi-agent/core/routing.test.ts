import assert from "node:assert/strict";
import { test } from "node:test";
import { nextProfile, resolveAgent } from "./routing.js";

/**
 * 选路的用户配置：要确定、可预测，且**不配置时行为不变**。
 *
 * 背景：提示词只能列事实，不能替模型判断；而"三个 qoder 账户想把额度用起来"是用户的
 * 运营目标。把它做成配置项后，代码按配置执行，提示词只负责把配置原文告诉模型。
 */
test("agent：显式请求 > 用户偏好 > codex 默认", () => {
	assert.equal(resolveAgent("codex", { prefer: "qoder" }), "codex", "用户点名 codex 时不能被偏好覆盖");
	assert.equal(resolveAgent(undefined, { prefer: "qoder" }), "qoder");
	assert.equal(resolveAgent(undefined), "codex", "不配置时行为必须与以前一致");
	assert.equal(resolveAgent("nonsense", { prefer: "qoder" }), "qoder", "非法值不当作请求");
	assert.equal(resolveAgent(undefined, { prefer: "nonsense" as never }), "codex", "配置写坏就退回默认，不抛异常");
});

test("profile 轮转：挑用量最少的；并列按配置顺序；不配置返回 undefined", () => {
	const rotate = ["qoder-fe", "qoder-be", "qoder-agent"];
	assert.equal(nextProfile(rotate), "qoder-fe", "无台账时按配置顺序取第一个");
	assert.equal(nextProfile(rotate, { "qoder-fe": 5, "qoder-be": 1, "qoder-agent": 3 }), "qoder-be");
	assert.equal(nextProfile(rotate, { "qoder-fe": 2, "qoder-be": 2 }), "qoder-agent", "台账里没有的账户按 0 次算，优先补它");
	assert.equal(nextProfile(rotate, { "qoder-fe": 2, "qoder-be": 2, "qoder-agent": 2 }), "qoder-fe", "全并列时保持配置顺序");
	assert.equal(nextProfile(undefined, { "qoder-fe": 9 }), undefined, "不配置就不轮转");
	assert.equal(nextProfile([]), undefined);
});
