/**
 * Migrates legacy runner snapshots into the metadata used by every read path.
 * Only run directories containing the legacy file are candidates; unrelated
 * store directories are never opened. Settlement remains the sole writer for
 * new runs, while this module performs the one-shot historical compatibility write.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "../core/config.js";
import { atomicJson } from "../core/sys.js";

const RESULT_METADATA_FIELDS = [
	"status",
	"error",
	"bridgeError",
	"integrity",
	"structured",
	"credits",
	"attempts",
	"threadId",
	"usage",
	"exitCode",
	"truncated",
] as const;
const ACTIVE_RUN_STATUSES = new Set(["running", "enqueued", "awaiting"]);

type StoredObject = Record<string, unknown>;
export interface ResultMetadataBackfill {
	scanned: number;
	updated: number;
	skipped: number;
	errors: number;
}

function readStoredObject(path: string): StoredObject {
	const value: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Expected a JSON object: ${path}`);
	// The disk boundary check above establishes the record shape TypeScript cannot infer from JSON.parse.
	return value as StoredObject;
}

function hasStoredValue(value: unknown): boolean {
	// Zero and false are authoritative measurements; only absent/null/empty text needs migration.
	return value !== undefined && value !== null && value !== "";
}

export function backfillResultMetadata(runsDir = RUNS_DIR): ResultMetadataBackfill {
	const summary: ResultMetadataBackfill = { scanned: 0, updated: 0, skipped: 0, errors: 0 };
	if (!existsSync(runsDir)) return summary;
	let directories;
	try {
		directories = readdirSync(runsDir, { withFileTypes: true });
	} catch {
		return { ...summary, errors: 1 };
	}
	for (const directory of directories) {
		if (!directory.isDirectory()) continue;
		const runDir = join(runsDir, directory.name);
		const resultPath = join(runDir, "result.json");
		// Existence is the admission check: meta-only runs must not pay another disk read at startup.
		if (!existsSync(resultPath)) continue;
		summary.scanned++;
		try {
			const result = readStoredObject(resultPath);
			const metaPath = join(runDir, "meta.json");
			const meta = existsSync(metaPath) ? readStoredObject(metaPath) : {};
			// A late legacy file must never settle a run whose live metadata is still owned by a runner.
			if (typeof meta.status === "string" && ACTIVE_RUN_STATUSES.has(meta.status)) {
				summary.skipped++;
				continue;
			}
			const additions: StoredObject = {};
			for (const field of RESULT_METADATA_FIELDS) {
				if (!hasStoredValue(meta[field]) && hasStoredValue(result[field])) additions[field] = result[field];
			}
			if (Object.keys(additions).length === 0) {
				summary.skipped++;
				continue;
			}
			atomicJson(metaPath, { ...meta, ...additions });
			summary.updated++;
		} catch {
			// One malformed historical run cannot prevent the remaining independent migrations.
			summary.errors++;
		}
	}
	return summary;
}
