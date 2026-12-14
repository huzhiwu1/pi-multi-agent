import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readTailLines } from "./tail-read.js";

test("tail reads complete UTF-8 lines and counts bytes", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "tail-read-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "events.jsonl");
	assert.deepEqual(readTailLines(path), { lines: [], readBytes: 0 });
	writeFileSync(path, "前\n中文\n末尾");
	assert.deepEqual(readTailLines(path), { lines: ["前", "中文", "末尾"], readBytes: 17 });
	assert.deepEqual(readTailLines(path, { maxBytes: 13 }), { lines: ["中文", "末尾"], readBytes: 14 });
	assert.deepEqual(readTailLines(path, { maxBytes: 12 }), { lines: ["末尾"], readBytes: 13 });
	assert.deepEqual(readTailLines(path, { maxBytes: 3 }), { lines: [], readBytes: 4 });
});

test("5 MiB log reads only the tail window plus one boundary byte", (context) => {
	const dir = mkdtempSync(join(tmpdir(), "large-tail-"));
	context.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "events.jsonl");
	const expected = Array.from({ length: 100 }, (_, index) => `完整日志 ${index}`);
	const tail = expected.join("\n");
	writeFileSync(path, "x".repeat(5 * 1024 * 1024 - Buffer.byteLength(tail) - 1) + "\n" + tail);
	const result = readTailLines(path);
	assert.deepEqual(result.lines, expected);
	assert.equal(result.readBytes, 96 * 1024 + 1);
	context.diagnostic(`readBytes=${result.readBytes}`);
});
