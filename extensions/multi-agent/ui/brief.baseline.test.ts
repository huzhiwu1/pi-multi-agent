import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskSpec } from "../core/types.js";
import { buildBriefing, compileBriefing } from "./brief.js";

/**
 * brief 的 byte-for-byte 基线（ADR-013）。
 *
 * 为什么需要它：M2.7 要把 brief 改成五层编译，`buildBriefing` 同时承载
 * 验收契约、白名单、结构化回传要求——顺手迁移很容易悄悄改掉其中一段，
 * 而这类改动在派发时才暴露（模型收不到验收要求 → 回 blocked 或返工）。
 *
 * 所以先把**当前输出的指纹**钉住：谁动了 brief 结构，这条测试先红。
 * 归一化：把临时 cwd 替换成 <CWD>，否则每次 mkdtemp 都会变。
 */
// 2026-12-09 有意变更：brief 尾部「最后一条消息」JSON 契约对**所有** agent 追加（原来只有 codex，导致 qoder 侧判定标准不同）
// 2026-12-10 变更：第 7.1 节的分叉指令改为「先自己查 → 向 Pi 追问（会立刻续跑）→ 才留给人」，
// 并明确"信息不全不等于任务失败"。这是有意的契约变更，指纹随之更新。
// 2026-12-10 二次变更：§3 增加「跨仓库/镜像同步属于批次收尾，不是单任务义务」（ISSUES 2026-12-10 条目）。
// 2026-12-10 三次变更：§6 增加「仓库外条目已内联，读不到就用摘录、不许因此停工」（qoder 审批限制）。
// 变更记录（B4 去硬 schema，2026-12-13）：第 7.1 节的报告要求从"必须交 JSON"改成"建议交 +
// 「要人决策/未完成必须用 submit_report 声明 blocked/partial」是硬要求"。基线随之更新。
const BASELINE_SHA256 = "a15c3f2c49eba00ab3ec1be076f3fccbd12f22c6b3f289dc0156bb4dc1192411";

function git(cwd: string, args: string[]) {
	execFileSync("git", args, {
		cwd,
		stdio: "pipe",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "baseline",
			GIT_AUTHOR_EMAIL: "baseline@example.invalid",
			GIT_COMMITTER_NAME: "baseline",
			GIT_COMMITTER_EMAIL: "baseline@example.invalid",
			GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
			GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
		},
	});
}

function makeRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "pma-brief-baseline-"));
	git(dir, ["init", "-q", "-b", "main"]);
	writeFileSync(join(dir, "a.txt"), "hello\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-qm", "init"]);
	return dir;
}

const SPEC: TaskSpec = {
	name: "baseline",
	task: "把 a.txt 里的 hello 改成 world",
	files: ["a.txt"],
	creates: ["b.txt"],
	verify: 'node -e "process.exit(0)"',
	sandbox: "workspace",
};

function normalize(text: string, cwd: string): string {
	return text.split(cwd).join("<CWD>").split(cwd.replace(/\/$/, "")).join("<CWD>");
}

test("brief 基线：同一输入两次输出一致（无时间戳/随机内容）", (context) => {
	const dir = makeRepo();
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const a = normalize(buildBriefing(SPEC, dir), dir);
	const b = normalize(buildBriefing(SPEC, dir), dir);
	assert.equal(a, b);
});

test("brief 基线：指纹与登记值一致（改结构必须先更新本测试）", (context) => {
	const dir = makeRepo();
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const text = normalize(buildBriefing(SPEC, dir), dir);
	const sha = createHash("sha256").update(text).digest("hex");
	assert.equal(sha, BASELINE_SHA256, `brief 结构变了。确认这是有意的之后，把 BASELINE_SHA256 改成 ${sha}`);
});

test("brief 基线：四个必需段落都在", (context) => {
	const dir = makeRepo();
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const text = buildBriefing(SPEC, dir);
	for (const marker of ["## 1 目标", "## 2 验收标准", "## 3 约束", "## 4 工作区事实", "## 6 文件", "## 7 报告格式", "a.txt", "b.txt"]) {
		assert.ok(text.includes(marker), `brief 里缺少 ${marker}`);
	}
});
test("compiled dispatch brief without a role retains every legacy byte and produces a canonical hash", (context) => {
	const dir = makeRepo();
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const legacy = buildBriefing(SPEC, dir);
	const compiled = compileBriefing(legacy);
	assert.equal(compiled.brief, legacy);
	assert.equal(createHash("sha256").update(normalize(compiled.brief, dir)).digest("hex"), BASELINE_SHA256);
	assert.match(compiled.promptHash, /^[a-f0-9]{64}$/);
	assert.notEqual(compiled.promptHash, compileBriefing(`${legacy}\nNew task contract.`).promptHash);
});
