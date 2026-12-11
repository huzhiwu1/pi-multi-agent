import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DISCUSSION_SCHEMA_VERSION, appendPosition, writeDiscussionManifest, type DiscussionManifest } from "../store/discussion-files.js";
import { renderDiscussion, resolveDiscussionRun } from "./discuss-view.js";

function manifest(runId: string, createdAt: number): DiscussionManifest {
	return {
		schemaVersion: DISCUSSION_SCHEMA_VERSION,
		runId,
		agenda: { problem: "是否采用后台讨论", options: ["采用", "不采用"], criteria: ["不阻塞"], mustAnswer: ["代价"] },
		factPack: { evidence: [{ id: "e1", ref: "run/discussion-job.ts:20" }] },
		participants: [
			{ profile: "codex", model: "model-a", lens: "implementer" },
			{ profile: "qoder", model: "model-b", lens: "reviewer" },
		],
		limits: { maxRounds: 1, decideDeadlineSec: 600 },
		round: 1,
		state: "awaiting-decision",
		createdAt,
		updatedAt: createdAt,
		dispatches: 2,
	};
}

test("讨论视图展示立场、依据、风险、未解析原文与逐轮转录路径", (t) => {
	const root = mkdtempSync(join(tmpdir(), "discussion-view-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const runDir = join(root, "run-one");
	const dir = join(runDir, "discussion");
	writeDiscussionManifest(dir, manifest("run-one", 100));
	appendPosition(dir, 1, {
		agentId: "codex",
		round: 1,
		claim: "采用",
		evidence: ["e1"],
		risks: ["完成通知可能丢失"],
		verdict: "agree",
		confidence: 0.8,
		answered: [{ qid: "q1", answer: "需要快照" }],
	});
	appendPosition(dir, 1, {
		agentId: "qoder",
		round: 1,
		claim: "",
		evidence: [],
		risks: [],
		verdict: "uncertain",
		confidence: 0,
		answered: [],
		status: "unparsed",
		rawText: "我支持后台，但没有按 JSON 格式回答。",
	});
	const rendered = renderDiscussion(runDir);
	assert.match(rendered, /codex · 解析状态：已解析/);
	assert.match(rendered, /立场：采用/);
	assert.match(rendered, /依据：e1/);
	assert.match(rendered, /风险：完成通知可能丢失/);
	assert.match(rendered, /qoder · 解析状态：未解析/);
	assert.match(rendered, /我支持后台，但没有按 JSON 格式回答/);
	assert.match(rendered, /r1\.jsonl/);
});

test("没有讨论时给出人话；latest 按创建时间而不是随机 runId 排序", (t) => {
	const root = mkdtempSync(join(tmpdir(), "discussion-view-empty-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	assert.match(renderDiscussion(join(root, "missing")), /还没有可查看的讨论/);
	assert.equal(resolveDiscussionRun(root), undefined);
	writeDiscussionManifest(join(root, "zzz", "discussion"), manifest("zzz", 100));
	writeDiscussionManifest(join(root, "aaa", "discussion"), manifest("aaa", 200));
	assert.equal(resolveDiscussionRun(root), join(root, "aaa"));
	assert.equal(resolveDiscussionRun(root, "zzz"), join(root, "zzz"));
});
