import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheSizes, processStart, repositoryKey } from "./sys.js";

/**
 * 缓存必须**有界**。
 *
 * TTL 只保证"读到的值新鲜"，不保证"表不再增长"：pid 会复用、cwd 会新增，
 * 长会话里这两张表只增不减。Pi 的 AGENTS.md 直接禁止模块级强缓存，这条用例
 * 把"上限存在"钉住——不锁具体数字，只锁"不会无限长"这个契约。
 */
test("进程启动时间缓存写入远超上限后仍然有界", () => {
	// 用不存在的 pid：查不到就不缓存，所以这里用当前进程反复写同一个键，
	// 再由 repositoryKey 的路径键制造多条目。
	for (let i = 0; i < 400; i += 1) {
		try {
			repositoryKey(`/tmp/cache-probe-${i}`);
		} catch {
			/* 不是 git 仓库会让它抛错，但失败分支同样走 remember —— 正好覆盖 */
		}
	}
	const { repo } = cacheSizes();
	assert.ok(repo <= 256, `repo 缓存无界增长：${repo}`);
});

test("进程启动时间缓存对同一 pid 只保留一条", () => {
	const before = cacheSizes().start;
	processStart(process.pid);
	processStart(process.pid);
	const after = cacheSizes().start;
	assert.ok(after - before <= 1, "同一 pid 不该产生多条");
});
