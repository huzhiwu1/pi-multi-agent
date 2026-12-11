import { createRunnerSettlement } from "./runner-settlement.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { accepted, captureWorkspace, readFinalMessage, validateReport, verifyResult, writeValidation } from "./validation.js";
import { skipResult } from "../ui/report.js";
import { createRunner } from "../bridge/runner.js";
import { createExtensionState } from "../app/state.js";
import type { RunResult, TaskSpec } from "../core/types.js";

const report = {
	status: "completed",
	summary: "done",
	report: "evidence",
	changedFiles: [] as string[],
	tests: "",
	blocker: "",
	firstError: null,
	evidence: [],
	commands: [],
	nextStep: "",
};
function repo(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "bridge-validation-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => {
		const r = spawnSync("git", args, { cwd, encoding: "utf8" });
		assert.equal(r.status, 0, r.stderr);
	};
	git("init", "-q");
	writeFileSync(join(cwd, "source.ts"), "original");
	git("add", ".");
	git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
	return { cwd, git };
}

test("strict report rejects invalid JSON, missing/wrong/extra fields, partial and blocked", (t) => {
	const { cwd } = repo(t),
		baseline = captureWorkspace(cwd);
	const context = { cwd, baseline, spec: { task: "read", sandbox: "read" } };
	for (const text of ["not JSON", "[]", JSON.stringify({ summary: "only" }), JSON.stringify({ ...report, tests: 4 })]) {
		const result = validateReport(text, context);
		assert.equal(result.validation.ok, false, text);
		assert.equal(result.validation.repairable, true, text);
	}
	// 代码块包一层也算「能解析」：为了形式白跑一轮修复，代价是一次真实模型调用。
	const fenced = validateReport("```json\n" + JSON.stringify(report) + "\n```", context);
	assert.equal(fenced.validation.ok, true);
	// 模型常在 JSON 前后带一句话（qoder 实测）：剥掉前后缀后应当正常通过。
	const prefixed = validateReport(`I'll start by reading the brief.\n${JSON.stringify(report)}\nDone.`, context);
	assert.equal(prefixed.validation.ok, true);
	// 未知字段不再判违约：剔除后按正常报告处理（qoder 会多写 changedFilesDetail 这类键）。
	const tolerated = validateReport(JSON.stringify({ ...report, extra: true }), context);
	assert.equal(tolerated.validation.ok, true);
	for (const status of ["partial", "blocked"]) {
		const result = validateReport(JSON.stringify({ ...report, status }), context);
		assert.equal(result.validation.ok, false);
		assert.equal(result.validation.repairable, false);
	}
	assert.equal(validateReport(JSON.stringify(report), context).validation.ok, true);
});

test("changedFiles must match new tracked/untracked changes and the whitelist; existing dirty files are preserved", (t) => {
	const { cwd } = repo(t);
	writeFileSync(join(cwd, "preexisting.txt"), "user data");
	const context = { cwd, baseline: captureWorkspace(cwd), spec: { task: "write", files: ["source.ts:1-2"], creates: ["new.ts"] } };
	writeFileSync(join(cwd, "source.ts"), "changed");
	writeFileSync(join(cwd, "new.ts"), "new");
	const text = JSON.stringify({
		...report,
		changedFiles: [
			{ path: "source.ts", summary: "" },
			{ path: "new.ts", summary: "" },
		],
	});
	assert.equal(validateReport(text, context).validation.ok, true);
	assert.deepEqual(validateReport(text, context).validation.actualFiles, ["new.ts", "source.ts"]);
	assert.equal(validateReport(JSON.stringify(report), context).validation.ok, false);
	// 仓库内的额外改动不再算越界：brief 从 2026-12-09 起就是「仓库内任意文件」口径，
	// 验收也改成拒绝表（只拦仓外 + 保护路径）。见 docs/ISSUES.md 2026-12-10 条。
	writeFileSync(join(cwd, "outside.txt"), "unauthorized");
	writeFileSync(join(cwd, "__proto__"), "unauthorized");
	assert.ok(validateReport(text, context).validation.actualFiles.includes("__proto__"));
	assert.ok(!validateReport(text, context).validation.errors.some((e) => e.code === "outside-whitelist"));
	// 保护路径仍然拒绝：.git/ 里的东西不能算改动。
	writeFileSync(join(cwd, ".git", "probe"), "x");
	const protectedRun = validateReport(JSON.stringify({ ...report, changedFiles: [{ path: ".git/probe", summary: "" }] }), context);
	assert.ok(
		protectedRun.validation.errors.some((e) => e.code === "protected-path"),
		"保护路径必须拒绝",
	);
	writeFileSync(join(cwd, "preexisting.txt"), "changed user data");
	assert.ok(validateReport(text, context).validation.actualFiles.includes("preexisting.txt"));
});

test("staged rename accounts for source and destination; same-directory tests are allowed", (t) => {
	const { cwd, git } = repo(t);
	const context = { cwd, baseline: captureWorkspace(cwd), spec: { task: "rename", files: ["source.ts"], creates: ["renamed.ts"] } };
	git("mv", "source.ts", "renamed.ts");
	writeFileSync(join(cwd, "source.test.ts"), "test");
	const checked = validateReport(
		JSON.stringify({
			...report,
			changedFiles: [
				{ path: "source.ts", summary: "" },
				{ path: "renamed.ts", summary: "" },
				{ path: "source.test.ts", summary: "" },
			],
		}),
		context,
	);
	assert.equal(checked.validation.ok, true, JSON.stringify(checked));
});

test("traversal, absolute paths, symlink escape, read-only mutations and unverifiable Git fail closed", (t) => {
	const { cwd } = repo(t),
		baseline = captureWorkspace(cwd);
	const context = { cwd, baseline, spec: { task: "read", sandbox: "read", files: ["source.ts", "escape"] } };
	for (const path of ["../secret", "/tmp/secret", "a\\b"])
		assert.equal(validateReport(JSON.stringify({ ...report, changedFiles: [path] }), context).validation.ok, false);
	symlinkSync(tmpdir(), join(cwd, "escape"));
	assert.ok(
		validateReport(JSON.stringify({ ...report, changedFiles: [{ path: "escape", summary: "" }] }), context).validation.errors.some(
			(e) => e.code === "outside-whitelist",
		),
	);
	writeFileSync(join(cwd, "source.ts"), "changed");
	assert.ok(
		validateReport(JSON.stringify({ ...report, changedFiles: [{ path: "source.ts", summary: "" }] }), context).validation.errors.some(
			(e) => e.code === "read-only-changed",
		),
	);
	const invalid = { ...context, baseline: { ...baseline, error: "cannot audit" } };
	assert.ok(validateReport(JSON.stringify(report), invalid).validation.errors.some((e) => e.code === "diff-unavailable"));
});

test("runner validates authoritative last.md after stdout; legacy keeps its prior parsed report", async (t) => {
	const { cwd } = repo(t),
		baseline = captureWorkspace(cwd);
	const dir = mkdtempSync(join(tmpdir(), "bridge-last-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const runner = createRunner(createExtensionState().board, undefined, undefined, createRunnerSettlement());
	const make = async (strict: boolean) => {
		const runDir = join(dir, strict ? "strict" : "legacy");
		mkdirSync(runDir);
		const invalid = { ...report, status: "blocked", blocker: "needs human" };
		const code = `require('node:fs').writeFileSync(${JSON.stringify(join(runDir, "last.md"))},${JSON.stringify(JSON.stringify(invalid))}); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(JSON.stringify(report))}}})); console.log(JSON.stringify({type:'turn.completed'}));`;
		return runner.runCodex({
			argv: ["-e", code],
			prompt: "",
			promptViaStdin: false,
			cwd,
			runDir,
			timeoutMs: 1000,
			label: "authority",
			sandboxLabel: "read-only",
			agent: "codex",
			binPath: process.execPath,
			validation: strict ? { cwd, baseline, spec: { task: "read", sandbox: "read" } } : undefined,
		});
	};
	const strict = await make(true);
	assert.equal(strict.structured?.status, "blocked");
	assert.equal(strict.validation?.ok, false);
	const legacy = await make(false);
	assert.equal(legacy.structured?.status, "completed");
	assert.equal(legacy.validation, undefined);
	assert.match(legacy.lastMessage, /blocked/);
});

test("strict Codex cannot use a stale or missing authoritative file; qoder validates stdout", (t) => {
	const { cwd } = repo(t),
		baseline = captureWorkspace(cwd);
	const context = { cwd, baseline, spec: { task: "read", sandbox: "read" } };
	const codex: RunResult = { ...skipResult("task", ""), agent: "codex" as const, lastMessage: JSON.stringify(report) };
	readFinalMessage(codex, join(cwd, "missing.md"), context);
	assert.equal(codex.validation?.ok, false);
	const qoder: RunResult = { ...skipResult("task", ""), agent: "qoder" as const, lastMessage: JSON.stringify(report) };
	readFinalMessage(qoder, join(cwd, "missing.md"), context);
	assert.equal(qoder.validation?.ok, true);
});

test("verify is an independent gate; failures, cancellation and workspace mutations are not accepted", async (t) => {
	const { cwd } = repo(t),
		baseline = captureWorkspace(cwd);
	const runDir = mkdtempSync(join(tmpdir(), "bridge-verify-"));
	t.after(() => rmSync(runDir, { recursive: true, force: true }));
	const check = async (verify: string | undefined, signal?: AbortSignal) => {
		const spec: TaskSpec = { task: "read", sandbox: "read", verify };
		const context = { cwd, baseline, spec },
			checked = validateReport(JSON.stringify(report), context);
		const result = {
			...skipResult("task", ""),
			status: "completed" as const,
			structured: checked.report,
			validation: checked.validation,
			runDir,
		};
		await verifyResult(result, context, signal);
		return result;
	};
	assert.equal(accepted(await check(undefined)), true);
	assert.equal(accepted(await check("printf verified")), true);
	const bad = await check("printf failed; exit 7");
	assert.equal(accepted(bad), false);
	assert.equal(bad.validation?.verify?.exitCode, 7);
	const controller = new AbortController();
	controller.abort();
	assert.equal(accepted(await check("sleep 10", controller.signal)), false);
	assert.equal(accepted(await check("printf mutated > source.ts")), false);
});

test("validation receipt freezes reports and fails closed on storage errors", (t) => {
	const { cwd } = repo(t),
		baseline = captureWorkspace(cwd);
	const runDir = mkdtempSync(join(tmpdir(), "bridge-receipt-"));
	t.after(() => rmSync(runDir, { recursive: true, force: true }));
	const checked = validateReport(JSON.stringify(report), { cwd, baseline, spec: { task: "read", sandbox: "read" } });
	const result = { ...skipResult("task", ""), lastMessage: JSON.stringify(report), validation: checked.validation, runDir };
	assert.equal(writeValidation(result, 1, "initial"), true);
	assert.equal(readFileSync(join(runDir, "report-attempt-1.md"), "utf8"), result.lastMessage);
	assert.equal(JSON.parse(readFileSync(join(runDir, "validation.json"), "utf8")).schemaVersion, 1);
	rmSync(runDir, { recursive: true });
	writeFileSync(runDir, "unwritable directory");
	assert.equal(writeValidation(result, 2, "repair"), false);
	assert.equal(accepted(result), false);
});

/**
 * 只给 `tests` 补默认值：qoder 实测常漏这个字段（报告里写"未运行验证"但不写空串），
 * 而"没跑验证"与"字段缺失"语义等价。别的字段**不能**照样补——blocker/nextStep 的
 * 缺失会影响 DAG 的父失败传播（实测补全部默认值让 4 条用例红）。
 */
test("缺 tests 视为未跑验证并通过；tests 类型错仍然拒绝", (t) => {
	const { cwd } = repo(t);
	const context = { cwd, baseline: captureWorkspace(cwd), spec: { task: "read", sandbox: "read" } };
	const { tests: _drop, ...noTests } = report;
	assert.equal(validateReport(JSON.stringify(noTests), context).validation.ok, true);
	assert.equal(validateReport(JSON.stringify({ ...report, tests: 4 }), context).validation.ok, false);
});

/**
 * 回归：只读 run 的修复轮不能因为"并发外部改动"被判失败。
 *
 * 现场（2026-12-10 真机）：一个只读的 qoder 分析任务跑着的时候，我在同一个仓库提交了代码；
 * 修复轮结束后 `checkRepairWorkspace` 看到工作区变了（其实是我改的），于是把**已经成功**的任务判成
 * `failed · Format repair changed the workspace`。只读任务物理上写不了盘，这条检查对它没有意义——
 * 与 `validateReport` 里 read-only 的 "concurrent-change" 豁免同一口径。
 */
test("只读 run 跳过修复轮的工作区变化检查；写 run 仍然判失败", async (t) => {
	const { checkRepairWorkspace, captureWorkspace } = await import("./validation.js");
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { spawnSync } = await import("node:child_process");
	const dir = mkdtempSync(join(tmpdir(), "repair-ws-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q"], { cwd: dir });
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "base"], { cwd: dir });
	const baseline = captureWorkspace(dir);
	writeFileSync(join(dir, "concurrent.txt"), "别人改的\n"); // 模拟并发外部改动
	const result = () => ({ status: "completed", validation: { ok: true, errors: [] as { code: string }[], repairable: false } }) as never;

	const readOnly = result();
	checkRepairWorkspace(readOnly, dir, baseline, { readOnly: true });
	assert.equal((readOnly as { status: string }).status, "completed", "只读 run 不该因此判失败");

	const writable = result();
	checkRepairWorkspace(writable, dir, baseline, {});
	assert.equal((writable as { status: string }).status, "failed", "写 run 仍按原口径判失败");
});

/**
 * 回归：散文容忍必须**按 agent 分级**（复核上批提交时发现的问题）。
 *
 * 上批把"JSON.parse 失败 → 再试散文提取"对所有人打开，等于抹掉了 codex 侧的一个真实信号：
 * codex 有 `--output-schema`（provider 级强制），它回散文说明契约真破了，必须留着 invalid-json；
 * qoder 系没有这个机制，散文是常态，判死只会白烧一轮。
 */
test("codex 回散文仍判 invalid-json；qoder 允许散文提取", async (t) => {
	const { validateReport } = await import("./validation.js");
	const { captureWorkspace } = await import("./validation.js");
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "prose-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const prose = "我读完了文档。结论：派单判据只有一个来源，由扩展注入；需要时再问。";
	const context = (agent: "codex" | "qoder") =>
		({ spec: { task: "x", agent, sandbox: "workspace" }, cwd: dir, baseline: captureWorkspace(dir) }) as never;
	const codex = validateReport(prose, context("codex"));
	assert.ok(
		codex.validation.errors.some((e) => e.code === "invalid-json"),
		"codex 的契约破了就必须报",
	);
	const qoder = validateReport(prose, context("qoder"));
	assert.ok(!qoder.validation.errors.some((e) => e.code === "invalid-json"), "qoder 不该被散文判死");
});
