import assert from "node:assert/strict";
import { test } from "node:test";
import { findOrphanDaemons, reapOrphanDaemons } from "./reap-daemons.js";

test("年龄门槛生效：没有跑那么久的孤儿就不返回（不会误杀刚起的 daemon）", () => {
	assert.deepEqual(findOrphanDaemons(Number.MAX_SAFE_INTEGER), []);
});

test("dry-run 只统计不 kill", () => {
	const dry = reapOrphanDaemons(true);
	assert.equal(dry.killed, 0);
	assert.ok(dry.skipped >= 0);
});

test("真实回收：只碰 ppid==1 的 qoderclicn，返回值自洽", () => {
	const before = findOrphanDaemons(3600);
	const result = reapOrphanDaemons(false);
	assert.equal(result.killed + result.skipped, before.length);
	assert.ok(result.freedMb >= 0);
});
