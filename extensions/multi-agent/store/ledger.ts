import { basename, dirname, join, resolve } from "node:path";
import { AGENT_DIR, LEDGER_MAX_LINES } from "../core/config.js";
import { slug } from "../core/shell.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { RunResult } from "../core/types.js";
import { MEMORY_CONTEXT_CHARS } from "./memory.js";
import type { FileMemory } from "./memory.js";

export function ledgerPath(cwd: string): string {
	return join(AGENT_DIR, "ledger", `${slug(basename(resolve(cwd)))}.md`);
}

export function readLedger(cwd: string, maxLines = 30, memory?: FileMemory, runId?: string): string {
	if (memory) {
		const recalled = memory.recall(cwd, { runId });
		if (recalled) return recalled;
		const scoped = memory.legacy(cwd);
		if (scoped)
			return `### legacy 台账（本仓库历史摘要，记忆索引不可用或已失效，未经当前核验）\n${scoped}`.slice(0, MEMORY_CONTEXT_CHARS);
		// Old basename-only files carry no evidence of repository identity; never mix their contents silently.
		return readLedger(cwd, maxLines)
			? `### legacy 台账（仓库归属未核验，内容未自动注入）\n路径：${ledgerPath(cwd)}`.slice(0, MEMORY_CONTEXT_CHARS)
			: "";
	}
	try {
		const lines = readFileSync(ledgerPath(cwd), "utf8").trimEnd().split("\n");
		const tail = lines.slice(-maxLines).join("\n").trim();
		return tail ? `### 跨 run 台账（同仓库历史派发的结论，先信这个再自己探索）\n${tail}` : "";
	} catch {
		return "";
	}
}

export function appendLedger(cwd: string, r: RunResult, memory?: FileMemory): void | Promise<void> {
	if (memory) {
		// 两处台账共用同一个条目对象：legacyEntry 里读的是当前时钟，
		// 分两次构造会在跨分钟时让 markdown 与 memory 显示不同时间（排查时会以为是两条记录）。
		const entry = legacyEntry(r);
		appendLedgerEntry(cwd, entry);
		return memory.record(cwd, r, entry).then(() => {});
	}
	if (r.status !== "completed" || !r.structured) return;
	appendLedgerEntry(cwd, legacyEntry(r));
}

/** 兼容台账的写入本体：与 memory 双写共用同一条已渲染的文本。 */
function appendLedgerEntry(cwd: string, line: string): void {
	const p = ledgerPath(cwd);
	try {
		mkdirSync(dirname(p), { recursive: true });
		let body = "";
		try {
			body = readFileSync(p, "utf8");
		} catch {
			/* 新建 */
		}
		const lines = [...body.trimEnd().split("\n").filter(Boolean), ...line.split("\n")].slice(-LEDGER_MAX_LINES);
		writeFileSync(p, `${lines.join("\n")}\n`);
	} catch {
		/* 台账写失败不影响派发 */
	}
}

function legacyEntry(r: RunResult): string {
	if (r.status !== "completed" || !r.structured) return "";
	return [
		`- ${new Date().toISOString().slice(0, 16)} \`${r.name}\` ${r.agent ?? "codex"} ${(r.durationMs / 1000).toFixed(0)}s：${(r.structured.summary ?? "").replace(/\s+/g, " ").slice(0, 220)}`,
		// 改动清单用并集：实际改动优先（散文答复没有 structured.changedFiles，用自报会丢掉整行）
		(() => {
			const paths = [
				...new Set([...(r.validation?.actualFiles ?? []), ...(r.structured?.changedFiles ?? []).map((file) => file.path)]),
			];
			return paths.length ? `  改动：${paths.slice(0, 8).join(", ")}` : "";
		})(),
		r.structured.tests ? `  验证：${r.structured.tests.replace(/\s+/g, " ").slice(0, 160)}` : "",
	]
		.filter(Boolean)
		.join("\n");
}
