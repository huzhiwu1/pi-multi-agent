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
