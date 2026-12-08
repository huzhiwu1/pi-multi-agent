/**
 * Owns the resume index used by commands and dispatch.
 * The index sits outside individual runs so retention cannot erase thread lookup.
 * Persistence is best effort because the index is auxiliary to dispatch.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { AGENT_DIR, THREADS_FILE } from "../core/config.js";
import type { ThreadRecord } from "../core/types.js";

export function loadThreads(): Record<string, ThreadRecord> {
	try {
		const d = JSON.parse(readFileSync(THREADS_FILE, "utf8"));
		return d && typeof d === "object" ? d : {};
	} catch {
		// A damaged optional index must leave dispatch available for a fresh thread.
		return {};
	}
}

export function saveThreads(t: Record<string, ThreadRecord>): void {
	try {
		mkdirSync(AGENT_DIR, { recursive: true });
		// Keep the established JSON shape because existing sessions load the same index.
		writeFileSync(THREADS_FILE, JSON.stringify(t, null, 2));
	} catch {
		/* 索引写失败不影响派发 */
	}
}
