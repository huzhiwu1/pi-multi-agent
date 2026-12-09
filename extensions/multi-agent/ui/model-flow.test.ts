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
	assert.deepEqual(ctx.seen, ["select:q-b(2)", "input:输入 q-b 的模型名", "select:q-b(7)"]);
	const saved = JSON.parse(readFileSync(configPath, "utf8"));
	assert.equal(saved.profiles["q-b"].model, "GLM-5.4");
	assert.equal(saved.profiles["q-b"].effort, "high");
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
