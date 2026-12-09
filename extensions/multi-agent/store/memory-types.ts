/**
 * memory 的磁盘记录类型与层/状态枚举。
 *
 * 单独成文件是为了打断循环依赖：`memory.ts`（召回策略）与 `memory-source.ts`（信任边界）
 * 都要用这些类型，谁 import 谁都会成环。
 */
export type Layer = "short" | "long" | "entity";
export type Status = "provisional" | "verified" | "superseded";

export interface MemoryRecord {
	schemaVersion: 1;
	id: string;
	layer: Layer;
	text: string;
	sourceRunId: string;
	sourceHash: string;
	createdAt: number;
	ttlDays: number;
	status: Status;
	version: number;
	entity?: string;
	references?: string[];
	supersededBy?: string;
}
export interface Snapshot {
	schemaVersion: 1;
	repoId: string;
	version: number;
	records: MemoryRecord[];
	entities: Record<string, string[]>;
}
