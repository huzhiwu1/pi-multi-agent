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
 * 选路规则必须写进注入文案。
 *
 * 现场（用户反馈）：本机 multi-agent「一天都没派过 qoder」。原因是 section 里只提了一句
 * `agent:"codex" 或 agent:"qoder"`，没有任何"什么时候用哪个"的判据，而 schema 写的是
 * `codex (default)`——模型自然永远选 codex，三个 qoder 账户的订阅额度一直空转。
 */
test("写明 codex / qoder 的选路判据，而不是只列两个名字", async () => {
	const section = await readSection();
	assert.match(section, /## 用哪个 agent/, "缺选路小节");
	// 两个方向都要有，否则等于没判据
	assert.match(section, /qoder 更适合/, "缺「qoder 什么时候用」");
	assert.match(section, /别用 qoder 干/, "缺「qoder 不适合什么」（它的失败模式是格式不守规矩）");
	assert.match(section, /codex（默认）/, "要害任务仍应默认 codex");
	// 失败即换：不允许在同一个 qoder profile 上反复重试
	assert.match(section, /失败即换|不要在同一 profile 上连试/, "缺失败即换规则");
	// 用户点名优先
	assert.match(section, /用户点名/, "缺「用户指定以用户为准」");
});
test("选路判据只写一次（避免与 schema description 打架）", async () => {
	const section = await readSection();
	assert.equal((section.match(/## 用哪个 agent/g) ?? []).length, 1);
});

/**
 * 多账户必须分账户，不是只写 `agent:"qoder"`。
 *
 * 现场（用户反馈）：本机注册了 3 个 qoder 账户，但模型只写 `agent:"qoder"`（= 默认账户），
 * 另外两个账户的订阅额度从来没动过。只加"什么时候用 codex / qoder"还不够——
 * 同一 agent 内部也得说清「用 profile 摊开」。
 */
test("写明同 agent 多账户要分账户，而不是只写 agent 名", async () => {
	const section = await readSection();
	assert.match(section, /用 `profile` 选，且要分账户|分账户/, "缺「分账户」这条");
	assert.match(section, /并行批次：不同 task 显式给不同/, "缺并行时按 task 分配账户");
	assert.match(section, /上下文窗口最大/, "缺「大仓库按上下文窗口选」");
	assert.match(section, /不写 `profile`/.source ? /不写 `profile`/ : /不写 `profile`/, "缺「只写 agent 等于永远用默认账户」的解释");
});
