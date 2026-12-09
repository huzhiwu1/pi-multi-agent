import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { lintDelegationBrief, prepareOutputSchema } from "./brief-lint.js";
import { RESULT_SCHEMA } from "../ui/report.js";

function workspace(context: TestContext): string {
	const cwd = mkdtempSync(join(tmpdir(), "brief-preflight-"));
	context.after(() => rmSync(cwd, { force: true, recursive: true }));
	return cwd;
}

test("brief excerpt counts emoji bytes and accepts an exact budget", (context) => {
	const cwd = workspace(context);
	writeFileSync(join(cwd, "emoji.txt"), "😀");
	const spec = { task: "Review file", files: ["emoji.txt"], context: "😀" };
	assert.equal(lintDelegationBrief(spec, cwd, { filesBytes: 4, contextBytes: 4, briefBytes: 8, maxFiles: 1 }).ok, true);
	assert.deepEqual(
		lintDelegationBrief(spec, cwd, {
			filesBytes: 3,
			contextBytes: 4,
			briefBytes: 7,
			maxFiles: 1,
		}).errors.map((error) => error.field),
		["files", "context/files"],
	);
});

test("brief excerpt omits large file bodies and caps default lines and excerpt count", (context) => {
	const cwd = workspace(context);
	const files = Array.from({ length: 9 }, (_, index) => `source-${index}.txt`);
	writeFileSync(join(cwd, files[0]), "large".repeat(60_000));
	writeFileSync(join(cwd, files[1]), "x\n".repeat(120) + "unquoted tail".repeat(100));
	for (const file of files.slice(2, 8)) writeFileSync(join(cwd, file), "");
	writeFileSync(join(cwd, files[8]), "not in excerpt");
	const limits = { filesBytes: 239, contextBytes: 0, briefBytes: 239, maxFiles: 9 };
	const spec = { task: "Review files", files };
	assert.equal(lintDelegationBrief(spec, cwd, limits).ok, true);
	assert.match(lintDelegationBrief(spec, cwd, { ...limits, maxFiles: 8 }).errors[0]?.message, /上限 8 个/);
	assert.match(lintDelegationBrief(spec, cwd, { ...limits, filesBytes: 238 }).errors[0]?.message, /实际 239 字节/);
});

test("output schema preflight rejects invalid validation rules and a blocked write path", (context) => {
	const cwd = workspace(context);
	const destination = join(cwd, "result.schema.json");
	const invalid = prepareOutputSchema(destination, { ...RESULT_SCHEMA, required: [] });
	assert.ok("error" in invalid && invalid.error.includes("required"));
	assert.deepEqual(prepareOutputSchema(destination, RESULT_SCHEMA), { outputSchema: destination });
	assert.deepEqual(JSON.parse(readFileSync(destination, "utf8")), RESULT_SCHEMA);
	const blocked = prepareOutputSchema(join(destination, "nested.schema.json"), RESULT_SCHEMA);
	assert.ok("error" in blocked && blocked.error.includes("outputSchema"));
});
