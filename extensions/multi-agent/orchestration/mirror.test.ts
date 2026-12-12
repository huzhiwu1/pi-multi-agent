/**
 * 双写与对账的用例。三条要求：
 * 1. 端口不在时是**零影响**（返回而不抛）；
 * 2. 端口抛错时**不许打断派发**，但失败必须计数可见（静默失败等于丢事实）；
 * 3. 对账函数对"缺 run / 未终结 / 终态不符 / 日志损坏"四种都要给出可读原因。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionState } from "../core/types.js";
import { foldJournal } from "./journal.js";
import { flushMirror, mirrorIntent, mirrorSettled, reconcileReceipt } from "./mirror.js";
import type { OrchestrationPort } from "./port.js";

const stateWith = (port?: Partial<OrchestrationPort>): ExtensionState =>
	({ ...(port ? { orchestration: port as unknown as OrchestrationPort } : {}) }) as unknown as ExtensionState;

test("端口不在：双写是零影响（不抛、不计数）", async () => {
	const state = stateWith();
	await mirrorIntent(state, { runId: "r1" });
	await mirrorSettled(state, { runId: "r1", status: "done" });
	assert.equal(state.orchestrationMirrorFailures ?? 0, 0);
});

test("端口抛错：不打断派发，但失败要计数并留下最后一条错误", async () => {
	const state = stateWith({
		async recordIntent() {
			throw new Error("log-incomplete: gap");
		},
	});
	await mirrorIntent(state, { runId: "r1" });
	assert.equal(state.orchestrationMirrorFailures, 1, "失败必须可见，不能静默");
	assert.match(String(state.orchestrationMirrorLastError), /gap/);
});

test("对账：回执与日志一致 → ok", () => {
	const fold = foldJournal([
		{ kind: "orchestration.dispatch", data: { runId: "r1", kind: "intent", seq: 1, prevSeq: null, at: 1 } },
		{ kind: "orchestration.dispatch", data: { runId: "r1", kind: "settled", seq: 2, prevSeq: 1, at: 2, status: "done" } },
	]);
	assert.deepEqual(reconcileReceipt("done", fold, "r1"), { ok: true });
});

test("对账：四种不一致都要给出可读原因", () => {
	const settledFold = foldJournal([
		{ kind: "orchestration.dispatch", data: { runId: "r1", kind: "settled", seq: 1, prevSeq: null, at: 2, status: "done" } },
	]);
	const missing = reconcileReceipt("done", settledFold, "r");
	const mismatch = reconcileReceipt("failed", settledFold, "r1");
	const notSettled = reconcileReceipt(
		"done",
		foldJournal([{ kind: "orchestration.dispatch", data: { runId: "r1", kind: "intent", seq: 1, prevSeq: null, at: 1 } }]),
		"r1",
	);
	const broken = reconcileReceipt("done", foldJournal([{ kind: "orchestration.dispatch", data: { runId: "", kind: "intent" } }]), "r1");
	for (const result of [missing, mismatch, notSettled, broken]) {
		assert.equal(result.ok, false);
		if (!result.ok) assert.ok(result.reason.length > 0, "失败必须给原因");
	}
	assert.match(missing.ok === false ? missing.reason : "", /没有 run/);
	assert.match(mismatch.ok === false ? mismatch.reason : "", /终态不一致/);
	assert.match(notSettled.ok === false ? notSettled.reason : "", /未终结/);
	assert.match(broken.ok === false ? broken.reason : "", /日志不完整/);
});

test("开关开着但端口缺失：必须计为失败（不能静默 no-op）", async () => {
	const state = { orchestrationEnabled: true, orchestrationPending: new Set() } as unknown as ExtensionState;
	await mirrorSettled(state, { runId: "r9", status: "done" });
	assert.equal(state.orchestrationMirrorFailures, 1);
	assert.match(String(state.orchestrationMirrorLastError), /port missing/);
});

test("失败带 runId 且环形有界（不无限长）", async () => {
	const state = {
		orchestrationPending: new Set(),
		orchestration: {
			async recordSettled() {
				throw new Error("boom");
			},
		},
	} as unknown as ExtensionState;
	for (let i = 0; i < 30; i++) await mirrorSettled(state, { runId: `r${i}`, status: "done" });
	assert.equal(state.orchestrationMirrorFailures, 30, "计数照实累加");
	assert.equal(state.orchestrationMirrorRecent?.length, 20, "最近的明细必须有上限");
	assert.equal(state.orchestrationMirrorRecent?.at(-1)?.runId, "r29", "保留的是最近的");
});

test("在飞写会被登记，flushMirror 等它落定（shutdown 收口）", async () => {
	let done = false;
	const state = {
		orchestrationPending: new Set(),
		orchestration: {
			async recordSettled() {
				await new Promise((resolve) => setTimeout(resolve, 10));
				done = true;
			},
		},
	} as unknown as ExtensionState;
	void mirrorSettled(state, { runId: "r1", status: "done" });
	assert.equal(state.orchestrationPending?.size, 1, "写操作必须登记，否则退出时无从等待");
	await flushMirror(state, 500);
	assert.equal(done, true);
});
