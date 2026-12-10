/**
 * 回归：`live-dm-research` 会话提的三条（I-025 / I-029 / I-030）。
 *
 * 共同点都是**回执与简报说了假话**：报一个不存在的 patch 路径、把配置校验失败说成一行
 * 无出处的报错、声明了 `roots` 却不进 §3。三者都会让人（或 agent）按错误前提行动，
 * 所以钉的是"说出来的话必须是真的"这条契约，而不是具体措辞。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { AGENTS_FILE } from "../../extensions/multi-agent/core/config.js";
import { lintDelegateTasks } from "../../extensions/multi-agent/core/brief-lint.js";
import { buildBriefing } from "../../extensions/multi-agent/run/brief.js";
import { fmtResult, syntheticFailure } from "../../extensions/multi-agent/run/report.js";
import type { RunResult } from "../../extensions/multi-agent/core/types.js";

function workspace(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "pma-issues-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("I-030：roots 写进 brief §3，agent 不用再猜仓库外能不能写", (t) => {
	const dir = workspace(t);
	const brief = buildBriefing({ task: "把报表写到 /tmp/report.csv", roots: ["/tmp", "/var/tmp"] } as never, dir);
	assert.match(brief, /允许写到这些仓库外的根/);
	assert.match(brief, /\/tmp/);
});

test("I-029：agents.json 校验失败时，报错要带出处与处置，而不是一行孤立的键名", (t) => {
	const dir = workspace(t);
	const before = (() => {
		try {
			return readFileSync(AGENTS_FILE, "utf8");
		} catch {
			return undefined;
		}
	})();
	mkdirSync(dirname(AGENTS_FILE), { recursive: true });
	writeFileSync(AGENTS_FILE, JSON.stringify({ profiles: {}, routing: { nonsense: true } }));
	t.after(() => {
		if (before === undefined) rmSync(AGENTS_FILE, { force: true });
		else writeFileSync(AGENTS_FILE, before);
	});
	const { errors } = lintDelegateTasks([{ task: "改点东西", allowNonGit: true }], dir);
	const message = errors.join("\n");
	assert.match(message, /agents\.json 校验失败/, `要说明出处：${message}`);
	assert.match(message, /修好/, "要说明怎么处置");
	assert.match(message, /nonsense/, "要保留原始校验细节，别把键名吞掉");
});

test("I-025：回执不报不存在的 worktree/patch；没用 worktree 时说明落在主工作区", () => {
	const result: RunResult = {
		...syntheticFailure("dm-fe-impl2", "placeholder"),
		status: "completed",
		lastMessage: "{}",
		structured: { summary: "s", changedFiles: [{ path: "src/a.ts", summary: "改", lines: null }] } as never,
		commands: [],
		worktree: "/home/nobody/codex-worktrees/does-not-exist",
		patchPath: "/home/nobody/runs/does-not-exist/changes.patch",
	};
	const rendered = fmtResult(result);
	assert.doesNotMatch(rendered, /does-not-exist/, "不存在的路径不许出现在回执里");
	assert.match(rendered, /主工作区/, "没用 worktree 却改了文件，必须说清楚改在哪");
});
