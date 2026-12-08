/**
 * Owns the run metadata writes used by dispatch and settlement.
 * Field order and JSON serialization are shared with recovery and existing disk readers.
 * Recovery still owns orphan detection because it has the complete job snapshot.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicJson } from "../core/sys.js";
import type { Lease, SpawnArgs } from "../core/types.js";

export function leaseMeta(lease?: Lease, startedAt?: number): Record<string, unknown> {
	return lease
		? { ownerPid: lease.owner.pid, ownerStart: lease.owner.processStart, hostname: lease.hostname, leaseId: lease.id, startedAt }
		: {};
}
export function writeRunningMeta(a: SpawnArgs, id: string, questions: boolean): void {
	const meta = {
		id,
		name: a.label,
		agent: a.agent,
		profile: a.profileName,
		jobId: a.jobId,
		planOnly: Boolean(a.planOnly),
		configDir: a.configDir,
		status: "running",
		...(questions ? { ownerPid: process.pid, threadId: a.questionTask?.resume } : {}),
		...leaseMeta(a.lease),
		startedAt: Date.now(),
		cwd: a.cwd,
		argv: a.argv.map((x: string) => (x.length > 200 ? `${x.slice(0, 200)}…` : x)),
	};
	const path = join(a.runDir, "meta.json");
	// Shared-lease readers need atomic publication while older sessions keep their existing write path.
	if (a.lease) atomicJson(path, meta);
	else writeFileSync(path, JSON.stringify(meta, null, 2));
}

export function updateMeta(runDir: string, extra: Record<string, unknown>): void {
	try {
		const p = join(runDir, "meta.json");
		const cur = JSON.parse(readFileSync(p, "utf8"));
		writeFileSync(p, JSON.stringify({ ...cur, ...extra }, null, 2));
	} catch {
		/* A missing or unreadable snapshot must not replace the runner outcome. */
	}
}
