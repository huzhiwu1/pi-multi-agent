import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
