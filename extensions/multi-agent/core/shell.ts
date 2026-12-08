import { appendFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export const weightOf = (s: string) => [...s].reduce((a, c) => a + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
export function logOnce(runDir: string, text: string): void {
	try {
		appendFileSync(join(runDir, "progress.log"), `[${new Date().toTimeString().slice(0, 8)}] ${text.replace(/\s+/g, " ").trim()}\n`);
	} catch {
		/* ignore */
	}
}
export function sh(cmd: string, args: string[], cwd: string, timeout = 6000): string {
	try {
		const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024 });
		return (r.stdout || "").trim();
	} catch {
		return "";
	}
}

export function slug(s: string, max = 24): string {
	const cleaned = s
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return (cleaned || "run").slice(0, max);
}

export function clip(s: string, max: number): string {
	const budget = Math.floor(max);
	if (!(budget > 0)) return "";
	if (weightOf(s) <= budget) return s;
	const characters = [...s];
	const markerFor = (omittedChars: number) => `\n… [truncated ${omittedChars} chars] …\n`;
	let keepBudget = budget - weightOf(markerFor(1));
	while (keepBudget >= 0) {
		const { head, tail, omittedChars } = clippedEnds(characters, keepBudget);
		const marker = markerFor(omittedChars);
		const output = head + marker + tail;
		if (weightOf(output) <= budget) return output;
		// More omitted characters can add digits; reserve their actual marker width.
		keepBudget = budget - weightOf(marker);
	}
	return "…";
}

function clippedEnds(characters: string[], budget: number): { head: string; tail: string; omittedChars: number } {
	const headBudget = Math.floor(budget * 0.7);
	let headWeight = 0;
	let headEnd = 0;
	while (headEnd < characters.length && headWeight + weightOf(characters[headEnd]) <= headBudget) {
		headWeight += weightOf(characters[headEnd++]);
	}
	let tailWeight = 0;
	let tailStart = characters.length;
	while (tailStart > headEnd && tailWeight + weightOf(characters[tailStart - 1]) <= budget - headWeight) {
		tailWeight += weightOf(characters[--tailStart]);
	}
	return {
		head: characters.slice(0, headEnd).join(""),
		tail: characters.slice(tailStart).join(""),
		omittedChars: tailStart - headEnd,
	};
}

export function dirSize(dir: string, depth = 0): number {
	if (depth > 3) return 0;
	let total = 0;
	let entries: ReturnType<typeof readdirSync>;
	try {
		entries = readdirSync(dir, { withFileTypes: true }) as any;
	} catch {
		return 0;
	}
	for (const e of entries as any[]) {
		const p = join(dir, e.name);
		try {
			if (e.isDirectory()) total += dirSize(p, depth + 1);
			else total += statSync(p).size;
		} catch {
			/* ignore */
		}
	}
	return total;
}

/** 保留策略：最近 KEEP_RUNS 个 / KEEP_DAYS 天 / 总量 MAX_TOTAL_BYTES，取更严格者 */
export function isGitRepo(cwd: string): boolean {
	return sh("git", ["rev-parse", "--is-inside-work-tree"], cwd) === "true";
}

/** 并行写的"所有权"：只看第一层路径（前端 web/、后端 srv/、agent agent/ 这种粒度就够） */
export function ownershipDirs(files?: string[]): Set<string> {
	const out = new Set<string>();
	for (const f of files ?? []) {
		const seg = String(f).replace(/^\.\//, "").split(/[\\/]/)[0];
		if (seg) out.add(seg);
	}
	return out;
}
