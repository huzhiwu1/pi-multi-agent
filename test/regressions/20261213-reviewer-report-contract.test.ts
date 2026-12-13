/**
 * 回归（I-080）：只读评审/侦察任务不该被「通用报告形状」判死，但**安全边界一点不许松**。
 *
 * 现场：两轮只读评审（`mxlq00o0`、`mxlrlr53`）报告正文完整（四问全答），却因
 * `missing-field: blocker/nextStep` + `changed-files-mismatch` 判 failed——评审结论要靠翻
 * `report.json` 才看得到。根因：只读 + 指定角色的任务被套上了为"派发实现类"设计的 AgentReport 必填契约。
 *
 * 锁住的契约：
 * 1. 只读 + 角色 → 散文/缺字段都算合法交付（不再是 failed）；
 * 2. 反向：**写任务**缺字段照旧判 failed（放宽只针对只读评审，不许变成"契约整体关掉"）；
 * 3. 反向：只读任务一旦自报改了文件，`read-only-changed` 照旧硬失败——拆函数时最容易漏掉的就是这条。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureWorkspace, validateReport, type ValidationContext } from "../../extensions/multi-agent/run/validation.js";

/** 真 git 仓库：非仓库会走 diff-unavailable（fail-closed），那是另一条判据。 */
function repo(context: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "reviewer-contract-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q"], { cwd: dir });
	spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base"], {
		cwd: dir,
	});
	return dir;
}

function contextFor(cwd: string, spec: Record<string, unknown>, withChanges = false): ValidationContext {
	const baseline = captureWorkspace(cwd);
	if (withChanges) {
		mkdirSync(join(cwd, "out"), { recursive: true });
		writeFileSync(join(cwd, "out", "note.md"), "x\n");
	}
	return { spec: spec as never, cwd, baseline };
}

const reviewEnvelope = JSON.stringify({
	status: "completed",
	summary: "四问均有结论",
	report: "## 结论\n两项都该做，但有五处需要改。",
});

test("只读 + 角色：缺 blocker/nextStep 的评审报告不再判 failed（I-080 现场就是这条）", (t) => {
	const cwd = repo(t);
	const { validation } = validateReport(reviewEnvelope, contextFor(cwd, { agent: "qoder", sandbox: "read", role: "reviewer" }));
	assert.deepEqual(validation.errors, [], `评审报告的字段不该被通用契约卡住，实际：${JSON.stringify(validation.errors)}`);
	assert.equal(validation.ok, true);
});

test("只读 + 角色：散文结论同样合法（评审常常只回一段话）", (t) => {
	const cwd = repo(t);
	const { validation, report } = validateReport(
		"结论：方案 A 可行；风险在合并门。\n建议先做来源标记。",
		contextFor(cwd, { agent: "codex", sandbox: "read", role: "recon" }),
	);
	assert.deepEqual(validation.errors, [], `散文结论不该被判 invalid-json，实际：${JSON.stringify(validation.errors)}`);
	assert.equal(validation.ok, true);
	assert.equal(report?.status, "completed", "散文兜底仍要能解析出结论，供展示与提问用");
});

/**
 * 反向断言（B4 去硬 schema 之后仍然成立的那条）：**形状不再是门槛，但"改了不报"仍然是硬失败**。
 *
 * 旧写法锁的是"写任务缺 fields 判 failed"——那是形状门槛，B4 已按用户裁决去掉。
 * 换成更本质的反向：写任务的 `changedFiles` 与盘上实际改动对不上 → 仍然 failed
 * （结构化报告才有这份自报；散文兜底跳过，见 validation.ts 的按来源分流）。
 */
test("反向：写任务「改了不报」仍然判 failed（去 schema ≠ 去掉诚实性判据）", (t) => {
	const cwd = repo(t);
	const declared = JSON.stringify({
		status: "completed",
		summary: "改了一半",
		report: "…",
		changedFiles: [{ path: "out/other.md", summary: "只报了一个" }],
	});
	const { validation } = validateReport(declared, contextFor(cwd, { agent: "qoder", sandbox: "workspace", role: "worker" }, true));
	assert.equal(validation.ok, false, "结构化报告漏报实际改动必须仍然失败");
	assert.ok(
		validation.errors.some((error) => error.code === "changed-files-mismatch"),
		`要报 changed-files-mismatch，实际：${JSON.stringify(validation.errors)}`,
	);
});

test("反向：只读评审一旦自报改了文件，read-only-changed 照旧硬失败（拆函数最容易漏的安全边界）", (t) => {
	const cwd = repo(t);
	const wrote = JSON.stringify({
		status: "completed",
		summary: "顺手改了一行",
		report: "…",
		// v2 形状（`submit_report` 实际产出的就是对象数组）：字符串数组会被 schema 丢掉，
		// 那样就退化成"未自报 → 并发外部改动"，测不到 read-only-changed。
		changedFiles: [{ path: "out/note.md", summary: "顺手改了一行" }],
	});
	const { validation } = validateReport(wrote, contextFor(cwd, { agent: "qoder", sandbox: "read", role: "reviewer" }, true));
	assert.equal(validation.ok, false, "只读任务的写操作必须仍然失败");
	assert.ok(
		validation.errors.some((error) => error.code === "read-only-changed"),
		`只读边界必须保留，实际：${JSON.stringify(validation.errors)}`,
	);
});
