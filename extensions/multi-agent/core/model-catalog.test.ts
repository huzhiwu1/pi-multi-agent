import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveModelSpec } from "./agents-config.js";
import type { ProfileModel } from "./types.js";

/**
 * 单账户 × 多模型：一个 profile（=一套凭据）可以开多个模型，任务用别名选。
 * 账户决定"用谁的钱/额度/并发"，模型只决定"这一轮用哪个模型"。
 */
const codexCatalog: Record<string, ProfileModel> = {
	luna: { model: "gpt-6-luna", effort: "high" },
	sol: { model: "gpt-6.2-sol", effort: "low" },
};

const qoderCatalog: Record<string, ProfileModel> = {
	deepseek: { model: "dfmodel", effort: "high" },
	"qwen3.8": { model: "qfmodel", effort: "medium", maxParallel: 2 },
};

test("别名解析：task.model 写别名 → 展开成真实模型与默认强度", () => {
	const r = resolveModelSpec("codex", { model: "sol" }, { models: codexCatalog }, {}, {});
	assert.equal(r.model, "gpt-6.2-sol");
	assert.equal(r.effort, "low");
	assert.equal(r.source, "task");
});

test("任务级 effort 覆盖目录里的默认强度", () => {
	const r = resolveModelSpec("codex", { model: "sol", effort: "medium" }, { models: codexCatalog }, {}, {});
	assert.equal(r.model, "gpt-6.2-sol");
	assert.equal(r.effort, "medium");
});

test("目录里没有的名字原样透传（strictModels 默认关，兼容旧用法）", () => {
	const r = resolveModelSpec("codex", { model: "gpt-5-legacy" }, { models: codexCatalog }, {}, {});
	assert.equal(r.model, "gpt-5-legacy");
});

test("同一账户多模型：两个任务各用各的模型，互不影响", () => {
	const a = resolveModelSpec("qoder", { model: "deepseek" }, { models: qoderCatalog }, {}, {});
	const b = resolveModelSpec("qoder", { model: "qwen3.8" }, { models: qoderCatalog }, {}, {});
	assert.equal(a.model, "dfmodel");
	assert.equal(b.model, "qfmodel");
	assert.equal(b.effort, "medium");
});

test("不指定模型时回落到 profile 默认，不回落到目录里的任意一项", () => {
	const r = resolveModelSpec("qoder", {}, { model: "dfmodel", effort: "high", models: qoderCatalog }, {}, {});
	assert.equal(r.model, "dfmodel");
	assert.equal(r.source, "profile");
});

test("多账户：不同 profile 各自一份目录，互不覆盖", () => {
	const fe = resolveModelSpec("qoder", { model: "qwen3.8" }, { models: qoderCatalog }, {}, {});
	const be = resolveModelSpec("qoder", { model: "deepseek" }, { models: { deepseek: { model: "dmodel" } } }, {}, {});
	assert.equal(fe.model, "qfmodel");
	assert.equal(be.model, "dmodel");
});
