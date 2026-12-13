/**
 * 契约：能回答"本会话是不是在跑旧代码"。
 *
 * 为什么值得一条用例：这个判据错了会两头害人——漏报（旧代码没提示）会让一整轮派发白跑；
 * 误报（明明是最新却提示落后）会让人不断 /reload，白白打断工作。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { engineFreshness, engineLoadedAt } from "./engine-version.js";

test("在 git 仓库里能读出加载时的 HEAD 与当前 HEAD", () => {
	const state = engineFreshness();
	assert.match(state.loadedHead ?? "", /^[0-9a-f]{7}$/, "应能读到加载时的短 sha");
	assert.match(state.currentHead ?? "", /^[0-9a-f]{7}$/);
	assert.equal(state.stale, false, "刚加载完不可能落后");
	assert.equal(state.hint, "");
});

test("反向：不在 git 目录时不判新鲜度，也不给假警报", () => {
	const state = engineFreshness("/tmp");
	assert.equal(state.stale, false, "读不到 git 时必须返回不落后");
	assert.equal(state.hint, "");
});

test("加载时刻可用（供上层比较提交时间）", () => {
	assert.ok(engineLoadedAt() > 0);
	assert.ok(engineLoadedAt() <= Date.now());
});
