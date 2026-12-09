/**
 * Owns the report bytes and integrity contract used by recovery and UI.
 * Readers validate containment before trusting persisted references from a runner.
 * Writers publish via same-directory staging so readers cannot observe a partial report.
 */
import {
	closeSync,
	constants,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ReportArtifact, RunResult } from "../core/types.js";

function reportPath(runDir: string, reference: string): string {
	if (!runDir || !reference) throw new Error("Missing report directory/reference");
	const root = resolve(runDir),
		path = resolve(root, reference),
		within = relative(root, path);
	if (lstatSync(root).isSymbolicLink()) throw new Error("Run directory is a symbolic link");
	if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within))
		throw new Error("Report path escapes run directory");
	let parent = root;
	for (const component of within.split(sep)) {
		parent = join(parent, component);
		try {
			if (lstatSync(parent).isSymbolicLink()) throw new Error("Report path contains a symbolic link");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return path;
}

function readReportBytes(runDir: string, reference: string): Buffer {
	const path = reportPath(runDir, reference);
	const within = relative(realpathSync(runDir), realpathSync(path));
	if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within) || !statSync(path).isFile())
		throw new Error("Invalid report file");
	// Refuse a final-component symlink even if the path changed after validation.
	const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		return readFileSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
}

/** Explicit corrupt references fail closed rather than falling back to a different report. */
export function readReportArtifact(result: RunResult): string | undefined {
	try {
		const artifact = result.integrity?.artifacts.find((entry) => entry.kind === "report");
		if (artifact) return readVerifiedArtifact(result.runDir, artifact);
		return readReportBytes(result.runDir, result.reportRef || "last.md").toString("utf8");
	} catch {}
}

/** Verify any registered artifact before advertising its local reference. */
export function readVerifiedArtifact(runDir: string, artifact: ReportArtifact): string | undefined {
	try {
		if (!isAbsolute(artifact.path)) return undefined;
		const bytes = readReportBytes(runDir, artifact.path);
		if (bytes.length !== artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) return undefined;
		return bytes.toString("utf8");
	} catch {}
}

/** Publish only a byte-for-byte verified file; callers register it after this returns. */
export function writeReportArtifact(
	runDir: string,
	kind: ReportArtifact["kind"],
	file: string,
	text: string,
	complete: boolean,
	preserveExisting = false,
): ReportArtifact {
	const path = reportPath(runDir, file),
		staging = `${path}.${randomUUID()}.tmp`;
	const bytes = Buffer.from(text, "utf8");
	try {
		if (!preserveExisting) {
			writeFileSync(staging, bytes, { flag: "wx", mode: 0o600, flush: true });
			renameSync(staging, path);
		}
		if (!readReportBytes(runDir, path).equals(bytes)) throw new Error("Report artifact verification failed");
		return {
			kind,
			path,
			mediaType: file.endsWith(".json") ? "application/json" : "text/markdown",
			bytes: bytes.length,
			sha256: createHash("sha256").update(bytes).digest("hex"),
			complete,
		};
	} finally {
		rmSync(staging, { force: true });
	}
}
