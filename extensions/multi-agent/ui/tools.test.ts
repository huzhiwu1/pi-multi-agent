import assert from "node:assert/strict";
import { test } from "node:test";
import { createExtensionState } from "../app/state.js";

/**
 * delegate 入口的参数契约。
 *
 * tools.ts 是**所有派发的唯一入口**（18KB，之前零测试引用）：参数互斥、续跑、
 * 边界拒绝都在这里。这些分支错了不会报错，只会安静地派错东西——所以必须有测试。
 */
const importTools = async () => {
	try {
		return await import("./tools.js");
	} catch {
		return undefined;
	}
};

test("delegate 工具已注册且带 prompt 指引（规则只写一次）", async (t) => {
	const mod = await importTools();
	if (!mod) return t.skip("需要 Pi 的 typebox");
	const { delegateDefinition } = await import("./delegate-schema.js");
	const def = delegateDefinition();
	assert.equal(def.name, "delegate");
	// 判据只在 section 里写一次；工具描述不该重复规则（实测重复会导致模型照抄两份）
	assert.doesNotMatch(def.description, /≥3 个文件|3 个以上文件/, "判据不该写在工具描述里");
	assert.ok(Array.isArray(def.promptGuidelines) && def.promptGuidelines.length > 0);
});

test("任务描违参数互斥：task / tasks / chain / resumeRun 只能给一个", async (t) => {
	const mod = await importTools();
	if (!mod) return t.skip("需要 Pi 的 typebox");
	// 直接验证 schema 层：四个入口都是可选，互斥由 execute 里的 lint 判定。
	const params = (await import("./delegate-schema.js")).delegateDefinition().parameters as {
		properties: Record<string, unknown>;
	};
	for (const key of ["task", "tasks", "chain", "resumeRun"]) assert.ok(key in params.properties, `${key} 必须在 schema 里`);
});

test("形态互斥错误要说清冲突并给可执行动作（不列 agent 清单）", async () => {
	const { registerTools } = await import("./tools.js");
	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text?: string }[] }> }>();
	registerTools(
		{ registerTool: (def: never) => tools.set((def as { name: string }).name, def as never) } as never,
		createExtensionState(),
	);
	const tool = tools.get("delegate")!;
	const out = await tool.execute("1", { task: "a", tasks: [{ task: "b" }] } as never, undefined, undefined, {
		cwd: process.cwd(),
	} as never);
	const text = out.content[0]?.text ?? "";
	assert.match(text, /只能给一个/, "第一行说清冲突");
	assert.match(text, /怎么改：/, "第二行必须给可执行动作");
	assert.match(text, /tasks:/, "要指出正确的写法");
	assert.doesNotMatch(text, /可用 profile|可用 agent/, "不要答非所问地列 agent 清单");
});
