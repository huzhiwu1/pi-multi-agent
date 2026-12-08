import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ownershipDirs, slug } from "../core/shell.js";
import { validateHandoff } from "../core/handoff.js";
import type { TaskSpec } from "../core/types.js";

// 保留旧入口，因为既有消费者和字节基线共用同一组装实现。
export { buildBriefing, compileBriefing, excerpt, gitFacts } from "../run/brief.js";

/** Resolve pointers in each recipient's checkout before admission consumes quota. */
export function preflightHandoffs(specs: readonly TaskSpec[], baseCwd: string, chainCwd?: string): string | undefined {
	for (const spec of specs) {
		if (spec.handoff === undefined) continue;
		const validated = validateHandoff(spec.handoff);
		if (!validated.ok) return validated.error;
		const cwd = resolve(baseCwd, spec.cwd ?? chainCwd ?? ".");
		const missing = validated.handoff.evidence.find(({ path }) => !existsSync(resolve(cwd, path)));
		if (missing) return `handoff.evidence.path 不存在：${missing.path}。请提供相对于任务 cwd 的路径或绝对路径。`;
		// Store the checked payload so fields outside the contract cannot leak into the brief.
		spec.handoff = validated.handoff;
	}
}

export function planWriteSerialization(p: any, hasTasks: boolean) {
	// 并行写的目录所有权重叠时，自动降为单写者串行。
	let serialize = false;
	let guardNote = "";
	if (hasTasks && !p.force) {
		const specs = p.tasks.map((t: any) => ({ ...p, ...t }));
		const writers = specs.filter((x: any) => (x.sandbox ?? "workspace") !== "read");
		if (writers.length > 1) {
			const owned: { name: string; dirs: Set<string> }[] = writers.map((w: any) => ({
				name: w.name ?? slug(String(w.task ?? ""), 20),
				dirs: ownershipDirs(w.files),
			}));
			const clash: string[] = [];
			for (let i = 0; i < owned.length; i++)
				for (let j = i + 1; j < owned.length; j++) {
					const both = [...owned[i].dirs].filter((d) => owned[j].dirs.has(d));
					if (both.length) clash.push(`${owned[i].name} ↔ ${owned[j].name}（${both.join(", ")}）`);
				}
			// 没有 files 的 writer 也按可能重叠处理。
			const unknown = owned.filter((o) => o.dirs.size === 0).map((o) => o.name);
			if (clash.length || unknown.length) {
				serialize = true;
				guardNote = clash.length
					? `并行写的目录重叠：${clash.join("；")} → 已自动改成**单写者串行**（同一工作区同时只有一个 writer）。想真并行就给每个任务划分不重叠目录。`
					: `有 ${unknown.length} 个写任务没传 files（无法判断目录所有权：${unknown.join(", ")}）→ 已自动改成**单写者串行**。想真并行就给出 files，让守卫能证明目录不重叠。`;
			}
		}
	}
	return { serialize, guardNote };
}
