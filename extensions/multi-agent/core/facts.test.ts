import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectFacts, renderFacts } from "./facts.js";

function fixture(context: { after(fn: () => void): void }) {
	const cwd = mkdtempSync(join(tmpdir(), "pma-facts-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "spec.md"), ["# 定义", "L1 仅注入", "L2 隔离接管", "L3 全接管", ""].join("\n"));
	return cwd;
}

test("facts 按行号取原文并记 sha256（主 agent 无法改写）", (context) => {
	const cwd = fixture(context);
	const { facts, errors } = collectFacts(cwd, [{ path: "spec.md", lines: [2, 3] }]);
	assert.deepEqual(errors, []);
	assert.equal(facts.length, 1);
	assert.equal(facts[0].text, "L1 仅注入\nL2 隔离接管");
	assert.equal(facts[0].sha256.length, 64);
	const brief = renderFacts(facts);
	assert.match(brief, /## 5\.1 事实摘录（原文，勿改写）/);
	assert.match(brief, /spec\.md:2-3/);
});

test("facts 的路径/行区间错误在预检阶段就报错", (context) => {
	const cwd = fixture(context);
	assert.match(collectFacts(cwd, [{ path: "nope.md" }]).errors[0], /不存在或不可读/);
	assert.match(collectFacts(cwd, [{ path: "spec.md", lines: [5, 2] }]).errors[0], /不合法/);
});

test("facts 超过条数上限直接拒绝", (context) => {
	const cwd = fixture(context);
	const many = Array.from({ length: 6 }, () => ({ path: "spec.md", lines: [2, 2] as [number, number] }));
	assert.match(collectFacts(cwd, many).errors[0], /最多 5 条/);
});
