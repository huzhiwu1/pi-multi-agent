/**
 * 回归：qoder 读不到 cwd 之外的文件，brief 必须内联（ISSUES 2026-12-10）。
 *
 * 现场（qlchat-wxwork-tool，job `mxh5xqds-1mf`）：task 超 2000 字，主 agent 把详细 brief 放在
 * `/tmp/p1-brief.md` 并用 `files` 引用（codex 上走通过很多次）。换 qoder 后报
 * 「简报文件在工作目录之外，本会话读取它需要审批，但本会话没有审批界面」——
 * 连我们自动生成的 `codex-runs/<run>/briefing.md` 都读不到（它同样在 cwd 之外），两轮空转。
 *
 * 契约：① 对读不到 cwd 外文件的 agent（qoder 系）**一律内联 brief**；
 * ② brief §6 明确"读不到就用摘录、不许因此停工"；③ 派发前对 cwd 外 `files` 给出警告。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lintDelegationBrief } from "../../extensions/multi-agent/core/brief-lint.js";
import { buildBriefing } from "../../extensions/multi-agent/run/brief.js";

test("brief 说明：仓库外条目读不到就用摘录，不许因此停工", () => {
	const brief = buildBriefing({ task: "按 /tmp/spec.md 实现" } as never, "/tmp");
	assert.match(brief, /位于工作目录之外/);
	assert.match(brief, /直接用这里的摘录/);
	assert.match(brief, /不要重试打开原路径/);
});

test("派发前对 qoder + cwd 外绝对路径给出警告（不拦）", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "pma-qoder-brief-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "a.txt"), "x\n");
	const result = lintDelegationBrief({ task: "按 /tmp/spec.md 实现", allowNonGit: true, agent: "qoder", files: ["/tmp/spec.md"] }, cwd);
	assert.ok(
		result.warnings.some((entry) => /qoder 对 cwd 外文件需要审批/.test(entry.message)),
		`应提示 qoder 的越界读取限制：${JSON.stringify(result.warnings)}`,
	);
	// 反向：codex 不受此限，不该提示（否则警告变噪音）
	const codex = lintDelegationBrief({ task: "按 /tmp/spec.md 实现", allowNonGit: true, agent: "codex", files: ["/tmp/spec.md"] }, cwd);
	assert.ok(!codex.warnings.some((entry) => /qoder 对 cwd 外文件/.test(entry.message)));
});
