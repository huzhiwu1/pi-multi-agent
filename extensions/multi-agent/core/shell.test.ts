import assert from "node:assert/strict";
import { test } from "node:test";
import { clip, ownershipDirs, slug, weightOf } from "./shell.js";

test("slug retains Chinese and normalizes punctuation and case", () => {
	assert.equal(slug("  Hello__世界!  "), "hello-世界");
	assert.equal(slug("!!!"), "run");
	assert.equal(slug("abcdefgh", 4), "abcd");
});
test("clip preserves short text and both ends of long text", () => {
	assert.equal(clip("exact", 5), "exact");
	const source = "abcdefghij".repeat(20);
	const clipped = clip(source, 64);
	const marker = /\n… \[truncated (\d+) chars\] …\n/.exec(clipped);
	assert.ok(marker);
	const head = clipped.slice(0, marker.index);
	const tail = clipped.slice(marker.index + marker[0].length);
	assert.ok(head.length > 0 && tail.length > 0);
	assert.ok(source.startsWith(head) && source.endsWith(tail));
	assert.equal(Number(marker[1]), source.length - head.length - tail.length);
	assert.equal(weightOf(clipped), 64);
});
test("weightOf uses existing CJK and supplementary-character weighting", () => {
	assert.equal(weightOf("abc中文"), 7);
	assert.equal(weightOf(""), 0);
	assert.equal(weightOf("😀"), 2);
});
test("ownershipDirs returns top-level owners for POSIX and Windows paths", () => {
	assert.deepEqual(
		[...ownershipDirs(["./web/src/a.ts:10-20", "web/src/b.ts", "srv\\app.ts", "README.md", ""])],
		["web", "srv", "README.md"],
	);
	assert.deepEqual([...ownershipDirs()], []);
});
