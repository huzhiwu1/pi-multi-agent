/**
 * 接线级用例：**真的调用 finalizeSpawnPhase**，断言它把回执里的终态抄进了日志。
 *
 * 为什么必须有：mirror.ts 的单测只能证明"函数本身对"，证明不了"finalize 真的调了它、传的是
 * receipt.status"。评审反复指出过"单元绿但没接上"——这条就是把接线钉住。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionState, PrepOk, RunResult } from "../../core/types.js";
import type { OrchestrationPort } from "../../orchestration/port.js";
import { finalizeSpawnPhase } from "./finalize.js";

function fakeResult(): RunResult {
	return {
		id: "run-1",
		name: "demo",
		agent: "codex",
		status: "completed",
		exitCode: 0,
		startedAt: Date.now(),
		durationMs: 5,
		attempts: 1,
		commands: [],
		tools: 1,
	} as unknown as RunResult;
}

function fakePrepared(runDir: string): PrepOk {
	return { runId: "run-1", name: "demo", runDir, cwd: runDir, prompt: "p" } as unknown as PrepOk;
}

test("finalize 会把回执终态抄进编排日志（接线，而不是只测 mirror 函数）", async () => {
	const runDir = mkdtempSync(join(tmpdir(), "finalize-mirror-"));
	const settled: { runId: string; status: string }[] = [];
	const port = {
		async recordSettled(facts: { runId: string; status: string }) {
			settled.push({ runId: facts.runId, status: facts.status });
		},
		async recordIntent() {},
	} as unknown as OrchestrationPort;
	try {
		await finalizeSpawnPhase({ name: "demo", task: "t", acceptance: ["a"] } as never, fakePrepared(runDir), fakeResult(), undefined, {
			orchestration: port,
		} as unknown as Partial<ExtensionState>);
		// mirrorSettled 是 fire-and-forget：让出一次事件循环，等它落定
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.deepEqual(settled, [{ runId: "run-1", status: "done" }], "回执终态（completed→done）必须抄进日志");
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
});

test("端到端对账：真端口落盘 → journalRuns 与回执一致（B1c 的验收形态）", async () => {
	const runDir = mkdtempSync(join(tmpdir(), "finalize-e2e-run-"));
	const storageRoot = mkdtempSync(join(tmpdir(), "finalize-e2e-store-"));
	const { createOrchestrationPort } = await import("../../orchestration/port.js");
	const port = createOrchestrationPort();
	try {
		await port.open({ storageRoot });
		// 必须与 finalize 用**同一个** state：在飞队列挂在它身上，换一个对象就等不到
		const mirrorState = { orchestration: port, orchestrationEnabled: true, orchestrationPending: new Set() };
		await finalizeSpawnPhase(
			{ name: "demo", task: "t", acceptance: ["a"] } as never,
			fakePrepared(runDir),
			fakeResult(),
			undefined,
			mirrorState as unknown as Partial<ExtensionState>,
		);
		const { flushMirror } = await import("../../orchestration/mirror.js");
		await flushMirror(mirrorState as unknown as ExtensionState, 1000);
		const fold = await port.journalRuns();
		assert.equal(fold.status, "ok");
		const run = fold.status === "ok" ? fold.runs.find((item) => item.runId === "run-1") : undefined;
		assert.equal(run?.phase, "settled", "真端口必须落盘出终态（不是只在 stub 里通过）");
		assert.equal(run?.status, "done", "回执 completed → 日志 done，两处必须一致");
	} finally {
		await port.close();
		rmSync(runDir, { recursive: true, force: true });
		rmSync(storageRoot, { recursive: true, force: true });
	}
});

test("端到端：intent 与 settled 都落进日志，恢复据此判中断（B2b 闭环）", async () => {
	const runDir = mkdtempSync(join(tmpdir(), "intent-e2e-run-"));
	const storageRoot = mkdtempSync(join(tmpdir(), "intent-e2e-store-"));
	const { createOrchestrationPort } = await import("../../orchestration/port.js");
	const { mirrorIntent, flushMirror } = await import("../../orchestration/mirror.js");
	const port = createOrchestrationPort();
	try {
		await port.open({ storageRoot });
		const shelf = { orchestration: port, orchestrationEnabled: true, orchestrationPending: new Set() };
		// 模拟"进程拉起后崩掉"：只有 intent，没有 settled
		await mirrorIntent(shelf as unknown as ExtensionState, { runId: "crashed", agent: "codex" });
		await flushMirror(shelf as unknown as ExtensionState, 1000);
		await port.close();

		const reopened = createOrchestrationPort();
		await reopened.open({ storageRoot, paused: true });
		const decisions = await reopened.recover();
		const crashed = decisions.find((decision) => decision.runId === "crashed");
		assert.equal(crashed?.action, "settle-interrupted", "只有 intent 的 run 必须判中断，而不是当成没派过");
		await reopened.close();
		void runDir;
	} finally {
		await port.close().catch(() => undefined);
		rmSync(runDir, { recursive: true, force: true });
		rmSync(storageRoot, { recursive: true, force: true });
	}
});

test("单一源顺序：日志写失败时回执必须说出原因，不许静默", async () => {
	// 这条锁的是"日志是真相"的最低保证：它没写成，回执必须留痕。
	// 以前是 fire-and-forget + 只记在内存计数里，重启后就查不到任何痕迹。
	const runDir = mkdtempSync(join(tmpdir(), "finalize-journal-fail-"));
	const port = {
		async recordSettled() {
			throw new Error("journal readonly");
		},
		async recordIntent() {},
	} as unknown as OrchestrationPort;
	try {
		const result = fakeResult();
		await finalizeSpawnPhase({ name: "demo", task: "t", acceptance: ["a"] } as never, fakePrepared(runDir), result, undefined, {
			orchestration: port,
		} as unknown as Partial<ExtensionState>);
		const receipt = JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8"));
		assert.deepEqual(receipt.journal, { settled: "failed", reason: "journal readonly" });
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
});
