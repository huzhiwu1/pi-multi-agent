import assert from "node:assert/strict";
import { test } from "node:test";
import { EFFORT_LEVELS, effortsForAgent, describeAgentModel, isEffort, resolveModelSpec, saveAgentModel } from "../core/agents-config.js";

test("优先级：任务 > profile > agents.json > 环境变量 > CLI 配置", () => {
	const cfg = { models: { codex: { model: "saved-luna", effort: "medium" } } };
	const env = { model: "env-model", effort: "low" };
	// 逐字段解析：任务级只给了 model，effort 就继续往下落（profile 空 → agents.json 的 medium）
	assert.deepEqual(resolveModelSpec("codex", { model: "task-model" }, { model: "prof" }, env, cfg), {
		model: "task-model",
		effort: "medium",
		source: "task",
	});
	assert.equal(resolveModelSpec("codex", {}, { model: "prof" }, env, cfg).source, "profile");
	const saved = resolveModelSpec("codex", {}, {}, env, cfg);
	assert.equal(saved.model, "saved-luna");
	assert.equal(saved.effort, "medium");
	assert.equal(saved.source, "agents.json");
	const envOnly = resolveModelSpec("codex", {}, {}, env, {});
	assert.equal(envOnly.model, "env-model");
	assert.equal(envOnly.source, "env");
	// 全空 = 不加 -m / -c，沿用 CLI 自身配置（等价于旧行为）
	assert.deepEqual(resolveModelSpec("codex", {}, {}, {}, {}), {
		model: undefined,
		effort: undefined,
		source: "cli-config",
	});
});

test("强度白名单含 codex 的 ultra，但 qoder 侧收窄；大小写与未知值一律拒绝", () => {
	assert.ok(isEffort("max"));
	assert.ok(isEffort("medium"));
	// ultra 来自 codex 自己的模型表（models_cache.json 的 supported_reasoning_levels）
	assert.ok(isEffort("ultra"));
	assert.equal(isEffort("MAX"), false);
	assert.equal(isEffort("hyper"), false);
	assert.deepEqual([...EFFORT_LEVELS], ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
	// qoder CLI 只认到 max：把 ultra 塞给它不会报错，只会静默降级，所以按 agent 收窄
	assert.deepEqual(effortsForAgent("qoder"), ["minimal", "low", "medium", "high", "xhigh", "max"]);
	assert.ok(effortsForAgent("codex").includes("ultra"));
});

test("describeAgentModel 指出当前来源，缺省时说明回到 CLI 配置", () => {
	const qoder = resolveModelSpec("qoder", {}, {}, { model: "DeepSeek-4.1-flash", effort: "max" }, {});
	assert.equal(qoder.model, "DeepSeek-4.1-flash");
	assert.equal(qoder.effort, "max");
	const lines = describeAgentModel("codex").split("\n");
	assert.equal(lines.length, 3);
	assert.match(lines[0]!, /^codex: /);
	assert.match(lines[0]!, /← (task|profile|agents\.json|env|cli-config)/);
});

test("saveAgentModel 只动 models 字段，清空后整块消失（不留下空对象）", () => {
	const cfg = saveAgentModel("qoder", { model: "DeepSeek-4.1-flash", effort: "max" });
	assert.equal(cfg.models?.qoder?.model, "DeepSeek-4.1-flash");
	assert.equal(cfg.models?.qoder?.effort, "max");
	saveAgentModel("qoder", { model: "", effort: "" });
	const after = saveAgentModel("codex", {});
	assert.equal(after.models?.qoder, undefined);
});
