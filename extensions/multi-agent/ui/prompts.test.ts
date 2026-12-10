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
 * 选路要**给事实，不给倾向**。
 *
 * 现场（用户反馈两轮）：
 * ①「一天没派过 qoder」——文案只列了两个 agent 名字，schema 又写 codex(default)，模型自然回归默认；
 * ② 我给的第一版修法又写死了「并行批次请分账户」，用户明确否掉：账户怎么分由模型自己按上下文判断，
 *    文档不该替它做决定。
 * 这条用例锁的是：能力差异与已知限制必须在场（否则模型无从判断），倾向性指令必须不在场。
 */
test("写明 agent 能力面与账户机制的事实，但不替模型做决定", async () => {
	const section = await readSection();
	assert.match(section, /## 用哪个 agent \/ 哪个账户/, "缺选路小节");
	// 事实：能力面与已知限制
	assert.match(section, /1M 上下文/, "缺 qoder 的上下文事实");
	assert.match(section, /工具调用上限/, "缺 qoder 的工具上限事实");
	assert.match(section, /重报 3 次/, "缺实测的格式失败事实（这是模型判断的依据）");
	// 机制：不写 profile = 默认账户
	assert.match(section, /不写 `profile` = 用该 agent 的默认账户/, "缺默认账户机制说明");
	// 明确表态：不给倾向，由模型判断
	assert.match(section, /只给事实，不给倾向/, "必须写明这节不替模型做决定");
	assert.match(section, /你自己判断/, "账户怎么分要交给模型");
	// 反向断言：不许出现指令性的分摊要求
	assert.doesNotMatch(section, /请分账户|不要都堆给默认那个/, "不许替模型规定账户分配");
	assert.doesNotMatch(section, /qoder 更适合|别用 qoder 干/, "不许写倾向性措辞");
	// 仍然保留用户优先与失败即换
	assert.match(section, /用户点名/, "缺「用户指定以用户为准」");
	assert.match(section, /不要在同一 profile 上连试三次/, "缺失败即换规则");
});

test("选路判据只写一次（避免与 schema description 打架）", async () => {
	const section = await readSection();
	assert.equal((section.match(/## 用哪个 agent/g) ?? []).length, 1);
});
