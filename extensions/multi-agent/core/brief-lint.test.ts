import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { lintDelegateTasks, lintDelegationBrief } from "./brief-lint.js";

function workspace(context: TestContext): string {
	const cwd = mkdtempSync(join(tmpdir(), "brief-lint-test-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "source.ts"), "const value = true;\n");
	return cwd;
}

test("accepts a valid brief with a ranged file and a new nested path", (context) => {
	const cwd = workspace(context);
	execFileSync("git", ["init", "-q", cwd]);
	assert.deepEqual(
		lintDelegationBrief(
			{
				task: "Implement feature",
				allowNonGit: false,
				files: ["source.ts:1-1"],
				creates: ["nested/new.ts"],
				verify: "npm test && node --version",
				context: "Requirements",
			},
			cwd,
		),
		{ ok: true, errors: [], warnings: [] },
	);
});

test("rejects a missing directory and warns on non-Git unless explicitly disallowed", (context) => {
	const cwd = workspace(context);
	const missing = lintDelegationBrief({ task: "Implement feature", cwd: "missing" }, cwd);
	assert.equal(missing.errors[0]?.field, "cwd");
	assert.equal(lintDelegationBrief({ task: "Implement feature" }, cwd).warnings[0]?.field, "cwd");
	assert.equal(lintDelegationBrief({ task: "Implement feature", allowNonGit: false }, cwd).errors[0]?.field, "cwd");
});

test("identifies missing files, overlapping or unwritable creates and malformed verification", (context) => {
	const cwd = workspace(context);
	const result = lintDelegationBrief(
		{
			task: "Implement feature",
			files: ["missing.ts", "source.ts:1"],
			creates: ["source.ts", "source.ts/cannot-create.ts"],
			verify: "npm test && '",
		},
		cwd,
	);
	assert.equal(result.ok, false);
	assert.deepEqual(
		result.errors.map((error) => error.field),
		["files[0]", "creates[0]", "creates[1]", "verify"],
	);
	assert.match(result.errors[1].message, /改用 files/);
	const missingCommand = lintDelegationBrief({ task: "Implement feature", verify: "./missing-verify.sh" }, cwd);
	assert.match(missingCommand.errors[0]?.message, /找不到命令/);
});

test("reports independent byte budgets and counts UTF-8 bytes", (context) => {
	const cwd = workspace(context);
	const result = lintDelegationBrief({ task: "Implement feature", context: "你好", files: ["source.ts"] }, cwd, {
		briefBytes: 10,
		contextBytes: 5,
		filesBytes: 10,
		maxFiles: 20,
	});
	assert.deepEqual(
		result.errors.map((error) => error.field),
		["context", "files", "context/files"],
	);
	assert.match(result.errors[0].message, /实际 6 字节，上限 5 字节/);
	assert.match(result.errors[1].message, /实际 20 字节，上限 10 字节/);
	assert.match(result.errors[2].message, /实际 26 字节，上限 10 字节/);
});

test("任务里点名了路径却没进 files/creates 时给出警告（不拦）", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pma-lint-mention-"));
	try {
		writeFileSync(join(cwd, "a.ts"), "export const a = 1;\n");
		const result = lintDelegateTasks([{ task: "改 src/missing.ts 里的逻辑，顺便看 a.ts" }], cwd);
		assert.equal(result.errors.length, 0, "只是警告，不能拦派发");
		assert.ok(
			result.warnings.some((w) => /src\/missing\.ts/.test(String(w))),
			`应提示遗漏：${JSON.stringify(result.warnings)}`,
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

/**
 * 恢复时不能重查 creates。
 *
 * 现场：外部 agent 首次 attempt 建了 `smc_addon_paired.py` 等三个文件后停下提问；
 * 用户答复、准备 resume 时，预检按"creates 里的文件已存在"拒绝派发，错误信息还指向
 * agent 自己刚建的文件——用户完全看不懂，续跑被彻底拦死。
 */
test("spec.answer 存在时跳过 creates 的存在性检查（恢复场景）", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "brief-lint-resume-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "already.ts"), "// 上一次 attempt 建的\n");
	const base = { task: "继续", cwd: dir } as const;

	const first = lintDelegationBrief({ ...base, creates: ["already.ts"] }, dir);
	assert.ok(
		first.errors.some((e) => e.field.startsWith("creates[")),
		"首次派发时，已存在的 creates 必须拦",
	);

	const resumed = lintDelegationBrief(
		{ ...base, creates: ["already.ts"], answer: { runId: "r", revision: 1, prompt: "ok" } } as never,
		dir,
	);
	assert.ok(!resumed.errors.some((e) => e.field.startsWith("creates[")), "恢复时不该因为文件已存在而拦");
});

test("task 超限时把全文落盘，并给出可执行的 files 引用写法", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "brief-lint-oversize-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const task = `目标：多步 chain 的完整规格。\n${"细节。".repeat(1000)}`;
	const result = lintDelegationBrief({ task }, cwd);
	const error = result.errors.find((entry) => entry.field === "task");
	assert.ok(error, "超限必须拒");
	const landed = String(error.message).match(/已把全文落到 (\S+?\.md)/)?.[1];
	assert.ok(landed, `错误里要给出落盘路径：${error.message}`);
	assert.equal(readFileSync(landed, "utf8").trim(), task.trim(), "落盘内容必须等于原文（否则引用它等于丢信息）");
	assert.match(String(error.message), /files:\[/, "要直接给出 files 写法");
	rmSync(dirname(landed), { recursive: true, force: true });
});

test("只差前缀的路径不该被报成「没进 files/creates」", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pma-lint-prefix-"));
	const nested = join(cwd, "agent-desktop", "pkg", "docs");
	mkdirSync(nested, { recursive: true });
	writeFileSync(join(nested, "spec.md"), "# spec\n");
	const result = lintDelegationBrief(
		{
			// files 带完整前缀；task 正文为了可读写成不带前缀
			task: "按 docs/spec.md 实现",
			files: ["agent-desktop/pkg/docs/spec.md"],
			allowNonGit: true,
		},
		cwd,
	);
	assert.deepEqual(result.errors, []);
	assert.deepEqual(result.warnings, [], `不该有假警告：${JSON.stringify(result.warnings)}`);
	rmSync(cwd, { recursive: true, force: true });
});

test("files 报错时回显解析基准，便于发现 cwd 用错", () => {
	const cwd = mkdtempSync(join(tmpdir(), "pma-lint-base-"));
	mkdirSync(join(cwd, "sub"), { recursive: true });
	writeFileSync(join(cwd, "sub", "a.ts"), "export const a = 1;\n");
	// 任务 cwd 指向 sub，files 却按 session cwd 写成了 sub/a.ts
	const result = lintDelegationBrief({ task: "改 a.ts", cwd: join(cwd, "sub"), files: ["sub/a.ts"] }, cwd);
	const error = result.errors.find((entry) => entry.field === "files[0]");
	assert.ok(error);
	assert.match(String(error.message), /按 cwd 解析为/, "要说明它按哪个基准解析");
	assert.match(String(error.message), /session cwd 下存在/, "要指出同名文件在另一个基准下存在");
	rmSync(cwd, { recursive: true, force: true });
});

/**
 * verify 指向 /tmp 时只警告、不拦。
 *
 * 现场（qlchat-wxwork-tool）：主 agent 把验收命令写成 `/tmp/wvenv/bin/python -m unittest`，
 * /tmp 被系统清理后 venv 消失 → agent 回落系统 Python → 依赖模块导入失败 →
 * **用例总数从 549 悄悄掉到 480**，它据此报告"14 failures + 12 errors"，结论方向全反。
 * 只是警告：确实有人只能这么写（比如临时环境），拦下来会挡住正当用法。
 */
test("verify 依赖 /tmp 时给出警告（可解释的失真风险），但不会拦派发", (t) => {
	const cwd = workspace(t);
	const result = lintDelegationBrief({ task: "跑测试", allowNonGit: true, verify: "/tmp/wvenv/bin/python -m unittest -q" }, cwd);
	assert.equal(result.errors.length, 0, "警告不许拦派发");
	assert.ok(
		result.warnings.some((entry) => /临时路径/.test(entry.message)),
		`应提示临时路径风险：${JSON.stringify(result.warnings)}`,
	);
});
