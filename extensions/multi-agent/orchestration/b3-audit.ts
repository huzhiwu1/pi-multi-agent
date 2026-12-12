/**
 * B3「删派生文件」的前置审计：**先证明删了会坏哪里**，再删。
 *
 * 为什么要有这一步：方案的 §7.2 把删派生文件列为**单向门**（删掉即永久不可读），
 * 而 meta.json / result.json / heartbeat / checkpoint 目前仍有生产读取点。
 * 所以顺序固定为：① 契约覆盖（日志里要有视图需要的字段）→ ② 消费者迁移 → ③ 审计为 0 才删。
 *
 * 边界：只读；只统计 `extensions/**` 里的**源码**（.ts 非测试），不判断"该不该删"。
 * 两个实测教训：① 扫编译产物（.js）会得出"全部可删"的假结论；② 不排除审计模块自己，
 * 它会因为提到这些文件名而永远把结果判成"不可删"。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const DERIVED_FILES = ["meta.json", "result.json", "heartbeat", "checkpoint", "attempts", "questions.json"] as const;

export interface FileAudit {
	readonly file: string;
	/** 明确在读它的生产文件（相对 extensions/）。删除前必须清零。 */
	readonly readers: readonly string[];
	/**
	 * 提到这个名字、但**没认出读调用**的文件：可能是包装器/常量抽走/动态 require。
	 * fail-closed：它也要清零，否则一次"看起来没人读"的删除会把功能删掉。
	 */
	readonly possibleReaders: readonly string[];
	/** 读不出来的源码：无法判断 → 一律算不可删（同样 fail-closed）。 */
	readonly unauditable: readonly string[];
}

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			walk(path, out);
			continue;
		}
		if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(path);
	}
	return out;
}

export function auditDerivedFiles(extensionsDir: string): FileAudit[] {
	let files: string[];
	try {
		files = walk(extensionsDir);
	} catch {
		return [];
	}
	return DERIVED_FILES.map((file) => {
		const readers: string[] = [];
		const possibleReaders: string[] = [];
		const unauditable: string[] = [];
		for (const path of files) {
			// 审计模块自己会提到这些文件名：不算消费者，否则永远"不可删"
			if (path.endsWith("b3-audit.ts")) continue;
			const rel = path.slice(extensionsDir.length + 1);
			let text: string;
			try {
				text = readFileSync(path, "utf8");
			} catch {
				// 读不出来就**不能**当作"没在读"（原来这里 return false，属于 fail-open）
				unauditable.push(rel);
				continue;
			}
			if (!text.includes(file)) continue;
			// 明确读 vs 只是提到：后者算"可能读"，同样要人看一眼
			if (/readFileSync|readJson|readFile\b|existsSync|statSync|readFile\s*\(/.test(text)) readers.push(rel);
			else possibleReaders.push(rel);
		}
		return { file, readers, possibleReaders, unauditable };
	});
}

export function deletionReady(audit: readonly FileAudit[]): { ready: string[]; blocked: FileAudit[] } {
	// fail-closed：只要"明确读"、"可能读"、"读不出来"任一非空，就不许删
	const isBlocked = (item: FileAudit) => item.readers.length > 0 || item.possibleReaders.length > 0 || item.unauditable.length > 0;
	return { ready: audit.filter((item) => !isBlocked(item)).map((item) => item.file), blocked: audit.filter(isBlocked) };
}

/** 目录里实际存在的派生文件（删之前先看有没有东西可删）。 */
export function existingDerived(runDir: string): string[] {
	return DERIVED_FILES.filter((file) => {
		try {
			statSync(join(runDir, file));
			return true;
		} catch {
			return false;
		}
	});
}
