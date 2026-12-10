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
	// 措辞变更（2026-12-10）：未知顶层键最常见的成因不是笔误，而是"扩展升级了、会话里的 schema 还是旧的"
	// （`questions`、`reportTool` 都这样吓过人）。所以提示里要给出这个解释与解决办法。
	assert.equal(result.warnings.length, 1);
	assert.match(result.warnings[0]!, /^futureKey: 本会话的配置 schema 不认识这个键/);
	assert.match(result.warnings[0]!, /重启会话即生效/);
	assert.equal(validateConfig({ futureKey: true }).errors.length, 0);
	assert.deepEqual(validateConfig([1, "bad"], { type: "array", items: { type: "integer" } }).errors, ['[1]: 期望 integer，实际 "bad"']);
});

/**
 * 回归：schema 必须是"每次启动读最新文件"，不能被模块缓存钉住。
 *
 * 现场（两次）：新增 `questions` / `reportTool` 后，`/reload` 仍报"本会话的 schema 不认识这个键"——
 * 因为 `import ... with { type: "json" }` 会被 jiti 按路径缓存。用户看到的是"我配错了"，
 * 实际是"扩展升级了、进程里还是旧 schema"。改成 readFileSync + JSON.parse 后不会再出现。
 */
test("schema 直接从磁盘读取（新增键不需要清缓存才生效）", async (t) => {
	const { readFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	const schemaPath = join(process.cwd(), "extensions/multi-agent/core/schema/config.schema.json");
	let onDisk: { properties: Record<string, unknown> };
	try {
		onDisk = JSON.parse(readFileSync(schemaPath, "utf8")) as { properties: Record<string, unknown> };
	} catch {
		// 编译产物目录里没有 .json（只编译 .ts）：这条用例在那种环境跳过，不算失败。
		return t.skip("找不到磁盘上的 schema（编译产物目录）");
	}
	const { validateConfig } = await import("./validate.js");
	// 把磁盘上所有顶层键都试一遍：任何一个被判"未知"都说明进程里的 schema 落后于磁盘。
	const warnings = validateConfig(Object.fromEntries(Object.keys(onDisk.properties).map((key) => [key, true]))).warnings;
	assert.deepEqual(warnings, [], `磁盘上的键必须全部被认可：${JSON.stringify(warnings)}`);
});
