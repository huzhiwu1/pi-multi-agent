import assert from "node:assert/strict";
import { test } from "node:test";
import { modelCatalogRefusal } from "./model-guard.js";

const catalog = { models: ["GLM-5.4", "DeepSeek-V4-Pro"], efforts: ["low", "high", "max", "ultracode"] };

test("档位/模型都在 CLI 清单里时放行", () => {
	assert.equal(modelCatalogRefusal({ profileName: "qoder-be", effort: "ultracode", catalog }), undefined);
	assert.equal(modelCatalogRefusal({ profileName: "qoder-be", model: "GLM-5.4", catalog }), undefined);
	assert.equal(modelCatalogRefusal({ profileName: "qoder-be", catalog }), undefined);
});

test("不在清单里时给出清单与逃生口（不静默失败）", () => {
	const effort = modelCatalogRefusal({ profileName: "qoder-be", effort: "ultra", catalog });
	assert.match(effort!, /思考强度 ultra 不在 qoder-be/);
	assert.match(effort!, /low \| high \| max \| ultracode/);
	assert.match(effort!, /force:true/);
	const model = modelCatalogRefusal({ profileName: "qoder-be", model: "gpt-6.2-sol", catalog });
	assert.match(model!, /模型 gpt-6\.2-sol 不在 qoder-be/);
	assert.match(model!, /多账户各自可见的模型不同/);
});

test("探测不到（空清单）就不判：缓存过时不该拦住能跑的活", () => {
	assert.equal(modelCatalogRefusal({ profileName: "qoder-be", effort: "ultra", catalog: { models: [], efforts: [] } }), undefined);
	assert.equal(
		modelCatalogRefusal({ profileName: "qoder-be", effort: "ultra", catalog: { models: ["GLM-5.4"], efforts: [] } }),
		undefined,
	);
});

test("force:true 跳过校验", () => {
	assert.equal(modelCatalogRefusal({ profileName: "qoder-be", effort: "ultra", catalog, force: true }), undefined);
});
