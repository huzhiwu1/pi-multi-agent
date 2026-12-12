/**
 * 运行期开关的用例。两条要求：
 * 1. `enable` 失败必须如实返回原因（依赖没装/存储打不开），且**不能**把 state 变成"开着但没端口"；
 * 2. `disable` 必须真的关闭端口并清空状态——否则再次 enable 会双开同一存储根。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionState } from "../core/types.js";
import { disableOrchestration, enableOrchestration } from "./enable.js";

/** 开关持久化会写 <PI_AGENT_DIR>/orchestration/enabled：必须指到临时目录，否则污染别的用例。 */
function isolateAgentDir(run: () => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "enable-agent-"));
	const before = process.env.PI_AGENT_DIR;
	process.env.PI_AGENT_DIR = dir;
	return run().finally(() => {
		if (before === undefined) delete process.env.PI_AGENT_DIR;
		else process.env.PI_AGENT_DIR = before;
		rmSync(dir, { recursive: true, force: true });
	});
}

const state = (): ExtensionState => ({ runsDir: "/tmp/runs", orchestrationPending: new Set() }) as unknown as ExtensionState;

test("enable 成功：置 enabled 并挂上端口", () =>
	isolateAgentDir(async () => {
		const shelf = state();
		const result = await enableOrchestration(shelf, "/repo", {
			init: async () => ({ port: { async close() {} } as never, recovery: [] }),
		});
		assert.equal(result.ok, true);
		assert.equal(shelf.orchestrationEnabled, true);
		assert.ok(shelf.orchestration, "必须真的挂上端口，否则后续双写无处可写");
	}));

test("enable 失败：如实报原因，且不假装已启用", () =>
	isolateAgentDir(async () => {
		const shelf = state();
		const result = await enableOrchestration(shelf, "/repo", {
			init: async () => ({ unavailable: "Cannot find module @earendil-works/pi-durable" }),
		});
		assert.equal(result.ok, false);
		assert.match(result.message, /pi-durable/);
		assert.equal(shelf.orchestration, undefined, "失败时不能留下半开的端口");
		assert.equal(Boolean(shelf.orchestrationEnabled), false, "失败后不能被当成已启用");
	}));

test("disable：关闭端口并清空状态（否则再次 enable 会双开）", () =>
	isolateAgentDir(async () => {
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
	}));

test("enable 记下 cwd：自愈必须复用同一个根，不许用 process.cwd() 另算一套", () =>
	isolateAgentDir(async () => {
		const shelf = state();
		await enableOrchestration(shelf, "/repo/one", { init: async () => ({ port: { async close() {} } as never }) });
		assert.equal(shelf.orchestrationCwd, "/repo/one");
		await disableOrchestration(shelf);
		// 关掉后仍保留最后使用的 cwd：下次自愈不该因为进程 cwd 变化而换根
		assert.equal(shelf.orchestrationCwd, "/repo/one");
	}));

test("并发 enable：只开一个端口（三个入口同时触发时的闸）", () =>
	isolateAgentDir(async () => {
		let ports = 0;
		const shelf = state();
		const deps = {
			init: async () => {
				ports += 1;
				await new Promise((resolve) => setTimeout(resolve, 10));
				return { port: { async close() {} } as never };
			},
		};
		// 模拟 session_start / 命令 / 双写自愈同时进来
		const [a, b, c] = await Promise.all([
			enableOrchestration(shelf, "/repo", deps),
			enableOrchestration(shelf, "/repo", deps),
			enableOrchestration(shelf, "/repo", deps),
		]);
		assert.equal(a.ok && b.ok && c.ok, true);
		assert.equal(ports, 1, "只允许真的打开一次，否则两个 port 会互相接管锁并双写");
	}));
