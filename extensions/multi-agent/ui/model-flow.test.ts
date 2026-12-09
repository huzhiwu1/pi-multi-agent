import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "model-flow-"));
test.after(() => rmSync(directory, { recursive: true, force: true }));
process.env.PI_AGENT_DIR = directory;

const { loadAgentsConfig } = await import("../core/agents-config.js");
const { runModelFlow } = await import("./model-flow.js");

const configPath = join(directory, "agents.json");
writeFileSync(
	configPath,
	JSON.stringify({ profiles: { "q-b": { agent: "qoder", configDir: join(directory, "cfg") } }, defaults: { qoder: "q-b" } }),
);

/** 依次喂给 select/input 的答案：模拟用户点选顺序，用来钉住"问几次、问什么" */
function ctxWith(answers: (string | undefined)[]): Parameters<typeof runModelFlow>[0] & { seen: string[] } {
	const queue = [...answers];
	const seen: string[] = [];
	return {
		seen,
		hasUI: true,
		ui: {
			async select(title, options) {
				seen.push(`select:${title.split("：")[0]}(${options.length})`);
				return queue.shift() ?? undefined;
			},
			async input(title) {
				seen.push(`input:${title}`);
				return queue.shift() ?? undefined;
			},
			notify() {},
		},
	};
}

test("只带目标时问两次（模型 + 强度），手动输入的名字会落盘", async () => {
	const ctx = ctxWith(["✎ 手动输入模型名…", "GLM-5.4", "high"]);
	const result = await runModelFlow(ctx, loadAgentsConfig(), "q-b");
	assert.ok(result);
	assert.match(result.message, /q-b 已保存：model=GLM-5\.4 · effort=high/);
	// 选项数含「← 返回上一步」：模型步 不设+0个CLI候选+手动+返回 = 3；强度步 不设+6档(qoder无ultra)+返回 = 8
	assert.deepEqual(ctx.seen, ["select:q-b(3)", "input:输入 q-b 的模型名", "select:q-b(8)"]);
	const saved = JSON.parse(readFileSync(configPath, "utf8"));
	assert.equal(saved.profiles["q-b"].model, "GLM-5.4");
	assert.equal(saved.profiles["q-b"].effort, "high");
});

test("模型步可以退回账户步：选错目标不用整条重来", async () => {
	// 显式传 target 时从模型步开始；在模型步选「← 返回上一步」→ 回到账户选择 → 再走一遍
	// 目标行的文案含当前模型（前面的用例已把它改成 GLM-5.4），所以按配置现算，别写死
	const current = loadAgentsConfig().profiles?.["q-b"];
	const row = `q-b · 当前 ${current?.model}${current?.effort ? `/${current.effort}` : ""}`;
	const ctx = ctxWith(["← 返回上一步", row, "（不设 · 回落下一层）", "high"]);
	const result = await runModelFlow(ctx, loadAgentsConfig(), "q-b");
	assert.ok(result);
	assert.match(result.message, /q-b 已保存：model=未设（回落 agent 级\/环境\/CLI） · effort=high/);
	assert.match(ctx.seen[0], /^select:q-b\(/);
	// 第二步变成"改谁的模型与思考强度"，且候选里多了一个 profile 行
	assert.match(ctx.seen[1], /^select:改谁的模型与思考强度/);
});

test("强度步退回模型步：重选模型后强度选项跟着换", async () => {
	const ctx = ctxWith(["（不设 · 回落下一层）", "← 返回上一步", "✎ 手动输入模型名…", "DeepSeek-V4-Pro", "max"]);
	const result = await runModelFlow(ctx, loadAgentsConfig(), "q-b");
	assert.ok(result);
	assert.match(result.message, /model=DeepSeek-V4-Pro · effort=max/);
});

test("任一步取消都不写盘（半套配置比不改更糟）", async () => {
	const before = readFileSync(configPath, "utf8");
	const result = await runModelFlow(ctxWith([undefined]), loadAgentsConfig(), "q-b");
	assert.equal(result, undefined);
	assert.equal(readFileSync(configPath, "utf8"), before);
});

test("选「不设」会清掉该字段，回落到下一层", async () => {
	const result = await runModelFlow(ctxWith(["（不设 · 回落下一层）", "（不设 · 回落下一层）"]), loadAgentsConfig(), "q-b");
	assert.ok(result);
	assert.match(result.message, /model=未设/);
	const saved = JSON.parse(readFileSync(configPath, "utf8"));
	assert.equal(saved.profiles["q-b"].model, undefined);
	assert.equal(saved.profiles["q-b"].effort, undefined);
});
