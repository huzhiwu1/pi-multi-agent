/**
 * 验证器自验（G16）：**每条闸门都必须真的会响**。
 *
 * 为什么需要：验证器是"绿灯可不可信"的唯一裁判。它一旦静默失效，所有下游都看不出来——
 * 报告说完成、闸门说通过、CI 说绿，而实际改动越界/漏报/没做完。这类失效没有症状，
 * 只有"假装违规跑一遍、看它响不响"能发现。
 *
 * 每条闸门配一条**反向断言**（干净的 run 必须零错误），否则"全都报错"也能骗过本用例。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { captureWorkspace, changedSince, validateReport } from "../../extensions/multi-agent/run/validation.js";
import type { RunResult, TaskSpec } from "../../extensions/multi-agent/core/types.js";

const baseReport = {
	status: "completed",
	summary: "done",
	report: "evidence",
	changedFiles: [] as { path: string; summary: string; lines?: number[] }[],
	tests: "",
	blocker: "",
	firstError: null,
	evidence: [],
	commands: [],
	nextStep: "",
};

function repo(t: TestContext): string {
	const cwd = mkdtempSync(join(tmpdir(), "verifier-self-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => {
		const r = spawnSync("git", args, { cwd, encoding: "utf8" });
		assert.equal(r.status, 0, r.stderr);
	};
	git("init", "-q");
	writeFileSync(join(cwd, "source.ts"), "original\n");
	git("add", ".");
	git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
	return cwd;
}

/** 造一个"改了一个文件"的现场，并给出可复用的验证上下文。 */
function withChange(t: TestContext, declared: { path: string; summary: string; lines?: number[] }[]) {
	const cwd = repo(t);
	const baseline = captureWorkspace(cwd);
	writeFileSync(join(cwd, "source.ts"), "changed\n");
	const after = captureWorkspace(cwd);
	const spec = { task: "改 source.ts", agent: "codex" } as unknown as TaskSpec;
	return {
		cwd,
		spec,
		context: { spec, cwd, baseline },
		report: { ...baseReport, changedFiles: declared },
		actual: changedSince(baseline, after),
	};
}

function codes(input: ReturnType<typeof withChange>) {
	const result = validateReport(JSON.stringify(input.report), {
		spec: input.spec,
		cwd: input.cwd,
		baseline: input.context.baseline,
	} as never);
	return result.validation.errors.map((e) => e.code);
}

test("闸门 1：漏报改动 → changed-files-mismatch（不许说完成了但不说改了哪些文件）", (t) => {
	const input = withChange(t, []);
	assert.deepEqual(input.actual, ["source.ts"], "现场真的改了一个文件");
	assert.ok(codes(input).includes("changed-files-mismatch"), "漏报必须响");
});

test("闸门 2：只读任务改了文件 → read-only-changed", (t) => {
	const input = withChange(t, [{ path: "source.ts", summary: "改了" }]);
	const result = validateReport(JSON.stringify(input.report), {
		spec: { ...input.spec, sandbox: "read" } as unknown as TaskSpec,
		cwd: input.cwd,
		baseline: input.context.baseline,
	} as never);
	assert.ok(
		result.validation.errors.some((e) => e.code === "read-only-changed"),
		"只读任务改盘必须响",
	);
});

test("闸门 3：自报越界路径 → outside-whitelist（逃出仓库是硬失败）", (t) => {
	const input = withChange(t, [{ path: "../outside.txt", summary: "越界" }]);
	assert.ok(codes(input).includes("outside-whitelist"));
});

test("闸门 4：自报 .git / node_modules → protected-path", (t) => {
	const input = withChange(t, [{ path: ".git/config", summary: "改 git 配置" }]);
	assert.ok(codes(input).includes("protected-path"));
});

test("闸门 5：报告 status=partial/blocked → report-not-completed（没做完要显式说）", (t) => {
	const cwd = repo(t);
	const baseline = captureWorkspace(cwd);
	for (const status of ["partial", "blocked"]) {
		const result = validateReport(JSON.stringify({ ...baseReport, status }), {
			spec: { task: "t", agent: "codex" } as unknown as TaskSpec,
			cwd,
			baseline,
		} as never);
		assert.ok(
			result.validation.errors.some((e) => e.code === "report-not-completed"),
			`${status} 必须被判未完成`,
		);
	}
});

test("闸门 6：git 不可用 → diff-unavailable 且 fail-closed（不可验证=不可信）", (t) => {
	const notRepo = mkdtempSync(join(tmpdir(), "verifier-nogit-"));
	t.after(() => rmSync(notRepo, { recursive: true, force: true }));
	mkdirSync(join(notRepo, "sub"), { recursive: true });
	const result = validateReport(JSON.stringify(baseReport), {
		spec: { task: "t", agent: "codex" } as unknown as TaskSpec,
		cwd: notRepo,
		baseline: captureWorkspace(notRepo),
	} as never);
	// 非 git 目录：基线带 error → 必判 diff-unavailable，且 ok=false
	assert.equal(result.validation.ok, false, "不可验证时不许给绿灯");
	assert.ok(result.validation.errors.some((e) => e.code === "diff-unavailable"));
});

test("反向断言：干净 run（改了也如实自报）必须零错误——否则全都报错也能骗过本用例", (t) => {
	const input = withChange(t, [{ path: "source.ts", summary: "改成 changed" }]);
	const errs = codes(input);
	assert.deepEqual(errs, [], `干净现场不该有任何错误，实际：${errs.join(",")}`);
});
