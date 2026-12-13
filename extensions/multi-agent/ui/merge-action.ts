/**
 * 合并动作的**单一实现**：斜杠命令 `/codex merge` 与工具 `codex_merge` 都走这里。
 *
 * 为什么抽出来：合并有三道门禁（状态 / 验证 / 漂移），任何一处只在一端实现都会造成
 * "人能做、模型做不到"或者两边判据不一致——插话（steer）与取消（cancel）已经各踩过一次。
 *
 * 返回结构化结果而不是直接 notify：命令端拿去 notify，工具端拿去当 tool result，
 * 判据（`status`）两条入口完全一致。
 */
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { AGENT_DIR, RUNS_DIR } from "../core/config.js";
import { readReceipt, type ReceiptEvidence } from "../store/receipt.js";
import { mergeRefusal } from "../core/merge-gate.js";
import { readMergePatchFacts } from "../bridge/git.js";
import { prepareMergeReceipt, writeMergeReceipt } from "../store/runs.js";
import { createQueueLock } from "../core/queue-lock.js";
import type { ExtensionState, MergeReceipt } from "../core/types.js";

export type MergeOutcome = { status: "merged" | "refused" | "error"; message: string };

export interface MergeUi {
	notify: (message: string, level: "info" | "warning" | "error") => void;
	setStatus?: (key: string, text: string | undefined) => void;
	statusKey: string;
	cwd?: string;
	/** run 产物根；默认取 `RUNS_DIR`。测试要能指向临时目录（否则会去翻真实的 runs）。 */
	runsDir?: string;
}

/** 支持 `--force` / `--verify <cmd>` / `--no-verify`，与命令端的语法保持一致。 */
export function parseMergeArgs(raw: string): { ref: string; force: boolean; verify: string; noVerify: boolean } {
	return {
		force: /--force(?![\w-])/.test(raw),
		noVerify: /--no-verify/.test(raw),
		verify: raw.match(/--verify\s+("[^"]+"|'[^']+'|\S+)/)?.[1]?.replace(/^["']|["']$/g, "") ?? "",
		ref: raw.replace(/--no-verify|--force(?![\w-])|--verify\s+("[^"]+"|'[^']+'|\S+)/g, "").trim(),
	};
}

export async function performMerge(raw: string, ui: MergeUi, state: Partial<ExtensionState>): Promise<MergeOutcome> {
	const { ref, force, verify: override, noVerify } = parseMergeArgs(raw);
	const say = (message: string, level: "info" | "warning" | "error") => ui.notify(message, level);

	// 合并所需的事实全部来自回执（meta 退役 C1）：补丁路径、worktree、verify、状态。
	let receipt: ReturnType<typeof readReceipt>;
	let dir = "";
	try {
		const dirs = readdirSync(ui.runsDir ?? RUNS_DIR, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort()
			.reverse();
		const hit = ref ? dirs.find((candidate) => candidate.includes(ref)) : dirs[0];
		if (!hit) return { status: "refused", message: `没找到 run${ref ? `（${ref}）` : ""}` };
		dir = join(ui.runsDir ?? RUNS_DIR, hit);
		receipt = readReceipt(dir);
		if (!receipt) return { status: "refused", message: `这次 run 还没有回执（${hit}），没有可合并的结论` };
	} catch {
		return { status: "error", message: "读不到 receipt.json" };
	}
	const evidence = receipt.evidence ?? {};
	if (!evidence.patch || !existsSync(evidence.patch))
		return { status: "refused", message: `这次运行没有补丁（${evidence.worktree ? "worktree 里没改动" : "不是 worktree 运行"}）` };

	// 门禁 1：状态（fail-closed）。外部 agent 没自报 completed 就不合并——回滚成本远高于让 agent 再来一轮。
	const refusal = mergeRefusal({
		// 门禁判的是 **agent 自报**：回执里的 reportIndex（旧包络的 status/blocker）优先，
		// 没有自报时才退回我们判的终态。
		declared: String(receipt.reportIndex?.status ?? receipt.sourceStatus ?? receipt.status ?? ""),
		runDir: dir,
		ref,
		// 回执里没有结构化报告的 blocker 时，用终态原因（它本来就是对"为什么没成"的原文归纳）。
		blocker: String(receipt.reportIndex?.blocker ?? (receipt.status === "done" ? "" : (receipt.reason ?? ""))),
		statusSource: receipt.reportIndex?.statusSource,
		force,
	});
	if (refusal) {
		say(refusal, "warning");
		return { status: "refused", message: refusal };
	}

	// 门禁 2：验证（在 worktree 里真跑）。红灯不合并，worktree 原样保留。
	const verifyCmd = noVerify ? "" : override || evidence.verify || "";
	let verifyExit: number | null = null;
	if (verifyCmd) {
		if (!evidence.worktree) return { status: "refused", message: `这次不是 worktree 运行，没法先验证；去 ${dir} 手工看` };
		ui.setStatus?.(ui.statusKey, `▶ 验证中 · ${verifyCmd}`);
		const run = spawnSync("bash", ["-lc", verifyCmd], {
			cwd: evidence.worktree!,
			encoding: "utf8",
			timeout: 600_000,
			maxBuffer: 32 * 1024 * 1024,
		});
		ui.setStatus?.(ui.statusKey, undefined);
		verifyExit = run.status;
		const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
		try {
			writeFileSync(join(dir, "verify.log"), `$ ${verifyCmd}\n${output}\n[exit ${run.status}]\n`);
		} catch {
			/* 日志写不进去不影响判定 */
		}
		if (run.status !== 0) {
			const message = `验证未通过（exit ${run.status}）→ **不合并**。\n$ ${verifyCmd}\n${output.trim().split("\n").slice(-15).join("\n")}\n\nworktree 保留：${evidence.worktree}（修好后再合并）`;
			say(message, "error");
			return { status: "refused", message };
		}
		say(`验证通过：${verifyCmd}`, "info");
	}

	return applyPatchWithLock(dir, evidence, verifyCmd, verifyExit, ui, state);
}

async function applyPatchWithLock(
	dir: string,
	evidence: ReceiptEvidence,
	verifyCmd: string,
	verifyExit: number | null,
	ui: MergeUi,
	state: Partial<ExtensionState>,
): Promise<MergeOutcome> {
	const lock = createQueueLock("merge");
	await lock.acquire({ label: "merge-" + (dir.split("/").pop() ?? "") });
	try {
		return await _applyPatch(dir, evidence, verifyCmd, verifyExit, ui, state);
	} finally {
		lock.release();
	}
}

async function _applyPatch(
	dir: string,
	evidence: ReceiptEvidence,
	verifyCmd: string,
	verifyExit: number | null,
	ui: MergeUi,
	state: Partial<ExtensionState>,
): Promise<MergeOutcome> {
	const cwd = resolve(ui.cwd ?? process.cwd(), ".");
	// 调用方已校验过"有补丁且文件存在"；这里再收窄一次是因为两个函数分开后 TS 看不到前面的前置判断。
	const patchPath = evidence.patch;
	if (!patchPath) return { status: "refused", message: "这次运行没有补丁" };
	let receipt: MergeReceipt | undefined;
	if (state.metrics && verifyCmd && verifyExit === 0) {
		try {
			receipt = prepareMergeReceipt(dir, patchPath, verifyCmd, verifyExit, () => readMergePatchFacts(evidence.worktree!, patchPath));
		} catch {
			notify(ui, "无法采集合并凭据；本次即使应用成功也不计入 merged", "warning");
		}
	}
	const applied = spawnSync("git", ["apply", "--3way", patchPath], { cwd, encoding: "utf8" });
	if (applied.status !== 0) {
		const message = `合并失败（冲突？）：\n${(applied.stderr || applied.stdout || "").slice(-600)}\nworktree 保留在 ${evidence.worktree}，可手工处理`;
		notify(ui, message, "error");
		return { status: "error", message };
	}
	if (receipt) {
		try {
			writeMergeReceipt(dir, receipt);
		} catch {
			notify(ui, "补丁已应用，但 merge.json 写入失败；不计入 merged，请人工核对，勿重复应用补丁", "warning");
		}
	}
	if (state.memory) await state.memory.merge(cwd, basename(dir), patchPath, verifyCmd, verifyExit);
	if (evidence.worktree) spawnSync("git", ["worktree", "remove", "--force", evidence.worktree], { cwd, timeout: 20_000 });
	const message = `已合并 ${patchPath}\n（worktree 已拆除；不放心就 git diff 看一眼）`;
	notify(ui, message, "info");
	return { status: "merged", message };
}

/** 模块级通知（闭包外）——与 performMerge 内的局部 say 区分命名，避免同名重载误读。 */
function notify(ui: MergeUi, message: string, level: "info" | "warning" | "error") {
	ui.notify(message, level);
}

export const MERGE_STATUS_KEY = "pi-multi-agent:merge";
/** 让工具端能复用同一组常量（避免两处各写一个 key）。 */
export const MERGE_AGENT_DIR = AGENT_DIR;
