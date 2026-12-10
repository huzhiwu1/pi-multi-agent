import assert from "node:assert/strict";
import { test } from "node:test";
import { agentOverride, nextProfile, preferMismatchNote, resolveAgent } from "./routing.js";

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

test("没按用户配置走时给一句可执行的提示（不阻断派发）", () => {
	const note = preferMismatchNote("codex", { prefer: "qoder" });
	assert.match(String(note), /routing\.prefer=qoder/);
	assert.match(String(note), /agent:"qoder"/, "要给出照做的方式");
	assert.equal(preferMismatchNote("qoder", { prefer: "qoder" }), undefined, "符合配置就不啰嗦");
	assert.equal(preferMismatchNote("codex", undefined), undefined, "没配置就别提");
	assert.equal(preferMismatchNote("codex", { prefer: "qoder", enforce: true }), undefined, "enforce 时由改写负责，不需要提示");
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

/**
 * enforce：连显式请求也改。
 *
 * 现场（live-dm-research，跑了约 10 小时）：提示词已经写着「优先用 qoder」，模型仍在
 * 03:56、04:04 连续显式传 `agent:"codex"`——长期会话的惯性改不动。用户为此开了
 * `routing.enforce`，并要有逃生舱（`force:true`）与回执说明。
 */
test("enforce=true 时，显式 codex 会被改成 prefer，并记录改写", () => {
	const routing = { prefer: "qoder" as const, enforce: true };
	assert.equal(resolveAgent("codex", routing), "qoder");
	assert.equal(resolveAgent("qoder", routing), "qoder");
	assert.equal(agentOverride("codex", routing), "qoder", "改写要能被上层如实报告");
	assert.equal(agentOverride("qoder", routing), undefined, "没有改写就不要提示");
});

test("enforce 缺省时尊重显式选择（不配置就没有行为变化）", () => {
	assert.equal(resolveAgent("codex", { prefer: "qoder" }), "codex");
	assert.equal(agentOverride("codex", { prefer: "qoder" }), undefined);
	assert.equal(agentOverride(undefined, { prefer: "qoder", enforce: true }), undefined, "没显式指定就不算改写");
});

/**
 * 额度冷却救援（I-034）——纯函数版，因为走真派发的集成用例在 CI 上不稳定（后台作业时序）。
 * 规则必须窄：三条同时成立才改写，缺一条都不动。
 */
test("preferRescue：三条同时成立才改走 prefer", async () => {
	const { preferRescue } = await import("./routing.js");
	const routing = { prefer: "qoder" as const };
	const until = Date.parse("2026-12-14T00:06:00Z");
	const rescued = preferRescue({ agent: "codex", routing, coolingUntil: until });
	assert.equal(rescued.agent, "qoder");
	assert.match(String(rescued.note), /routing\.prefer 改走 qoder/);
	// 缺一条都不动
	assert.equal(preferRescue({ agent: "codex", routing }).agent, "codex", "没有冷却不改");
	assert.equal(preferRescue({ agent: "codex", routing, force: true, coolingUntil: until }).agent, "codex", "force 是逃生舱");
	assert.equal(preferRescue({ agent: "codex", coolingUntil: until }).agent, "codex", "没配 prefer 不改");
	assert.equal(preferRescue({ agent: "qoder", routing, coolingUntil: until }).agent, "qoder", "已经是 prefer 就不动");
});
