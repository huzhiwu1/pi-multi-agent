import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readDagManifest, renderTaskBoard, summarizeTaskBoard } from "./tasks-view.js";

/**
 * 对标 Claude Code agent teams 的"共享任务列表"：任务状态早在 dag.json 里，缺的是能扫一眼的形状。
 * 三条要锁住：依赖未完成要显示"等谁"（而不是干巴巴 id）、不存在的依赖要报错、找不到批次不瞎猜。
 */
const manifest = {
	batchId: "batch-1",
	baseCommit: "abcdef123456",
	nodes: [
		{ id: "api", needs: [], status: "accepted", runId: "run-api" },
		{ id: "web", needs: ["api"], status: "running", runId: "run-web" },
		{ id: "e2e", needs: ["web"], status: "pending" },
	],
};

test("看板显示状态图标、已经跑起来的 run、以及还没放行的依赖", () => {
	const lines = renderTaskBoard(manifest).join("\n");
	assert.match(lines, /批次 batch-1 @ abcdef12/);
	assert.match(lines, /✓ api — run run-api/);
	assert.match(lines, /▶ web — run run-web/);
	assert.match(lines, /· e2e — 等 web/, "被依赖卡住时要写清等谁");
});

test("依赖里出现不存在的任务 → 明说（否则永不放行也没人知道）", () => {
	const lines = renderTaskBoard({ batchId: "b", nodes: [{ id: "a", needs: ["ghost"], status: "pending" }] }).join("\n");
	assert.match(lines, /不存在的任务：ghost/);
});

test("摘要给出 共N / 完成 / 运行 / 失败", () => {
	const summary = summarizeTaskBoard({ nodes: [{ status: "accepted" }, { status: "failed" }] });
	assert.match(summary, /共 2/);
	assert.match(summary, /✓1/);
	assert.match(summary, /✗1/);
});

test("awaiting 状态：看板行用 ◐ 图标，摘要单独计数且不算失败", () => {
	const lines = renderTaskBoard({ nodes: [{ id: "design", status: "awaiting", runId: "run-design" }] }).join("\n");
	assert.match(lines, /◐ design — run run-design/);
	const summary = summarizeTaskBoard({ nodes: [{ status: "awaiting" }, { status: "failed" }] });
	assert.match(summary, /◐1/, "等回答要有自己的计数");
	assert.match(summary, /✗1/);
	// 反向断言：没有 awaiting 节点时摘要不出现 ◐（输出与加计数前一致）
	assert.ok(!summarizeTaskBoard({ nodes: [{ status: "failed" }] }).includes("◐"));
});

test("找不到批次时直说，不猜", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tasks-view-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.match(readDagManifest(undefined, dir).error ?? "", /还没有 DAG 批次/);
	mkdirSync(join(dir, "batch-9"));
	writeFileSync(join(dir, "batch-9", "dag.json"), JSON.stringify(manifest));
	assert.equal(readDagManifest(undefined, dir).batch, "batch-9");
	assert.match(readDagManifest("nope", dir).error ?? "", /没找到批次/);
});
