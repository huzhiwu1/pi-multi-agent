/**
 * memory 的来源指纹与快照读取（磁盘边界的校验）。
 *
 * 单独成文件：这两个函数是**信任边界**——路径逃逸、链接指向、schema 版本、记录引用完整性
 * 都在这里判定，一旦出错就是"召回到别的仓库的内容"这种难查的问题。
 * 和召回策略放在一起会让这层校验被淹没。
 */
import { createHash } from "node:crypto";
import type { Snapshot } from "./memory-types.js";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";


export function fingerprint(root: string, path: string): string {
	if (!path || isAbsolute(path) || path.includes("\\") || path.split("/").includes("..")) throw new Error("Unsafe memory path");
	const abs = resolve(root, path);
	let parent = dirname(abs);
	/* Deleted paths still need an ancestry check against their nearest existing directory. */ while (!existsSync(parent))
		parent = dirname(parent);
	const rel = relative(root, realpathSync(parent));
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("Memory path escapes repository");
	try {
		/* The target string fingerprints the link itself without reading its destination. */ const stat = lstatSync(abs);
		return hash(`${stat.mode}:` + (stat.isSymbolicLink() ? readlinkSync(abs) : hash(readFileSync(abs))));
	} catch (error) {
		/* Absence is evidence, so recreating a file invalidates recall. */ if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return "missing";
		throw error;
	}
}
export function snapshot(path: string, repoId: string): Snapshot {
	if (!existsSync(path)) return { schemaVersion: 1, repoId, version: 0, records: [], entities: {} };
	const data: Snapshot = JSON.parse(readFileSync(path, "utf8"));
	if (
		data?.schemaVersion !== 1 ||
		data.repoId !== repoId ||
		!Number.isInteger(data.version) ||
		!Array.isArray(data.records) ||
		!data.entities
	)
		throw new Error("Invalid memory schema");
	/* Duplicate record IDs would make entity references ambiguous. */ const ids = new Set(data.records.map((r) => r.id));
	if (
		ids.size !== data.records.length ||
		data.records.some(
			(r) =>
				r.schemaVersion !== 1 ||
				!["short", "long", "entity"].includes(r.layer) ||
				!["provisional", "verified", "superseded"].includes(r.status) ||
				typeof r.text !== "string" ||
				!Number.isFinite(r.createdAt) ||
				!Number.isFinite(r.ttlDays) ||
				r.ttlDays <= 0 ||
				!Number.isInteger(r.version) ||
				!validRunId(r.sourceRunId),
		)
	)
		throw new Error("Invalid memory record");
	if (Object.values(data.entities).some((refs) => !Array.isArray(refs) || refs.some((id) => !ids.has(id))))
		throw new Error("Invalid entity index");
	for (const r of data.records.filter((r) => r.layer === "entity")) {
		if (!r.entity || !data.entities[r.entity]?.includes(r.id) || !r.references?.length || r.references.some((id) => !ids.has(id)))
			throw new Error("Incomplete entity index");
	}
	return data;
}

export type Layer = "short" | "long" | "entity";
export type Status = "provisional" | "verified" | "superseded";
export const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const validRunId = (value: unknown): value is string =>
	typeof value === "string" && !!value && value !== "." && value !== ".." && !/[\\/\0\r\n]/.test(value);
