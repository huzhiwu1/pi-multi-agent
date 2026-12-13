/**
 * B3「删派生文件」的前置审计：**先证明删了会坏哪里**，再删。
 *
 * 为什么要有这一步：方案的 §7.2 把删派生文件列为**单向门**（删掉即永久不可读），
 * questions.json 与 meta.json 都已退役（meta 在 C2 之后既无读点也无写点），不再占审计名额；
 * 常量保留是为了让「目前没有派生文件」这件事本身可被表达。
 * 所以顺序固定为：① 契约覆盖（日志里要有视图需要的字段）→ ② 消费者迁移 → ③ 审计为 0 才删。
 *
 * 边界：只读；只统计 `extensions/**` 里的**源码**（.ts 非测试），不判断"该不该删"。
 * 两个实测教训：① 扫编译产物（.js）会得出"全部可删"的假结论；② 不排除审计模块自己，
 * 它会因为提到这些文件名而永远把结果判成"不可删"。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// 必须是**精确文件名**而不是子串：子串 "checkpoint" 会把 port.ts 里 durable task 的
// state.checkpoint（内存/日志字段，与磁盘文件无关）误判成 checkpoint.json 的读者。
/**
 * 已退役的派生文件（留档，不参与审计——它们已经没人写也没人读）：
 * - `result.json`（2026-12-12）：内容并入 meta.json，停写、删存量，并**移除一次性回填**（不做旧版本兼容）；
 * - `checkpoint.json`（2026-12-12）：摘要功能按产品裁决取消，整模块退役；
 * - `attempts.json`（2026-12-12）：是 bridge-events 那条事实的副本，只读 jsonl 即可。
 *
 * **故意不在名单里的三个文件**（不是遗漏）：
 * - `attempt.json` 是 fencing 身份文件：同步读（派发路径上）、只由 core/run-identity.ts 的
 *   writeIdentity 写（**这不是跨进程互斥锁**——互斥靠 discover() 比对 pid 存活与 attemptId），
 *   且它就是为"meta.json 被整体覆写会丢字段"而生的。删掉它等于让 fencing 失明
 *   （见 core/run-identity.ts:74 的事故记录）。
 * - `heartbeat.json` 是**跨进程判活**信号：`reconcile-runs.ts:103` 拿不到它就 `skipped`，
 *   于是崩掉的 run 永远不会被补回执；`log-view.ts` 还靠它报“疑似卡住”。它不是日志的派生视图——
 *   日志没有秒级进度事实，也读不到“pid 还活着吗”。（`runs.ts:110-124` 另有 lease/owner/job 三层
 *   判活，不读 heartbeat，所以"删了会崩"的证据只有 reconcile 与 log-view 这两处。）
 * - `receipt.json` 是对外唯一终态（SPEC-001），不属派生。
 *
 * 一句话判据：**能从日志/回执重建的才叫派生**；需要跳进程、秒级、同步可见的是运行时状态。
 */
// 清空（meta 退役 C1+C2）：meta.json 已无读点也无写点，文件与写者都已删除。常量保留是为了让审计
// 与回填流程的形状不变——"没有派生文件"本身就是要能被表达的事实。
export const DERIVED_FILES: readonly string[] = [];

export interface FileAudit {
	readonly file: string;
	/** 明确在读它的生产文件（相对 extensions/）。删除前必须清零。 */
	readonly readers: readonly string[];
	/**
	 * 提到这个名字、但**没认出读调用**的文件：可能是包装器/常量抽走/动态 require。
	 * fail-closed：它也要清零，否则一次“看起来没人读”的删除会把功能删掉。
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

/**
 * `files` 参数化是为了让**判据本身**还能被测：DERIVED_FILES 清空后（meta 退役 C1），
 * "只写不读也算可能读"这类 fail-closed 规则不能跟着失去覆盖——用测试传入的清单跑。
 */
export function auditDerivedFiles(extensionsDir: string, derived = DERIVED_FILES): FileAudit[] {
	let sources: string[];
	try {
		sources = walk(extensionsDir);
	} catch {
		return [];
	}
	return derived.map((file) => {
		const readers: string[] = [];
		const possibleReaders: string[] = [];
		const unauditable: string[] = [];
		for (const path of sources) {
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
			// 明确读 vs 只是提到：后者算“可能读”，同样要人看一眼
			const isReader = /readFileSync|readJson|readFile\b|existsSync|statSync|readFile\s*\(/.test(text);
			if (isReader) readers.push(rel);
			else possibleReaders.push(rel);
		}
		return { file, readers, possibleReaders, unauditable };
	});
}

export function deletionReady(audit: readonly FileAudit[]): { ready: string[]; blocked: FileAudit[] } {
	// fail-closed：只要"明确读"、"可能读"、"读不出来"任一非空，就不许删。
	const isBlocked = (item: FileAudit) => item.readers.length > 0 || item.possibleReaders.length > 0 || item.unauditable.length > 0;
	return { ready: audit.filter((item) => !isBlocked(item)).map((item) => item.file), blocked: audit.filter(isBlocked) };
}

/** 目录里实际存在的派生文件（删之前先看有没有东西可删）。 */
export function existingDerived(runDir: string, files = DERIVED_FILES): string[] {
	return files.filter((file) => {
		try {
			statSync(join(runDir, file));
			return true;
		} catch {
			return false;
		}
	});
}
