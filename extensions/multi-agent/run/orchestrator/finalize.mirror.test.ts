/**
 * 接线级用例：**真的调用 finalizeSpawnPhase**，断言它把回执里的终态抄进了日志。
 *
 * 为什么必须有：mirror.ts 的单测只能证明"函数本身对"，证明不了"finalize 真的调了它、传的是
 * receipt.status"。评审反复指出过"单元绿但没接上"——这条就是把接线钉住。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
