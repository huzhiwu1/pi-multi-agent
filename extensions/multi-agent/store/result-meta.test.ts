import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { backfillResultMetadata } from "./result-meta.js";

function temporaryRunsDirectory(context: TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "result-meta-backfill-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function legacyRun(root: string, id: string, meta: Record<string, unknown> | undefined, result: Record<string, unknown>): string {
	const runDir = join(root, id);
	mkdirSync(runDir, { recursive: true });
	if (meta) writeFileSync(join(runDir, "meta.json"), JSON.stringify(meta));
	writeFileSync(join(runDir, "result.json"), JSON.stringify(result));
	return runDir;
}

function readMeta(runDir: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
}

test("backfill is idempotent and never overwrites authoritative terminal metadata", (context) => {
	const root = temporaryRunsDirectory(context);
	const integrity = { schemaVersion: 1, complete: false, partial: true, artifacts: [] };
	const structured = { status: "failed", summary: "权威失败", report: "保留" };
	const runDir = legacyRun(
		root,
		"legacy-terminal",
		{
			jobId: "keep-job",
			status: "failed",
			error: "authoritative failure",
			bridgeError: "authoritative bridge failure",
			integrity,
			structured,
			credits: 0,
			attempts: 0,
			threadId: "authoritative-thread",
			usage: null,
			exitCode: 0,
			truncated: false,
		},
		{
			status: "completed",
			error: "legacy success",
			bridgeError: "legacy bridge success",
			integrity: { complete: true },
			structured: { status: "completed" },
			credits: 9,
			attempts: 3,
			threadId: "legacy-thread",
			usage: { input: 12, cached: 4, output: 3 },
			exitCode: 1,
			truncated: true,
		},
	);

	assert.deepEqual(backfillResultMetadata(root), { scanned: 1, updated: 1, skipped: 0, errors: 0 });
	const migrated = readMeta(runDir);
	assert.equal(migrated.jobId, "keep-job");
	assert.equal(migrated.status, "failed");
	assert.equal(migrated.error, "authoritative failure");
	assert.equal(migrated.bridgeError, "authoritative bridge failure");
	assert.deepEqual(migrated.integrity, integrity);
	assert.deepEqual(migrated.structured, structured);
	assert.equal(migrated.credits, 0);
	assert.equal(migrated.attempts, 0);
	assert.equal(migrated.threadId, "authoritative-thread");
	assert.deepEqual(migrated.usage, { input: 12, cached: 4, output: 3 });
	assert.equal(migrated.exitCode, 0);
	assert.equal(migrated.truncated, false);
	assert.equal(
		readdirSync(runDir).some((name) => name.includes(".tmp")),
		false,
	);

	assert.deepEqual(backfillResultMetadata(root), { scanned: 1, updated: 0, skipped: 1, errors: 0 });
	assert.deepEqual(readMeta(runDir), migrated);
});

test("backfill excludes active runs and directories without the legacy snapshot", (context) => {
	const root = temporaryRunsDirectory(context);
	const activeRuns = new Map<string, string>();
	for (const status of ["running", "enqueued", "awaiting"]) {
		const runDir = legacyRun(root, `active-${status}`, { status, jobId: `${status}-job` }, { status: "completed", credits: 8 });
		activeRuns.set(runDir, JSON.stringify({ status, jobId: `${status}-job` }));
	}
	const metaOnlyDir = join(root, "meta-only");
	mkdirSync(metaOnlyDir);
	writeFileSync(join(metaOnlyDir, "meta.json"), JSON.stringify({ status: "completed" }));
	const unrelatedDir = join(root, "batch-manifest");
	mkdirSync(unrelatedDir);

	assert.deepEqual(backfillResultMetadata(root), { scanned: 3, updated: 0, skipped: 3, errors: 0 });
	for (const [runDir, original] of activeRuns) assert.equal(readFileSync(join(runDir, "meta.json"), "utf8"), original);
	assert.deepEqual(readMeta(metaOnlyDir), { status: "completed" });
	assert.deepEqual(readdirSync(unrelatedDir), []);
});

test("one malformed legacy directory is counted without interrupting other migrations", (context) => {
	const root = temporaryRunsDirectory(context);
	const corruptDir = join(root, "corrupt");
	mkdirSync(corruptDir);
	writeFileSync(join(corruptDir, "result.json"), "{broken");
	const validDir = legacyRun(root, "valid", { status: "failed" }, { status: "completed", credits: 2 });

	assert.deepEqual(backfillResultMetadata(root), { scanned: 2, updated: 1, skipped: 0, errors: 1 });
	assert.deepEqual(readMeta(validDir), { status: "failed", credits: 2 });
	assert.equal(readFileSync(join(corruptDir, "result.json"), "utf8"), "{broken");
});
