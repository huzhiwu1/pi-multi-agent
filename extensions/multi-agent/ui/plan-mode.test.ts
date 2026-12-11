import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBriefing } from "./brief.js";
import { sandboxFor } from "../core/sandbox.js";

test("计划模式 brief 明确禁止写盘，并要求文件级步骤与风险", () => {
	const brief = buildBriefing({ task: "定位 6-13 秒耗时来源", planOnly: true, agent: "codex" }, "/tmp");
	assert.match(brief, /## 1\.2 本轮只出计划：禁止改文件/); // 1.1 被上下文包占用（编号连续）
	assert.match(brief, /不要修改、新建、删除任何文件/);
	assert.match(brief, /文件:行 — 动作 — 怎么验证/);
	assert.match(brief, /2~3 处风险/);
	// 计划任务的交付物就是计划本身，不该被逼着标 partial
	assert.match(brief, /`status` 用 completed 表示「计划已交付」/);
	// 不能给“允许新建 *.test.ts”的暗示，否则只读阶段会被当成可落盘
	assert.doesNotMatch(brief, /允许新建与上述路径同目录/);
});

test("实现阶段 brief 仍是改动语义（不继承计划规则）", () => {
	const brief = buildBriefing({ task: "按计划实现", files: ["a.ts"] }, "/tmp");
	assert.doesNotMatch(brief, /本轮只出计划/);
	// 新口径：不再逐文件授权，改为"仓库内自由 + 拒绝表"
	assert.match(brief, /仓库内任意文件/);
});

test("plan 自动降为只读沙箱，显式 sandbox 不再生效", () => {
	assert.equal(sandboxFor("workspace", true), "read");
	assert.equal(sandboxFor(undefined, true), "read");
	// 不传 sandbox 时默认给最大权限（PI_AGENT_FORBID_FULL=1 的机器会在 resolveDispatchIntent 里被拒）
	assert.equal(sandboxFor(undefined, false), "full");
	assert.equal(sandboxFor("full", false), "full");
});
