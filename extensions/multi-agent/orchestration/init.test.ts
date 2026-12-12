/**
 * 启动序列的失败语义（评审 F3/F4/F5）。三条都是"必须能证伪"的：
 * 1. 半途失败要 close 掉已打开的端口（否则 fd/watcher 泄漏，reload 后双开同一根）；
 * 2. 只读时要**保留端口**（否则 `/codex orchestration` 只能显示"未打开"，看不见真实原因）；
 * 3. 恢复决策要交回调用方（判定留痕），不能被丢掉。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { initOrchestration } from "./init.js";
import type { OrchestrationPort, RecoveryDecision } from "./port.js";

function fakePort(overrides: Partial<OrchestrationPort> & { readOnlyValue?: string } = {}) {
	const calls: string[] = [];
	let readOnly: string | undefined = overrides.readOnlyValue;
	const port = {
		async open() {
			calls.push("open");
		},
		async inspectLive() {
			calls.push("inspect");
			return { scheduling: "paused" as const, runs: [] };
		},
		async recover(): Promise<readonly RecoveryDecision[]> {
			calls.push("recover");
			return [{ runId: "r1", phase: "launched", action: "settle-interrupted", reason: "owner-exited" }];
		},
		resume() {
			calls.push("resume");
		},
		async close() {
			calls.push("close");
			readOnly = undefined;
		},
		async dispatch() {
			return "x";
		},
		async getRun() {
			return undefined;
		},
		async scanRuns() {
			return { items: [] };
		},
		readOnly() {
			return readOnly;
		},
		...overrides,
	} as unknown as OrchestrationPort;
	return { port, calls };
}

test("正常路径：顺序固定 open → inspect → recover → resume", async () => {
	const { port, calls } = fakePort();
	const result = await initOrchestration({ storageRoot: "/tmp/x", createPort: () => port });
	assert.deepEqual(calls, ["open", "inspect", "recover", "resume"]);
	assert.equal(result.port, port);
	assert.equal(result.recovery?.[0].action, "settle-interrupted", "恢复决策必须交回调用方留痕");
});

test("半途失败：必须 close 已打开的端口，并给出原因（不静默）", async () => {
	const { port, calls } = fakePort({
		async inspectLive() {
			throw new Error("storage poisoned");
		},
	});
	const result = await initOrchestration({ storageRoot: "/tmp/x", createPort: () => port });
	assert.match(String(result.unavailable), /poisoned/);
	assert.ok(calls.includes("close"), "失败后必须 close，不能留孤儿 harness");
	assert.equal(result.port, undefined);
});

test("只读：保留端口并带原因（让命令能显示，而不是显示'未打开'）", async () => {
	const { port } = fakePort({ readOnlyValue: "held by live pid 1234" });
	const result = await initOrchestration({ storageRoot: "/tmp/x", createPort: () => port });
	assert.equal(result.port, port);
	assert.match(String(result.readOnly), /held by live pid 1234/);
});

test("createPort 抛错（依赖没装）：返回 unavailable 而不是崩", async () => {
	const result = await initOrchestration({
		storageRoot: "/tmp/x",
		createPort: () => {
			throw new Error("Cannot find module @earendil-works/pi-durable");
		},
	});
	assert.match(String(result.unavailable), /pi-durable/);
});
