/**
 * 运行期开关的用例。两条要求：
 * 1. `enable` 失败必须如实返回原因（依赖没装/存储打不开），且**不能**把 state 变成"开着但没端口"；
 * 2. `disable` 必须真的关闭端口并清空状态——否则再次 enable 会双开同一存储根。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionState } from "../core/types.js";
import { disableOrchestration, enableOrchestration } from "./enable.js";

const state = (): ExtensionState => ({ runsDir: "/tmp/runs", orchestrationPending: new Set() }) as unknown as ExtensionState;

test("enable 成功：置 enabled 并挂上端口", async () => {
	const shelf = state();
	const result = await enableOrchestration(shelf, "/repo", {
		init: async () => ({ port: { async close() {} } as never, recovery: [] }),
	});
	assert.equal(result.ok, true);
	assert.equal(shelf.orchestrationEnabled, true);
	assert.ok(shelf.orchestration, "必须真的挂上端口，否则后续双写无处可写");
});

test("enable 失败：如实报原因，且不假装已启用", async () => {
	const shelf = state();
	const result = await enableOrchestration(shelf, "/repo", {
		init: async () => ({ unavailable: "Cannot find module @earendil-works/pi-durable" }),
	});
	assert.equal(result.ok, false);
	assert.match(result.message, /pi-durable/);
	assert.equal(shelf.orchestration, undefined, "失败时不能留下半开的端口");
	assert.equal(Boolean(shelf.orchestrationEnabled), false, "失败后不能被当成已启用");
});

test("disable：关闭端口并清空状态（否则再次 enable 会双开）", async () => {
	let closed = 0;
	const shelf = state();
	await enableOrchestration(shelf, "/repo", {
		init: async () => ({
			port: {
				async close() {
					closed += 1;
				},
			} as never,
		}),
	});
	const result = await disableOrchestration(shelf);
	assert.equal(result.ok, true);
	assert.equal(closed, 1);
	assert.equal(shelf.orchestration, undefined);
	assert.equal(shelf.orchestrationEnabled, false);
});
