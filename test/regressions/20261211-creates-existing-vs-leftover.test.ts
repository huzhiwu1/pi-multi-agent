/**
 * 回归：`creates` 命中已存在文件时，要区分「真的已存在」与「上次 run 的残留」（I-032）。
 *
 * 现场：重派同一个任务时 `creates` 里的路径已被上次 run 建出来（未纳入版本控制），
 * 派发直接被拒，报错只说"已存在于工作区"——人和模型都分不清是"我搞错对象了"还是"上次没清干净"，
 * 结果连拒 3 次，只能人工删文件。
 *
 * 契约：① 版本库里的文件 → **硬拒**（往既有文件上叠加内容通常是搞错对象）；
 * ② 未跟踪的残留 → **只警告**并如实说"会被覆盖、要保留就用 files 引用"。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { lintDelegationBrief } from "../../extensions/multi-agent/core/brief-lint.js";

function repo(t: { after: (fn: () => void) => void }) {
	const dir = mkdtempSync(join(tmpdir(), "creates-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q"], { cwd: dir });
	return dir;
}

test("未跟踪的残留文件：只警告，不拦派发", (t) => {
	const dir = repo(t);
	writeFileSync(join(dir, "half-done.ts"), "// 上次 run 的残留\n");
	const result = lintDelegationBrief({ task: "接着做 half-done.ts", allowNonGit: true, creates: ["half-done.ts"] }, dir);
	assert.equal(result.errors.length, 0, `不该拦派发：${JSON.stringify(result.errors)}`);
	assert.ok(
		result.warnings.some((w) => /未纳入版本控制/.test(w.message)),
		`要说清是残留：${JSON.stringify(result.warnings)}`,
	);
});

test("版本库里的文件：仍然硬拒（真的已存在）", (t) => {
	const dir = repo(t);
	writeFileSync(join(dir, "tracked.ts"), "export const a = 1;\n");
	spawnSync("git", ["add", "."], { cwd: dir });
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base"], { cwd: dir });
	const result = lintDelegationBrief({ task: "改 tracked.ts", allowNonGit: true, creates: ["tracked.ts"] }, dir);
	assert.ok(
		result.errors.some((e) => /已在版本库里/.test(e.message)),
		`tracked 文件必须硬拒：${JSON.stringify(result.errors)}`,
	);
});

test("纯新路径：既不报错也不警告", (t) => {
	const dir = repo(t);
	mkdirSync(join(dir, "src"), { recursive: true });
	const result = lintDelegationBrief({ task: "新建 src/fresh.ts", allowNonGit: true, creates: ["src/fresh.ts"] }, dir);
	assert.equal(result.errors.length, 0);
	assert.ok(!result.warnings.some((w) => /未纳入版本控制/.test(w.message)));
});
