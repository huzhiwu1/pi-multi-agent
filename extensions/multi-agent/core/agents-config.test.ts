import assert from "node:assert/strict";
import { test } from "node:test";
import { formatProfileHint, type CheckedAgentsConfig } from "./agents-config.js";

/**
 * 账户清单是**模型选路的输入**，不是给人看的装饰。
 *
 * 现场（用户反馈）：本机注册 3 个 qoder 账户，模型只写 `agent:"qoder"`（= 默认账户），
 * 另外两个账户额度一直空转。清单里必须同时给出「每个账户什么模型/多大上下文/最近用了几次」，
 * 并显式提示多账户要分摊——只列名字时模型没有理由离开默认值。
 */
const cfg: CheckedAgentsConfig = {
	profiles: {
		"qoder-fe": { agent: "qoder", model: "DeepSeek-V4-Pro", contextWindow: 1_000_000 },
		"qoder-be": { agent: "qoder", model: "Qwen3.8-Flash", effort: "max", contextWindow: 128_000 },
		codex: { agent: "codex", model: "gpt-6.2-sol", effort: "low" },
	},
	defaults: { qoder: "qoder-fe", codex: "codex" },
};

test("只列事实字段：agent / 模型 / 思考强度 / 上下文窗口", () => {
	const hint = formatProfileHint(cfg);
	assert.match(hint, /qoder-fe（qoder · DeepSeek-V4-Pro · 1M 上下文）/);
	assert.match(hint, /qoder-be（qoder · Qwen3.8-Flash · effort max · 128k 上下文）/);
	assert.match(hint, /默认 qoder→qoder-fe、codex→codex/);
	// 不许出现倾向性引导或使用次数（那是给 /agent profile list 看的，模型侧只看有哪些可选）
	assert.doesNotMatch(hint, /请分账户|不要都堆给默认那个|建议|推荐|近 24h/);
});

test("单账户时不拼接多余内容", () => {
	const hint = formatProfileHint({ profiles: { codex: { agent: "codex", model: "gpt-6.2-luna" } }, defaults: { codex: "codex" } });
	assert.equal(hint, "本机已注册：codex（codex · gpt-6.2-luna）；默认 codex→codex。");
});

test("没有登记的账户时如实写「无」，不编造", () => {
	assert.match(formatProfileHint({}), /本机已注册：无/);
});
