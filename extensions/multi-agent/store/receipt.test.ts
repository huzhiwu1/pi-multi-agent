import assert from "node:assert/strict";
import { test } from "node:test";
import fs, { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunResult, Status } from "../core/types.js";
import { buildReceipt, readReceipt, receiptStatusOf, recordSkippedReceipt, validateReceipt, writeReceipt } from "./receipt.js";

function run(status: Status, extra: Partial<RunResult> = {}): RunResult {
	return {
		id: "run-1",
		name: "demo",
		status,
		exitCode: 0,
		durationMs: 1234,
		usage: { input: 10, cached: 0, output: 5, reasoning: 0 },
		commands: [{ command: "codex exec ...", exitCode: 0 }],
		messages: [],
		lastMessage: "done",
		runDir: "/tmp/run-1",
		truncated: false,
		agent: "codex",
		...extra,
	};
}

test("终态映射：completed→done，failed→failed，timeout/stalled→stalled，aborted→cancelled，skipped→blocked", () => {
	assert.equal(receiptStatusOf("completed"), "done");
	assert.equal(receiptStatusOf("failed"), "failed");
	assert.equal(receiptStatusOf("capped"), "failed");
	assert.equal(receiptStatusOf("timeout"), "stalled");
	assert.equal(receiptStatusOf("stalled"), "stalled");
	assert.equal(receiptStatusOf("aborted"), "cancelled");
	assert.equal(receiptStatusOf("skipped"), "blocked");
	// 非终态不写回执
	assert.equal(receiptStatusOf("running"), undefined);
	assert.equal(receiptStatusOf("awaiting"), undefined);
});

test("成功且无文件产物：必须显式声明 noArtifactByDesign，否则校验不过", () => {
	const r = buildReceipt("run-1", run("completed"));
	assert.ok(r);
	assert.equal(r.status, "done");
	assert.equal(r.noArtifactByDesign, true);
	assert.deepEqual(validateReceipt(r), []);
});

test("回执出现 steerEffect：读取真实 bridge-events 并以 commands.length 为终值", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "receipt-steer-effect-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const event = {
		schemaVersion: 1,
		eventId: "steer-event-1",
		traceId: "run-1",
		batchId: "run-1",
		taskId: "run-1",
		runId: "run-1",
		attemptId: "attempt-1",
		seq: 2,
		time: "2026-12-13T00:00:00.000Z",
		type: "steer",
		payload: { steerText: "补一条回归用例", tools: 0 },
	};
	writeFileSync(join(dir, "bridge-events.jsonl"), `${JSON.stringify(event)}\n`);
	const receipt = buildReceipt("run-1", run("completed", { runDir: dir }));
	assert.deepEqual(receipt?.steerEffect, { total: 1, applied: 1, noVisibleEffect: 0, unknown: 0 });
});

test("回执缺省 steerEffect：没有 steer 事件日志时不伪造零值摘要", () => {
	const receipt = buildReceipt("run-1", run("completed", { runDir: "/tmp/receipt-without-steer-events" }));
	assert.ok(receipt);
	assert.equal("steerEffect" in receipt, false);
});

test("失败也有回执：reason 与 artifactsEmptyReason 必须填", () => {
	const r = buildReceipt("run-1", run("failed", { error: "子进程退出码 1" }));
	assert.ok(r);
	assert.equal(r.status, "failed");
	assert.equal(r.reason, "子进程退出码 1");
	assert.ok(r.artifactsEmptyReason);
	assert.deepEqual(validateReceipt(r), []);
});

test("有产物时 artifacts 落到回执里（patch / report / 改动文件）", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "receipt-art-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "patch.diff"), "diff --git a/x b/x\n");
	writeFileSync(join(dir, "report.md"), "# report\n");
	writeFileSync(join(dir, "a.txt"), "hello\n");
	const r = buildReceipt(
		"run-1",
		run("completed", {
			runDir: dir,
			patchPath: join(dir, "patch.diff"),
			reportRef: join(dir, "report.md"),
			validation: { schemaVersion: 1, ok: true, repairable: false, errors: [], actualFiles: [join(dir, "a.txt")] },
		}),
	);
	assert.ok(r);
	assert.deepEqual(
		r.artifacts.map((a) => a.kind),
		["patch", "report", "file"],
	);
	// L1 索引必须带决策信息：大小 + 指纹 + 一行描述
	for (const a of r.artifacts) {
		assert.equal(typeof a.bytes, "number");
		assert.match(a.sha256 ?? "", /^[0-9a-f]{64}$/);
		assert.ok(a.description && a.description.length > 0);
	}
	assert.equal(r.artifactsEmptyReason, null);
	assert.deepEqual(validateReceipt(r), []);
});

test("产物文件不存在时仍写索引项，并标出原因", () => {
	const r = buildReceipt("run-1", run("failed", { patchPath: "/tmp/definitely-missing.diff" }));
	assert.ok(r);
	assert.equal(r.artifacts[0].bytes, undefined);
	assert.match(r.artifacts[0].description ?? "", /不存在/);
});

test("命令必须带结局：缺 exitCode 会被校验拦下", () => {
	const r = buildReceipt("run-1", run("failed"));
	assert.ok(r);
	const broken = { ...r, commands: [{ command: "x", exitCode: undefined as unknown as null }] };
	assert.ok(validateReceipt(broken).some((e) => e.includes("缺少结局")));
});

test("原子写 + 可读回；不残留 .tmp", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "receipt-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const r = buildReceipt("run-1", run("completed"))!;
	writeReceipt(dir, r);
	const back = readReceipt(dir);
	assert.equal(back?.callId, "c-run-1");
	assert.equal(back?.status, "done");
	assert.equal(readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0);
	assert.ok(existsSync(join(dir, "receipt.json")));
});

test("skipped receipt is never written when writing attempt.json throws", (context) => {
	const runsDirectory = mkdtempSync(join(tmpdir(), "skipped-receipt-meta-"));
	context.after(() => rmSync(runsDirectory, { recursive: true, force: true }));
	// 必须带 threadId：否则 ensureIdentity 无事可做，这段"写不进去就别写回执"的护栏根本不会被触发。
	const result = run("skipped", { runDir: "", error: "Blocked before spawn", threadId: "th-skipped" });
	const originalWrite = fs.writeFileSync;
	const write = context.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
		// 提前结算的 run 只写身份文件（C2：meta.json 已无写者），身份写不进去就不许写回执——
		// 否则磁盘上会出现一条"没有身份、也续不上"的结论。
		if (String(args[0]).includes("attempt.json")) throw new Error("identity write failed");
		return originalWrite(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(recordSkippedReceipt(result, runsDirectory), result);
		assert.equal(write.mock.callCount(), 1);
		for (const runId of readdirSync(runsDirectory)) {
			assert.ok(!existsSync(join(runsDirectory, runId, "receipt.json")));
		}
	} finally {
		write.mock.restore();
		syncBuiltinESMExports();
	}
});

test("G15：回执区分请求值与实际值，并记录 CLI 版本", () => {
	const result = {
		id: "r1",
		name: "demo",
		agent: "codex",
		status: "completed",
		modelResolved: "gpt-6.2-sol",
		effortResolved: "high",
		agentVersion: "codex-cli 1.2.3",
		changedFiles: [],
		commands: [],
	} as unknown as Parameters<typeof buildReceipt>[1];
	const receipt = buildReceipt("r1", result, { task: "t", structured: false } as never);
	assert.ok(receipt);
	assert.deepEqual(receipt.actual, {
		binVersion: "codex-cli 1.2.3",
		model: "gpt-6.2-sol",
		effort: "high",
	});
});

test("G15 反向：没解析出来时不写这几个字段（不许编造）", () => {
	const result = { id: "r2", name: "demo", agent: "codex", status: "completed", changedFiles: [], commands: [] } as unknown as Parameters<
		typeof buildReceipt
	>[1];
	const receipt = buildReceipt("r2", result, { task: "t", structured: false } as never);
	assert.ok(receipt);
	assert.equal(receipt.actual, undefined, "探测不到就整块不写，不许留空对象");
});

test("G15 反向（评审 F1）：请求 model 与解析 model 不同时，两个字段必须各说各的", () => {
	const result = {
		id: "r3",
		name: "demo",
		agent: "qoder",
		status: "completed",
		modelResolved: "deepseek-v4-pro",
		changedFiles: [],
		commands: [],
	} as unknown as Parameters<typeof buildReceipt>[1];
	const receipt = buildReceipt("r3", result, { task: "t", structured: false, model: "luna" } as never);
	assert.ok(receipt);
	assert.equal(receipt.model, "luna", "请求值保持原样");
	assert.equal(receipt.actual?.model, "deepseek-v4-pro", "实际值是别名展开后的模型名");
});

test("G15 反向（评审 F2）：app-server 回退时不许把请求模型写成实际模型", () => {
	const result = {
		id: "r4",
		name: "demo",
		agent: "codex",
		status: "completed",
		modelFallback: "model not in catalog",
		changedFiles: [],
		commands: [],
	} as unknown as Parameters<typeof buildReceipt>[1];
	const receipt = buildReceipt("r4", result, { task: "t", structured: false, model: "gpt-6.2-sol" } as never);
	assert.ok(receipt);
	assert.equal(receipt.actual?.model, undefined, "回退后真实模型未知，不许拿请求值冒充");
	assert.equal(receipt.actual?.fallbackReason, "model not in catalog", "回退原因要保留");
});

test("坏字段（artifacts 非数组）只记一条错，不许让校验器抛异常（评审 medium）", async () => {
	const { validateReceipt } = await import("./receipt.js");
	const broken = {
		callId: "c-r1",
		runId: "r1",
		status: "done",
		artifacts: null,
		artifactsEmptyReason: null,
		noArtifactByDesign: false,
		commands: [],
		reason: "完成",
	} as never;
	const errors = validateReceipt(broken);
	assert.ok(
		errors.some((entry) => entry.includes("artifacts 必须是数组")),
		`要给出诊断：${errors.join("；")}`,
	);
	// 之前这里会 TypeError（读 null.length），caller 拿不到任何诊断
	assert.ok(errors.length >= 2, "其余不变量也要一并报出来");
});
