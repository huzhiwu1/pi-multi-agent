import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveBriefLimits } from "../agents-config.js";
import { validateConfig } from "./validate.js";

test("validates agents configuration and preserves omitted limits", () => {
	assert.deepEqual(
		validateConfig({
			profiles: { codex: { agent: "codex", models: { luna: { model: "luna", maxParallel: 2 } } } },
			limits: { contextBytes: 1024 },
		}),
		{ errors: [], warnings: [] },
	);
	assert.deepEqual(resolveBriefLimits({ limits: { contextBytes: 1024 } }), {
		briefBytes: 262144,
		contextBytes: 1024,
		filesBytes: 131072,
		maxFiles: 20,
	});
	assert.deepEqual(validateConfig({ codex: { bin: "/bin/codex" } }), { errors: [], warnings: [] });
});

test("configuration diagnostics name the path, expectation and actual value", () => {
	const result = validateConfig({
		profiles: { codex: { agent: "codex", models: { luna: { model: 42 } } }, incomplete: {} },
		limits: { maxFiles: -1 },
		futureKey: true,
	});
	assert.deepEqual(result.errors, [
		"profiles.codex.models.luna.model: 期望 non-empty string，实际 42",
		"profiles.incomplete.agent: 期望必填字段，实际缺失",
		"limits.maxFiles: 期望 positive integer，实际 -1",
	]);
	assert.deepEqual(result.warnings, ["futureKey: 期望已知配置键，实际 true"]);
	assert.equal(validateConfig({ futureKey: true }).errors.length, 0);
	assert.deepEqual(validateConfig([1, "bad"], { type: "array", items: { type: "integer" } }).errors, ['[1]: 期望 integer，实际 "bad"']);
});
