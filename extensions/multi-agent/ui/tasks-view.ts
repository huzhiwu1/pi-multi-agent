/**
 * `/codex tasks` —— 任务看板：把 DAG 批次的任务列表摊开给人（也顺手给模型一个文本入口）。
 *
 * 为什么做这个（对标 Claude Code agent teams 的 Ctrl+T 任务列表 + 我们的 I-040）：
 * 多任务并行时，"谁在跑、谁被依赖卡住、谁失败了"目前只能靠 board 的一行动态 + 回执去猜。
 * 任务状态本身**已经在磁盘上**（`<runs>/batch-<id>/dag.json`：id / needs / status / runId），
 * 缺的只是一个把状态渲染成人能扫一眼的形状；再顺手补上"没有依赖时也能看懂"的说明。
 *
 * 边界：只读；找不到批次就直说，不去猜"大概在跑什么"。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "../core/config.js";

type DagNode = { id?: string; needs?: string[]; status?: string; runId?: string; reportRef?: string };
type DagManifest = { batchId?: string; baseCommit?: string; nodes?: DagNode[] };

const ICONS: Record<string, string> = {
	pending: "·",
	running: "▶",
	accepted: "✓",
	completed: "✓",
	// ◐ 与 board.ts 的 awaiting 行同符号：语义是"停下来等人回答"，不是失败也不是部分完成。
	awaiting: "◐",
	failed: "✗",
	blocked: "⊘",
	skipped: "⤼",
};

/** 读最近的批次清单；`latest` 之外也可按 batch id 前缀定位。 */
export function readDagManifest(ref?: string, runsDir = RUNS_DIR): { manifest?: DagManifest; batch?: string; error?: string } {
	let entries: string[];
	try {
		entries = readdirSync(runsDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && entry.name.startsWith("batch-"))
			.map((entry) => entry.name)
			.sort()
			.reverse();
	} catch {
		return { error: "读不到 runs 目录" };
	}
	if (!entries.length) return { error: "还没有 DAG 批次（只有带 needs 的 tasks 才会生成 dag.json）" };
	const hit = ref ? entries.find((entry) => entry.includes(ref)) : entries[0];
	if (!hit) return { error: `没找到批次${ref ? `（${ref}）` : ""}` };
	try {
		return { manifest: JSON.parse(readFileSync(join(runsDir, hit, "dag.json"), "utf8")) as DagManifest, batch: hit };
	} catch (error) {
		return { error: `dag.json 读不出来：${error instanceof Error ? error.message : String(error)}` };
	}
}

/** 把清单渲染成"能扫一眼"的几行：状态图标 + id + 依赖 + 产物指针。 */
export function renderTaskBoard(manifest: DagManifest): string[] {
	const nodes = manifest.nodes ?? [];
	if (!nodes.length) return ["（这批任务清单是空的）"];
	const lines = [`批次 ${manifest.batchId ?? "?"}${manifest.baseCommit ? ` @ ${manifest.baseCommit.slice(0, 8)}` : ""}`];
	const ids = new Set(nodes.map((node) => node.id));
	for (const node of nodes) {
		const status = node.status ?? "pending";
		const icon = ICONS[status] ?? "·";
		// 依赖写成"谁还没完成"，而不是干巴巴的 id 列表：读的人关心的是"卡在谁身上"。
		const waiting = (node.needs ?? []).filter((need) => {
			const upstream = nodes.find((candidate) => candidate.id === need);
			return upstream && !["accepted", "completed", "skipped"].includes(upstream.status ?? "pending");
		});
		const blocked = status === "pending" && waiting.length > 0;
		const suffix = [
			blocked ? `等 ${waiting.join("、")}` : "",
			node.runId ? `run ${node.runId}` : "",
			node.reportRef ? `report ${node.reportRef.split("/").slice(-1)[0]}` : "",
		].filter(Boolean);
		lines.push(`  ${icon} ${node.id ?? "?"}${suffix.length ? ` — ${suffix.join(" · ")}` : ""}`);
	}
	// 未知依赖是配置错误，不是"没写"——必须说出来，否则依赖永不放行也没人知道。
	const dangling = nodes.flatMap((node) => (node.needs ?? []).filter((need) => !ids.has(need)));
	if (dangling.length) lines.push(`  ⚠ 依赖里出现了不存在的任务：${[...new Set(dangling)].join("、")}`);
	return lines;
}

/** 给人/给模型的一句话摘要：几条在跑、几条等回答、几条被卡、几条失败。 */
export function summarizeTaskBoard(manifest: DagManifest): string {
	const nodes = manifest.nodes ?? [];
	if (!nodes.length) return "空批次";
	const count = (wanted: string[]) => nodes.filter((node) => wanted.includes(node.status ?? "pending")).length;
	const running = count(["running"]);
	const accepted = count(["accepted", "completed"]);
	const awaiting = count(["awaiting"]);
	const failed = count(["failed"]);
	const blocked =
		nodes.filter((node) => existsSync(node.reportRef ?? "") === false && node.status === "blocked").length + count(["blocked"]);
	const parts = [
		`共 ${nodes.length}`,
		`✓${accepted}`,
		running ? `▶${running}` : "",
		awaiting ? `◐${awaiting}` : "",
		failed ? `✗${failed}` : "",
		blocked ? `⊘${blocked}` : "",
	];
	return parts.filter(Boolean).join(" · ");
}
