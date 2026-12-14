import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadRoles, parseRoleFile, resolveDelegationRole } from "./role-loader.js";
import { compileBriefing } from "../ui/brief.js";
import { readReceipt } from "../store/receipt.js";
import { createExtensionState } from "../app/state.js";
import { createOrchestrator } from "../run/orchestrator.js";

const reviewerRole = `---
name: fixture-reviewer
description: "Review a focused change"
sandbox: read
profile: codex
skills:
  - local/review
---
Assess correctness and identify regressions.
`;

function roleDirectories(context: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-role-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	const agentDir = join(cwd, "agent");
	mkdirSync(join(cwd, "roles"));
	mkdirSync(join(agentDir, "roles"), { recursive: true });
	return { cwd, agentDir };
}

test("role loader reads repository and user frontmatter with profile and skills", (context) => {
	const { cwd, agentDir } = roleDirectories(context);
	writeFileSync(join(cwd, "roles", "reviewer.md"), reviewerRole);
	writeFileSync(join(agentDir, "roles", "auditor.md"), reviewerRole.replace("fixture-reviewer", "fixture-auditor"));
	const roles = loadRoles(cwd, agentDir);
	const reviewer = roles.find((role) => role.name === "fixture-reviewer");
	assert.ok(reviewer);
	assert.equal(reviewer.description, "Review a focused change");
	assert.equal(reviewer.profile, "codex");
	assert.equal(reviewer.defaultSandbox, "read");
	assert.deepEqual(reviewer.allowedSkills, ["local/review"]);
	assert.ok(roles.some((role) => role.name === "fixture-auditor"));
	const legacy = "## 3 约束\n- only /tmp/example\n- then check\n\n## 7 报告格式";
	const compiled = compileBriefing(legacy, reviewer);
	assert.equal(compiled.brief.split(legacy).length, 2);
	assert.match(compiled.brief, /Assess correctness and identify regressions\./);
	assert.match(compiled.brief, /## skills\n- local\/review/);
	assert.notEqual(compiled.promptHash, compileBriefing(legacy).promptHash);
});

test("role loader accepts the repository's existing role frontmatter", () => {
	const source = resolve("extensions/multi-agent/roles/worker.md");
	const role = parseRoleFile(readFileSync(source, "utf8"), source);
	assert.equal(role.name, "worker");
	assert.equal(role.defaultSandbox, "workspace");
	assert.deepEqual(role.allowedSkills, []);
	assert.equal(role.responsibilities.length, 2);
	assert.equal(role.forbiddenActions.length, 1);
});

test("role loader reports missing frontmatter, unknown names, and ambiguous names", (context) => {
	const { cwd } = roleDirectories(context);
	const roleDir = join(cwd, "roles");
	assert.throws(() => parseRoleFile("Instructions only.", "broken.md"), /broken\.md: missing role frontmatter/);
	writeFileSync(join(roleDir, "first.md"), reviewerRole);
	assert.throws(
		() => resolveDelegationRole(cwd, "missing", "read"),
		/Unknown explicit role: missing\. Available roles: .*fixture-reviewer/,
	);
	writeFileSync(join(roleDir, "second.md"), reviewerRole);
	assert.throws(() => resolveDelegationRole(cwd, "fixture-reviewer", "read"), /Ambiguous role: fixture-reviewer/);
});

test("orchestrator rejects a role that widens the task sandbox before starting an agent", async (context) => {
	const { cwd } = roleDirectories(context);
	writeFileSync(join(cwd, "roles", "reviewer.md"), reviewerRole.replace("sandbox: read", "sandbox: workspace"));
	const { runBatch } = createOrchestrator(createExtensionState().board);
	const results = await runBatch({ task: { task: "Review local source", role: "fixture-reviewer", sandbox: "read" }, baseCwd: cwd });
	assert.equal(results[0].status, "skipped");
	assert.match(results[0].error ?? "", /widens sandbox from read to workspace/);
	assert.match(readReceipt(results[0].runDir)?.reason ?? "", /widens sandbox from read to workspace/);
});

/**
 * 角色 frontmatter 的 model / thinking / tools（2026-12-14，靠近上游 `.pi/agents/*.md`）。
 *
 * 背景：`RoleDefinition` 早就有 `defaultModel`/`defaultEffort` 字段，但解析器从来不读 frontmatter，
 * 于是"这个角色适合用哪个模型"只能靠 profile 猜。顺带支持上游目录：同一份角色文件两边都能用。
 */
test("解析 model / thinking / tools 三个字段", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "role-model-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "roles"));
	writeFileSync(
		join(dir, "roles", "reviewer.md"),
		"---\nname: deep-reviewer\ndescription: 严格评审\nsandbox: read\nstance: reviewer\nmodel: gpt-6.2-sol\nthinking: high\ntools:\n  - Read\n  - Grep\n---\n\n只读评审。\n",
	);
	const role = loadRoles(dir).find((entry) => entry.name === "deep-reviewer");
	assert.equal(role?.defaultModel, "gpt-6.2-sol");
	assert.equal(role?.defaultEffort, "high");
	assert.deepEqual(role?.allowedTools, ["Read", "Grep"]);
});

test("上游格式 .pi/agents/*.md：缺 sandbox 也能读，默认 workspace", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "role-upstream-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
	writeFileSync(
		join(dir, ".pi", "agents", "auditor.md"),
		"---\nname: auditor\ndescription: 审计\nmodel: gpt-6.3-astra\ntools: [Read]\n---\n\n审计。\n",
	);
	const role = loadRoles(dir).find((entry) => entry.name === "auditor");
	assert.equal(role?.defaultSandbox, "workspace", "上游文件没有 sandbox：缺省 workspace，而不是拒绝");
	assert.equal(role?.defaultModel, "gpt-6.3-astra");
	// 反向断言：**我们自己的** roles/ 目录缺 sandbox 仍然报错（不能借兼容把契约放宽）
	mkdirSync(join(dir, "roles"));
	writeFileSync(join(dir, "roles", "bad.md"), "---\nname: bad\ndescription: 缺 sandbox\n---\n");
	assert.throws(() => loadRoles(dir), /requires name, description and sandbox/);
});

test("真上游文件（逐字引用）也能读：minimal.md 无 name，auditor.md 是 CSV tools", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "role-verbatim-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
	// 逐字来自 /tmp/pi-subagents/test/fixtures/.pi/agents/minimal.md（只有 description）
	writeFileSync(
		join(dir, ".pi", "agents", "minimal.md"),
		'---\ndescription: "Minimal agent — only description and body."\n---\nA minimal agent.\n',
	);
	// 逐字来自上游 README 的 `.pi/agents/auditor.md` 示例
	writeFileSync(
		join(dir, ".pi", "agents", "auditor.md"),
		"---\ncolor: red\ndescription: Security Code Reviewer\ntools: read, grep, find, bash\nmodel: anthropic/claude-opus-4-6\nthinking: high\nmax_turns: 30\n---\n\nYou are a security auditor.\n",
	);
	const roles = loadRoles(dir);
	const minimal = roles.find((entry) => entry.name === "minimal");
	assert.ok(minimal, "name 必须从文件名推导（上游惯例）");
	assert.equal(minimal?.defaultSandbox, "workspace");
	const auditor = roles.find((entry) => entry.name === "auditor");
	assert.deepEqual(auditor?.allowedTools, ["read", "grep", "find", "bash"], "CSV 形式的 tools 必须拆开");
	assert.equal(auditor?.defaultEffort, "high");
	assert.equal(auditor?.defaultModel, "anthropic/claude-opus-4-6");
});
