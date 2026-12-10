import assert from "node:assert/strict";
import { test } from "node:test";
import { registerPrompts } from "./prompts.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
/**
 * 注入内容是**行为契约**：模型怎么派、什么时候停、答不上来怎么办，全由这段决定。
 *
 * 之前零测试引用：改了措辞没人拦，而措辞错了不会报错——只会让模型安静地做错事
 * （实测：section 里少写"先自己答"，外部 agent 的提问全被推给用户）。
 */
// node:test 的用例执行顺序不保证，且并发跑：每个用例自己取一次，不共享可变状态。
async function readSection(): Promise<string> {
	const handlers: ((event: unknown) => Promise<void>)[] = [];
	registerPrompts(
		{ on: (_e: string, handler: (event: unknown) => Promise<void>) => handlers.push(handler) } as unknown as ExtensionAPI,
		{} as ExtensionState,
	);
	const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
	await handlers[0](event);
	// section 存的是**已拼好的字符串**（prompts.ts 末尾 .join("\n")），不是数组
	return event.systemPromptOptions.sections["codex-delegation"] ?? "";
}
test("section 覆盖三条主路径：派发判据、反向提问、答不上来的三级策略", async () => {
	const section = await readSection();
	assert.match(section, /## 什么时候派/, "缺派发判据");
	assert.match(section, /## 它会反过来问你/, "缺反向提问");
	assert.match(section, /## 答不上来时（三级策略）/, "缺三级策略");
	// 三级策略必须写全：自己查 → 派侦察兵 → 问用户
	assert.match(section, /自己查/, "缺「自己查」这一级");
	assert.match(section, /侦察兵/, "缺「派侦察兵」这一级");
	assert.match(section, /ask_user/, "缺「问用户」这一级");
});
test("判据只写一次：不在 section 里重复描述", async () => {
	const section = await readSection();
	const hits = section.match(/≥3 个文件/g) ?? [];
	assert.equal(hits.length, 1, "判据在 section 里只该出现一次");
});
test("section 写明提问不阻塞、可搁置", async () => {
	const section = await readSection();
	assert.match(section, /不阻塞|一直搁置|放很久/, "必须告诉模型：等待答复不阻塞它继续干活");
});
/**
 * 选路小节只能列「本机有什么」，不能带任何偏向或机器特定的事实。
 *
 * 反馈收敛过程：
 * ①「一天没派过 qoder」→ 我加了 agent 级判据；
 * ②「三个 qoder 账户只动了一个」→ 我加了"并行批次请分账户"；
 * ③「账户分配让模型自己判断，你别有偏向」→ 去掉指令；
 * ④「你的模型/上下文/重报经验是我个人情况，别人不一样」→ 连"能力面与实测限制"也去掉，
 *    只留：有哪些 agent、什么模型、什么 effort、多大上下文——这些由 schema 清单给出。
 *
 * 所以这里既断言"事实与机制在场"，也断言"倾向与机器特定内容不在场"。
 */
test("只列本机有什么（agent/模型/effort/上下文），不含推荐与机器特定事实", async () => {
	const section = await readSection();
	assert.match(section, /## 用哪个 agent \/ 哪个账户/, "缺选路小节");
	// 事实来源：交给 schema 清单，不在提示词里写死模型名
	assert.match(section, /「本机已注册」/, "必须指到清单");
	assert.match(section, /思考强度（effort）与上下文窗口/, "必须说明清单里有哪些字段");
	assert.match(section, /以那份清单为准/, "必须以清单为准");
	// 机制
	assert.match(section, /不写 `profile` = 该 agent 的默认账户/);
	assert.match(section, /各自独立额度与限流/);
	// 明确不含推荐
	assert.match(section, /这一节不含推荐/);
	assert.match(section, /自己判断/);
	// 反向断言：不许出现机器特定 / 倾向性内容
	assert.doesNotMatch(section, /qoder-fe|qoder-be|DeepSeek|GLM|Qwen/, "不许写具体模型名（各家注册的都不一样）");
	assert.doesNotMatch(section, /1M 上下文|约 40 次|工具调用上限/, "不许写本机实测的限制");
	assert.doesNotMatch(section, /请分账户|不要都堆给默认那个|更适合|别用 .* 干/, "不许写倾向性指令");
	// 仍然保留用户优先与失败即换
	assert.match(section, /用户点名/);
	assert.match(section, /连续失败 2 次/);
});

test("选路判据只写一次（避免与 schema description 打架）", async () => {
	const section = await readSection();
	assert.equal((section.match(/## 用哪个 agent/g) ?? []).length, 1);
});
