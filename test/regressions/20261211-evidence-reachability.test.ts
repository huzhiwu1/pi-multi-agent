/**
 * 回归：证据可达性在**派发前**判定（ISSUES「连续 7 次 blocked」的 B 方案）。
 *
 * 现场：同一个任务连续 7 次 `blocked`，全是"brief 与仓库契约冲突"——agent 开工后才发现
 * 证据读不到 / 改不了，每次白烧一轮。根因是派发前只校验了"文件存在"，没校验"这个 agent 读得到吗、
 * 这个沙箱改得动吗"。
 *
 * B 方案（用户选定）：零额外派发，只做静态判断——
 * ① binPath 不存在 → 错；② sandbox=read 却要 creates → 错；③ 证据在另一个 git 仓库 → 警告。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { lintDelegationBrief } from "../../extensions/multi-agent/core/brief-lint.js";

function repos(t: { after: (fn: () => void) => void }) {
	const root = mkdtempSync(join(tmpdir(), "pma-reach-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const main = join(root, "main");
	const research = join(root, "research");
	for (const dir of [main, research]) {
		mkdirSync(dir, { recursive: true });
		spawnSync("git", ["init", "-q"], { cwd: dir });
	}
	writeFileSync(join(main, "a.txt"), "x\n");
	writeFileSync(join(research, "spec.md"), "设计与取舍\n");
	return { main, research };
}

test("binPath 不存在 → 派发前就报错（不要等它起不来）", (t) => {
	const { main } = repos(t);
	const result = lintDelegationBrief({ task: "改点东西", allowNonGit: true, binPath: "/nonexistent/codex" }, main);
	assert.ok(
		result.errors.some((e) => /binPath|不存在/.test(e.field + e.message)),
		`应报 binPath 错误：${JSON.stringify(result.errors)}`,
	);
});

test("sandbox=read 却给 creates → 自相矛盾，直接拒", (t) => {
	const { main } = repos(t);
	const result = lintDelegationBrief({ task: "改点东西", allowNonGit: true, sandbox: "read", creates: ["b.txt"] }, main);
	assert.ok(
		result.errors.some((e) => /只读沙箱/.test(e.message)),
		`应拒绝：${JSON.stringify(result.errors)}`,
	);
});

test("证据在另一个 git 仓库 → 警告（跨仓读取要额外权限）", (t) => {
	const { main, research } = repos(t);
	const result = lintDelegationBrief({ task: "按另一仓库的规格实现", allowNonGit: true, files: [join(research, "spec.md")] }, main);
	assert.ok(
		result.warnings.some((w) => /另一个 git 仓库/.test(w.message)),
		`应提示跨仓证据：${JSON.stringify(result.warnings)}`,
	);
	// 反向：本仓内的证据不该触发这条（否则警告退化成噪音）
	const local = lintDelegationBrief({ task: "改 a.txt", allowNonGit: true, files: ["a.txt"] }, main);
	assert.ok(!local.warnings.some((w) => /另一个 git 仓库/.test(w.message)));
});
