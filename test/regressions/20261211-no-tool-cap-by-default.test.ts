/**
 * 回归：工具调用**默认不限**（2026-12-10 用户反馈「导致经常半成品」）。
 *
 * 现场：一次浏览器调试任务在第 41 条命令被判 `capped`，222 秒的工作变成半成品、还得人接手。
 * 原默认是"qoder 40 次、codex 不限"——这个数字与实际任务复杂度毫无关系：有的任务 5 次够，
 * 有的（抓包、多文件重构）50 次才起步。防跑飞该用**墙钟超时**（默认 900s）兜。
 *
 * 契约：① 默认不给上限；② brief 里有上限时才出现"超过 N 次就停"的自限速提示
 * （默认就写这句，模型会提前收工）；③ 显式设了上限仍然要生效。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { QODER_MAX_TOOLS } from "../../extensions/multi-agent/core/config.js";
import { buildBriefing } from "../../extensions/multi-agent/run/brief.js";

test("默认不设工具上限", () => {
	assert.equal(QODER_MAX_TOOLS, 0, "0 = 不限；否则正经的活会被半路掐断");
});

test("brief 默认不出现自限速提示；显式设了上限才出现", () => {
	const open = buildBriefing({ task: "做点需要很多工具调用的事", agent: "qoder" } as never, "/tmp");
	assert.doesNotMatch(open, /工具调用超过 \d+ 次就停下来/, "默认不该让模型自我限速");

	const capped = buildBriefing({ task: "做点需要很多工具调用的事", agent: "qoder", maxTools: 12 } as never, "/tmp");
	assert.match(capped, /工具调用超过 12 次就停下来/);
});
