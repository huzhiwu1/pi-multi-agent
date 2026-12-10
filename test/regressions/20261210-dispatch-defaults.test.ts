/**
 * 回归：顶层 `cwd` / `files` 必须真的传到 tasks / chain 的每一步。
 *
 * 背景（2026-12-10，`qlchat-wxwork-tool` job `mxg4u5ze-7hr`）：传了顶层
 * `cwd: ".../agent-desktop/wecom-auto-sender"`，`files` 相对该 cwd 写，4 个并行任务
 * **全部**当场被拒「files[0]: src/… 不存在或不可读」。原因不是文件不存在，而是
 * `ui/tools.ts` 的批量分支只 spread 了 `preflightOptions()`（steer/handoff/…），
 * 顶层 cwd 被丢掉 → 预检退回 session cwd 解析。同一天还有一份 chain 记录：中间步骤
 * 无法声明自己要改的文件，5 步里 3 步 blocked。
 *
 * 这条用例锁的是**契约**（顶层默认值 → 每步 spec → 路径按该步 cwd 解析），
 * 不是某个字段的完整 JSON：以后加新的默认键，只要仍能满足这个契约就通过。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lintDelegateTasks, lintDelegationBrief } from "../../extensions/multi-agent/core/brief-lint.js";
import { mergeDispatchStep } from "../../extensions/multi-agent/core/dispatch-defaults.js";

test("顶层 cwd + files 经批量合并后，能按该步 cwd 解析到真实文件", (t) => {
	const session = mkdtempSync(join(tmpdir(), "pma-dispatch-regression-"));
	t.after(() => rmSync(session, { recursive: true, force: true }));
	const pkg = join(session, "pkgs", "sender");
	mkdirSync(join(pkg, "src"), { recursive: true });
	writeFileSync(join(pkg, "src", "executor.ts"), "export const run = () => 1;\n");

	// 模拟 delegate({cwd, files, tasks:[…]})：顶层给 cwd/files，步骤只给 task
	const params = { cwd: pkg, files: ["src/executor.ts"], allowNonGit: true };
	const step = mergeDispatchStep(params, { task: "改 src/executor.ts" });

	const checked = lintDelegationBrief(step as never, session);
	assert.deepEqual(checked.errors, [], `顶层 cwd 必须生效，否则会误判文件不存在：${JSON.stringify(checked.errors)}`);

	// 同一份 spec 若丢掉 cwd（修复前的行为），就必须报「文件不存在」——否则说明这条用例测不到点子上
	const withoutCwd = { ...step, cwd: undefined };
	const broken = lintDelegationBrief(withoutCwd as never, session);
	assert.ok(
		broken.errors.some((entry) => entry.field === "files[0]"),
		"没有 cwd 时应当解析失败（这条断言保证上面的通过不是假绿）",
	);
});

test("chain 每一步都能拿到顶层 files，也能显式覆盖", () => {
	const steps = [{ task: "写规格" }, { task: "写代码", files: ["src/only-here.ts"] }];
	const merged = steps.map((step) => mergeDispatchStep({ cwd: "/repo", files: ["logs/DEVLOG.md"] }, step));
	assert.deepEqual(merged[0].files, ["logs/DEVLOG.md"], "没写 files 的步骤继承顶层");
	assert.deepEqual(merged[1].files, ["src/only-here.ts"], "显式声明优先");
});

test("批量派发里出现坏的 files 时，报错仍指向具体步骤", (t) => {
	const session = mkdtempSync(join(tmpdir(), "pma-dispatch-warn-"));
	t.after(() => rmSync(session, { recursive: true, force: true }));
	const specs = [{ task: "改 src/nope.ts" }, { task: "改 src/nope.ts" }].map((step) =>
		mergeDispatchStep({ cwd: session, files: ["src/nope.ts"], allowNonGit: true }, step),
	);
	const { errors } = lintDelegateTasks(specs as never, session);
	assert.equal(errors.filter((entry) => /files\[0\]/.test(String(entry))).length, 2, "每个步骤各报一次");
});
