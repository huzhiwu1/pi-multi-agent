import assert from "node:assert/strict";
import { test } from "node:test";
import { renderCapabilityFacts } from "./capability-facts.js";

/**
 * 这一节的目的：让主 agent **自己**判断"用哪个 agent / 模型 / 强度"。
 * 所以三条硬要求：① 两个 agent 的模型与强度取值都在；② 本机账户及其档位可见；
 * ③ **不许出现推荐**（"建议/最好/优先用"这类词），否则就是在替模型做决定。
 */
const cfg = {
	profiles: {
		"qoder-be": { agent: "qoder", model: "Qwen3.8-Max", effort: "max" },
		"qoder-fe": { agent: "qoder", model: "Kimi-K3.1-Pro" },
		codex: { agent: "codex", model: "gpt-6.2-sol", effort: "low" },
	},
} as never;

test("列出两个 agent 的模型/强度/账户，以及能否插话", () => {
	const text = renderCapabilityFacts(cfg).join("\n");
	assert.match(text, /## 外部 agent 的能力事实/);
	assert.match(text, /\*\*qoder\*\*：可插话/);
	assert.match(text, /\*\*codex\*\*：可插话/);
	assert.match(text, /可用模型：/);
	assert.match(text, /思考强度：/);
	assert.match(text, /qoder-be（Qwen3\.8-Max, effort=max）/);
	assert.match(text, /codex（gpt-6\.2-sol, effort=low）/);
});

test("只陈述事实，不写推荐", () => {
	const text = renderCapabilityFacts(cfg).join("\n");
	assert.doesNotMatch(text, /建议|最好|优先用|推荐用/, "提示词里出现推荐 = 替模型做决定，违反产品口径");
});

test("没有 profile 时不能编造 agent 事实；缓存为空时说明怎么探测", () => {
	const empty = renderCapabilityFacts({ profiles: {} } as never);
	assert.equal(empty[0], "## 外部 agent 的能力事实（选哪个由你判断；这一节只列事实，不含推荐）");
	assert.ok(!empty.some((line) => /可用模型|本机账户/.test(line)), "没有 profile 时不能编造事实");

	const text = renderCapabilityFacts({ profiles: { codex: { agent: "codex", model: "x" } } } as never).join("\n");
	assert.match(text, /未知（`\/agent model` 打开一次选择框即可探测并缓存）/, "不能编模型名，要说清怎么拿到");
});
