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
	/** 仍在读它的生产文件（相对 extensions/）。删除前必须清零。 */
	readonly readers: readonly string[];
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
		const readers = files.filter((path) => {
			// 审计模块自己会提到这些文件名：不算消费者，否则永远"不可删"
			if (path.endsWith("b3-audit.ts")) return false;
			try {
				// 只算"读"：写它不算依赖（删文件只需停写，读才会坏）
				const text = readFileSync(path, "utf8");
				return text.includes(file) && /readFileSync|readJson|readFile\b|existsSync|statSync/.test(text);
			} catch {
				return false;
			}
		});
		return { file, readers: readers.map((path) => path.slice(extensionsDir.length + 1)) };
	});
}

export function deletionReady(audit: readonly FileAudit[]): { ready: string[]; blocked: FileAudit[] } {
	return {
		ready: audit.filter((item) => item.readers.length === 0).map((item) => item.file),
		blocked: audit.filter((item) => item.readers.length > 0),
	};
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
