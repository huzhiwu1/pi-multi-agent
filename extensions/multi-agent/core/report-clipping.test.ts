import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { clip, weightOf } from "./shell.js";

const clippingSources = [
	{ name: "ASCII", text: "Detailed report evidence and validation. ".repeat(40) },
	{ name: "Chinese", text: "报告正文验证证据与风险".repeat(80) },
	{ name: "mixed text", text: "Evidence证据 123\n风险risk\n".repeat(80) },
	{ name: "emoji surrogate pairs", text: "😀🚀🧪📄".repeat(160) },
	{ name: "mixed surrogate boundaries", text: "a😀中🚀end".repeat(100) },
	{ name: "one oversized token", text: "evidence".repeat(20000) },
];

for (const { name, text } of clippingSources) {
	test(`clip respects weighted budgets and Unicode boundaries for ${name}`, () => {
		const budgets = [-10, -1, 0, 1, 5, 25, 26, 27, 28, 29, 30, 31, 32, 33, 40, 64, 99, 100, 128];
		for (const budget of budgets) {
			const output = clip(text, budget);
			assert.ok(weightOf(output) <= Math.max(0, budget), `${name}: budget ${budget}`);
			assert.equal(Buffer.from(output, "utf8").toString("utf8"), output, `${name}: broken surrogate pair`);
			if (budget <= 0) assert.equal(output, "");
			const marker = /\n… \[truncated (\d+) chars\] …\n/.exec(output);
			if (!marker) continue;
			const head = output.slice(0, marker.index);
			const tail = output.slice(marker.index + marker[0].length);
			assert.ok(text.startsWith(head) && text.endsWith(tail));
			assert.equal(Number(marker[1]), [...text].length - [...head].length - [...tail].length);
		}
		assert.equal(clip(text, weightOf(text)), text);
		assert.equal(clip(text, weightOf(text) + 1), text);
	});
}

test("clip measures Chinese before deciding whether truncation is needed", () => {
	const source = "中".repeat(100);
	const output = clip(source, 100);
	assert.notEqual(output, source);
	assert.ok(weightOf(output) <= 100);
	assert.match(output, /truncated \d+ chars/);
});

test("clip reserves the actual digit count in truncation markers", () => {
	for (const sourceLength of [9, 10, 99, 100, 999, 1000, 99999, 100000]) {
		const source = "z".repeat(sourceLength);
		const output = clip(source, 40);
		if (sourceLength <= 40) {
			assert.equal(output, source);
			continue;
		}
		const marker = /\n… \[truncated (\d+) chars\] …\n/.exec(output);
		assert.ok(marker);
		const retainedChars = output.length - marker[0].length;
		assert.equal(Number(marker[1]), sourceLength - retainedChars);
		assert.equal(weightOf(output), 40);
	}
});

test("clip handles empty text, fractional budgets, and markers that cannot fit", () => {
	assert.equal(clip("", 0), "");
	assert.equal(clip("", 5), "");
	assert.equal(clip("😀".repeat(20), 1), "…");
	assert.equal(clip("😀".repeat(20), 5), "…");
	assert.equal(clip("😀", 1.9), "…");
	assert.equal(clip("text", 0.9), "");
	assert.equal(clip("text", Number.NaN), "");
	assert.equal(clip("text", Number.POSITIVE_INFINITY), "text");
});

function loadReportBudgets(overrides: Record<string, string> = {}) {
	const environment = { ...process.env };
	delete environment.PI_CODEX_MIN_REPORT_CHARS;
	delete environment.PI_CODEX_MAX_INLINE_REPORT_CHARS;
	const configurationUrl = new URL("./config.js", import.meta.url).href;
	return spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`import { MIN_REPORT_CHARS, MAX_INLINE_REPORT_CHARS } from ${JSON.stringify(configurationUrl)};
process.stdout.write(JSON.stringify({ minReportChars: MIN_REPORT_CHARS, maxInlineReportChars: MAX_INLINE_REPORT_CHARS }));`,
		],
		{ encoding: "utf8", env: { ...environment, ...overrides } },
	);
}

test("report budgets load defaults and positive integer overrides", () => {
	const defaults = loadReportBudgets();
	assert.equal(defaults.status, 0, defaults.stderr);
	assert.deepEqual(JSON.parse(defaults.stdout), { minReportChars: 10000, maxInlineReportChars: 32000 });
	const configured = loadReportBudgets({ PI_CODEX_MIN_REPORT_CHARS: "12000", PI_CODEX_MAX_INLINE_REPORT_CHARS: "48000" });
	assert.equal(configured.status, 0, configured.stderr);
	assert.deepEqual(JSON.parse(configured.stdout), { minReportChars: 12000, maxInlineReportChars: 48000 });
	const equalBudgets = loadReportBudgets({ PI_CODEX_MIN_REPORT_CHARS: "1", PI_CODEX_MAX_INLINE_REPORT_CHARS: "1" });
	assert.equal(equalBudgets.status, 0, equalBudgets.stderr);
	assert.deepEqual(JSON.parse(equalBudgets.stdout), { minReportChars: 1, maxInlineReportChars: 1 });
});

test("report budgets explicitly reject invalid values and reversed bounds", () => {
	for (const environmentName of ["PI_CODEX_MIN_REPORT_CHARS", "PI_CODEX_MAX_INLINE_REPORT_CHARS"]) {
		for (const invalidValue of ["", "0", "-1", "1.5", "NaN", "Infinity", "not-a-number", "9007199254740992"]) {
			const rejected = loadReportBudgets({ [environmentName]: invalidValue });
			assert.equal(rejected.status, 1);
			assert.ok(rejected.stderr.includes(`${environmentName} must be a positive safe integer`));
		}
	}
	const reversed = loadReportBudgets({ PI_CODEX_MIN_REPORT_CHARS: "32001", PI_CODEX_MAX_INLINE_REPORT_CHARS: "32000" });
	assert.equal(reversed.status, 1);
	assert.match(reversed.stderr, /PI_CODEX_MIN_REPORT_CHARS must not exceed PI_CODEX_MAX_INLINE_REPORT_CHARS/);
});
