import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Job } from "../core/types.js";
import { JOB_SNAPSHOT_LIST_LIMIT } from "./job-snapshots.js";

export function orderAndLimitJobSnapshots(jobs: Job[], limit = JOB_SNAPSHOT_LIST_LIMIT): { jobs: Job[]; remaining: number } {
	const ordered = [...jobs].sort((left, right) => right.startedAt - left.startedAt);
	return { jobs: ordered.slice(0, limit), remaining: Math.max(0, ordered.length - limit) };
}

export function findRunsByJobId(root: string, jobId: string): { dirs: string[]; metas: unknown[] } {
	const dirs: string[] = [],
		metas: unknown[] = [];
	try {
		for (const dir of readdirSync(root)) {
			try {
				const meta = JSON.parse(readFileSync(join(root, dir, "meta.json"), "utf8"));
				if (meta?.jobId === jobId) {
					dirs.push(dir);
					metas.push(meta);
				}
			} catch {
				/* Ignore incomplete runs and malformed metadata. */
			}
		}
	} catch {
		/* Missing/unreadable runs directory behaves like no matches. */
	}
	return { dirs, metas };
}

export function resolveJobQuery(memoryJobs: Map<string, Job>, snapshots: Job[], want: string, runsRoot: string) {
	const found = memoryJobs.get(want) ? { job: memoryJobs.get(want)!, matchedBy: "id" as const } : matchSnapshot(snapshots, want);
	if (found?.matchedBy === "ambiguous" || found?.job) return found;
	const runs = findRunsByJobId(runsRoot, want);
	if (!runs.dirs.length) return found;
	const meta = runs.metas[0] as Record<string, unknown>;
	return {
		job: {
			id: want,
			label: String(meta.name ?? want),
			status: "running" as const,
			startedAt: Number(meta.startedAt ?? Date.now()),
			results: [],
			runDirs: runs.dirs,
		},
		matchedBy: "id" as const,
	};
}

export function matchSnapshot(
	snapshots: Job[],
	want: string,
): { job?: Job; matchedBy: "id" | "run" | "ambiguous"; matches?: string[] } | undefined {
	const exact = snapshots.find((job) => job.id === want);
	if (exact) return { job: exact, matchedBy: "id" };
	for (const job of snapshots) if ((job.runDirs ?? []).includes(want)) return { job, matchedBy: "run" };
	if (want.length < 5) return undefined;
	const matched = snapshots.flatMap((job) =>
		(job.runDirs ?? []).some((dir) => dir.startsWith(want) || want.startsWith(dir)) ? [job] : [],
	);
	const unique = [...new Map(matched.map((job) => [job.id, job])).values()];
	if (unique.length > 1) return { matchedBy: "ambiguous", matches: unique.map((job) => job.id) };
	if (unique.length === 1) return { job: unique[0], matchedBy: "run" };
	return undefined;
}
