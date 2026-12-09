import assert from "node:assert/strict";
import { checkEffort } from "../core/model-catalog.js";
import * as agentsConfig from "../core/agents-config.js";

const knownExports = () => Object.keys(agentsConfig);
import { test } from "node:test";
import { describeAgentModel, resolveModelSpec, saveAgentModel } from "../core/agents-config.js";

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

test("本项目不维护强度白名单：档位由 CLI 探测结果决定，探测不到就放行", () => {
	// 统一白名单已删除（历史教训：漏了 qoder 的 ultracode/auto/none，又塞给它不认的 minimal/ultra）
	assert.equal(knownExports().includes("EFFORT_LEVELS"), false);
	assert.equal(knownExports().includes("isEffort"), false);
	// 校验语义：探测到集合就按集合判；探测不到（空集合）必须放行，交给 CLI 自己报错
	assert.deepEqual(checkEffort(["auto", "none", "max", "ultracode"], "ultracode"), { ok: true, known: true });
	assert.deepEqual(checkEffort(["auto", "none", "max", "ultracode"], "ultra"), { ok: false, known: true });
	assert.deepEqual(checkEffort([], "厂商专有档位"), { ok: true, known: false });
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
