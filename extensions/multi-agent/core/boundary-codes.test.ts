import assert from "node:assert/strict";
import { test } from "node:test";
import { BOUNDARY_CODES, formatBoundaryError, formatBoundaryMeta } from "./boundary-codes.js";

test("所有 CODE 都有 detail 词表映射（漏一个等于机器可 grep 但人看不懂）", () => {
	for (const code of Object.values(BOUNDARY_CODES)) {
		const formatted = formatBoundaryError(code, "test context");
		assert.match(formatted, new RegExp(`^${code}:`), `${code} 必须出现在格式化开头`);
		assert.ok(formatted.length > code.length + 10, `${code} 格式化后太短——缺 detail 词`);
	}
});

test("formatBoundaryError 不含 PII/body 原文（cc-fleet atomic.go:44-45 never data 原则）", () => {
	const err = formatBoundaryError(BOUNDARY_CODES.SPAWN_FAILED, "context");
	// 不含常见 PII 模式
	assert.doesNotMatch(err, /token|secret|password|key=/i);
});

test("formatBoundaryMeta 含 agent/profile/sandbox 三元组", () => {
	const meta = formatBoundaryMeta("qoder", "qoder-be", "workspace");
	assert.match(meta, /agent=qoder/);
	assert.match(meta, /profile=qoder-be/);
	assert.match(meta, /sandbox=workspace/);
});
