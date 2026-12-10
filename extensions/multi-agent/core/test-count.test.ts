import assert from "node:assert/strict";
import { test } from "node:test";
import { describeCountDrop, detectCountDrop, parseTestCount } from "./test-count.js";

/**
 * 只认"确定的数字"，且只有"显著下降"才提示——这套判据的价值全在信噪比上：
 * 误报几次之后，真警告就没人看了（和"假警告"是同一个失败模式）。
 */
test("能解析 unittest / vitest / mocha 三种常见总量写法", () => {
	assert.equal(parseTestCount("Ran 549 tests in 92.4s"), 549);
	assert.equal(parseTestCount("Tests: 12 total"), 12);
	assert.equal(parseTestCount("  87 passing (2s)"), 87);
	assert.equal(parseTestCount("# tests 41"), 41);
	assert.equal(parseTestCount("没有数字"), undefined);
	assert.equal(parseTestCount(undefined), undefined);
});

test("下降判定：≥5% 且 ≥3 条才算塌陷", () => {
	assert.deepEqual(detectCountDrop(549, 480)?.previous, 549);
	assert.equal(detectCountDrop(100, 98), undefined, "只少 2 条不报");
	assert.equal(detectCountDrop(100, 96), undefined, "4% 不报");
	assert.equal(detectCountDrop(100, 94)?.current, 94, "6% 且 6 条 → 报");
	assert.equal(detectCountDrop(undefined, 10), undefined, "没有基线不猜");
	assert.equal(detectCountDrop(10, 20), undefined, "变多不报");
});

test("提示里必须给出最可能的原因，而不只是数字", () => {
	const drop = detectCountDrop(549, 480)!;
	const text = describeCountDrop(drop);
	assert.match(text, /549 → 480/);
	assert.match(text, /导入期/, "要指出 import error 会让总数变少");
});
