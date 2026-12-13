import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createExtensionState } from "../app/state.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { readReceipt } from "../store/receipt.js";
import { buildBriefing } from "../ui/brief.js";
import { applyInjection, resolveInjection } from "./injection.js";

test("auto and code preserve every baseline brief byte while minimal and review omit policy sections", () => {
	const spec = { task: "Inspect report", acceptance: ["Read the receipt"] };
	const baseline = Buffer.from(buildBriefing(spec, process.cwd()));
	for (const preset of ["auto", "code"] as const) {
		assert.deepEqual(Buffer.from(buildBriefing({ ...spec, inject: preset }, process.cwd())), baseline);
	}
	const minimal = buildBriefing({ ...spec, inject: "minimal" }, process.cwd());
	assert.match(minimal, /Inspect report/);
	assert.doesNotMatch(minimal, /## 2|## 7/);
	const review = buildBriefing({ ...spec, inject: "review" }, process.cwd());
	assert.match(review, /Read the receipt/);
	assert.doesNotMatch(review, /## 3|## 7/);
	const sections = { task: ["task"], acceptance: ["acceptance"], policy: ["policy"] };
	assert.equal(applyInjection(sections, resolveInjection()), sections);
});

test("delegation persists meta.injected and explicitly rejects unsupported skills/MCP passthrough", async (context) => {
	const root = mkdtempSync(join(tmpdir(), "delegation-injection-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const bin = join(root, "fake-codex");
	writeFileSync(
		bin,
		`#!${process.execPath}
console.log(JSON.stringify({type:"turn.completed"}));
`,
		{ mode: 0o755 },
	);
	const { runBatch } = createOrchestrator(createExtensionState().board);
	const base = { task: "Inspect report", transport: "app-server" as const, structured: false, binPath: bin, sandbox: "read" };
	const [run] = await runBatch({ task: { ...base, inject: "minimal" }, baseCwd: process.cwd() });
	context.after(() => {
		if (run.runDir) rmSync(run.runDir, { recursive: true, force: true });
	});
	// 契约变更（C2）：注入配置原先只写进 meta.json；meta 退役后由回执承担（它是唯一真相）。
	assert.deepEqual(readReceipt(run.runDir)?.injected, resolveInjection("minimal"));
	const [blocked] = await runBatch({ task: { ...base, inject: { skills: true, mcp: true } }, baseCwd: process.cwd() });
	context.after(() => {
		if (blocked.runDir) rmSync(blocked.runDir, { recursive: true, force: true });
	});
	assert.match(blocked.error ?? "", /该 agent 不支持 skills\/MCP 透传/);
});
