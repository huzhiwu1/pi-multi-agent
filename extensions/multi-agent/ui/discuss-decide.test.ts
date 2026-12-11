import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExtensionState } from "../app/state.js";
import type { CheckedAgentsConfig } from "../core/agents-config.js";
import type { RunResult } from "../core/types.js";
import { registerDiscussTools, requireDiscussEnabled, resolveDiscussEntry } from "./discuss-decide.js";
import { runDiscussion } from "../run/discussion.js";

/**
 * 入口用例锁两件事：默认关（没配置就拒绝，且写明怎么开），以及参与者模型必须两两不同。
 * 裁决工具的"拒绝并回显"也在这里验：主 agent 看到的文字是它纠正裁决的唯一依据。
 */
const request = {
	problem: "侧边栏等待回复要不要引入状态机？",
	options: ["引入状态机", "沿用轮询+超时"],
	criteria: ["不破坏现有 WS 契约"],
	mustAnswer: ["回滚成本？"],
	participants: [{ profile: "codex" }, { profile: "qoder" }],
	evidence: [{ id: "e1", ref: "src/sidebar.ts:12" }],
};

function enabledConfig(models: Record<string, string>): CheckedAgentsConfig {
	const profiles = Object.fromEntries(
		Object.entries(models).map(([name, model]) => [name, { agent: name === "codex" ? "codex" : "qoder", model }]),
	);
	return { profiles, discuss: { enabled: true } } as CheckedAgentsConfig;
}

function captureTools(runsDir: string) {
	const state = createExtensionState(undefined, { runsDir });
	const tools: { name: string; execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; isError?: boolean }> }[] = [];
	const runBatchCalls: unknown[] = [];
	const runBatch = async (options: unknown): Promise<RunResult[]> => {
		runBatchCalls.push(options);
		return [];
	};
	// 测试替身只需要 registerTool：把最小假对象转成 ExtensionAPI，避免为一个方法造出整套接口。
	registerDiscussTools({ registerTool: (tool: (typeof tools)[number]) => tools.push(tool) } as never, state, runBatch as never);
	const tool = (name: string) => tools.find((entry) => entry.name === name);
	return { tool, runBatchCalls, state };
}

test("默认关：没有 discuss.enabled 时入口拒绝，写明开启方式，且不发生任何派发", async (t) => {
	const runsDir = mkdtempSync(join(tmpdir(), "discuss-entry-"));
	t.after(() => rmSync(runsDir, { recursive: true, force: true }));
	const refusal = requireDiscussEnabled({});
	assert.match(refusal ?? "", /默认关闭/);
	assert.match(refusal ?? "", /"discuss":\{"enabled":true\}/);
	assert.match(refusal ?? "", /agents\.json/);
	assert.equal(requireDiscussEnabled({ discuss: { enabled: true } }), undefined);
	const { tool, runBatchCalls } = captureTools(runsDir);
	const started = await tool("discuss")!.execute("call-1", request, undefined, undefined, { cwd: runsDir });
	assert.equal(started.isError, true);
	assert.match(started.content[0].text, /默认关闭/);
	assert.equal(runBatchCalls.length, 0, "没开启就没有派发");
});

test("入口校验：模型两两不同才放行，同模型时列出本机已配置模型的 profile", () => {
	const sameModel = resolveDiscussEntry(request, enabledConfig({ codex: "model-a", qoder: "model-a" }));
	if (sameModel.ok) assert.fail("同模型必须被拒绝");
	assert.match(sameModel.error, /不同模型/);
	assert.match(sameModel.error, /codex=model-a、qoder=model-a/);
	const resolved = resolveDiscussEntry(request, enabledConfig({ codex: "model-a", qoder: "model-b" }));
	if (!resolved.ok) assert.fail(resolved.error);
	assert.deepEqual(
		resolved.participants.map((entry) => [entry.profile, entry.model, entry.lens]),
		[
			["codex", "model-a", "implementer"],
			["qoder", "model-b", "reviewer"],
		],
	);
	const noModel = resolveDiscussEntry(request, { profiles: { codex: { agent: "codex" } }, discuss: { enabled: true } });
	if (noModel.ok) assert.fail("没有 model 的 profile 必须被拒绝");
	assert.match(noModel.error, /没有配置 model/);
});

test("discuss_decide 工具：校验不过时回显可用 evidenceId 与未收录的反对点，讨论保持待裁决", async (t) => {
	const runsDir = mkdtempSync(join(tmpdir(), "discuss-decide-"));
	t.after(() => rmSync(runsDir, { recursive: true, force: true }));
	const { tool } = captureTools(runsDir);
	const run = await runDiscussion({
		runsDir,
		agenda: { problem: request.problem, options: request.options, criteria: request.criteria, mustAnswer: request.mustAnswer },
		participants: [
			{ profile: "codex", model: "model-a", lens: "implementer" },
			{ profile: "qoder", model: "model-b", lens: "reviewer" },
		],
		evidence: request.evidence,
		limits: { maxRounds: 1 },
		dispatch: async (asked) => ({
			agentId: asked.participant.profile,
			round: asked.round,
			claim: asked.participant.profile === "qoder" ? "沿用轮询+超时" : "引入状态机",
			evidence: ["e1"],
			risks: [],
			verdict: asked.participant.profile === "qoder" ? "disagree" : "agree",
			confidence: 0.7,
			answered: [{ qid: "q1", answer: "低" }],
		}),
	});
	const bad = {
		run_id: run.runId,
		decision: "引入状态机",
		rationale: [{ text: "依据", evidence_id: "e9" }],
		disagreements: [],
		flip_conditions: ["出现新证据"],
	};
	const rejected = await tool("discuss_decide")!.execute("call-2", bad, undefined, undefined, { cwd: runsDir });
	assert.equal(rejected.isError, true);
	assert.match(rejected.content[0].text, /可用 evidenceId：e1/);
	assert.match(rejected.content[0].text, /尚未收录的反对点：\n- qoder：沿用轮询\+超时/);
	assert.match(rejected.content[0].text, /awaiting-decision/);
});

test("Pi 裁决后必须关掉登记的问题（markAnswered 按 questionId 匹配，不是 runId）", async () => {
	const { mkdtempSync, existsSync, readFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const runsDir = mkdtempSync(join(tmpdir(), "decide-close-"));
	try {
		const { createQuestions } = await import("./questions.js");
		const questions = createQuestions(runsDir);
		// 造一条待裁决问题（真实形状：questionId 与 runId 不同）
		const runId = "abcd1234";
		const { mkdirSync, writeFileSync } = await import("node:fs");
		mkdirSync(join(runsDir, runId, "discussion"), { recursive: true });
		writeFileSync(join(runsDir, runId, "discussion", "manifest.json"), JSON.stringify({ state: "awaiting-decision" }));
		writeFileSync(
			join(runsDir, runId, "questions.json"),
			// 真实格式是 { schemaVersion, runId, questions: [...] }
			JSON.stringify({
				schemaVersion: 1,
				runId,
				questions: [
					{
						questionId: "d-fff",
						runId,
						kind: "decision",
						state: "open",
						question: "选一个",
						discussionDir: join(runsDir, runId, "discussion"),
						createdAt: Date.now(),
						expiresAt: Date.now() + 60_000,
					},
				],
			}),
		);
		const hit = questions.open().find((question) => question.runId === runId);
		assert.ok(hit, "要能按 runId 定位");
		questions.markAnswered(hit.questionId, "已由 Pi 裁决：X");
		const file = JSON.parse(readFileSync(join(runsDir, runId, "questions.json"), "utf8"));
		const list = Array.isArray(file) ? file : file.questions;
		assert.equal(list[0].state, "answered", "磁盘上必须变成 answered，否则页脚一直挂着");
		assert.ok(existsSync(join(runsDir, runId, "questions.json")));
	} finally {
		rmSync(runsDir, { recursive: true, force: true });
	}
});
