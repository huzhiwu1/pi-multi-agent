import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { validateArgv } from "./argv-guard.js";
import { probeAgentCapabilities } from "./capabilities.js";

function fixture(context: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "capabilities-test-"));
	context.after(() => rmSync(directory, { recursive: true, force: true }));
	return { directory, bin: join(directory, "agent"), cachePath: join(directory, "cache.json"), agent: "qoder" as const, timeoutMs: 5000 };
}

test("missing executable and timeout leave capabilities unknown", async (context) => {
	const options = fixture(context);
	const missing = await probeAgentCapabilities(options);
	assert.equal(missing.supported, false);
	if (!missing.supported) assert.match(missing.reason, /找不到/);
	writeFileSync(options.bin, "#!/bin/sh\nwhile :; do :; done\n", { mode: 0o700 });
	const timeout = await probeAgentCapabilities({ ...options, timeoutMs: 25 });
	assert.equal(timeout.supported, false);
	if (!timeout.supported) assert.match(timeout.reason, /超时/);
});

function countedProbeFixture(context: TestContext) {
	const options = fixture(context);
	const versionPath = join(options.directory, "version");
	const callLog = join(options.directory, "probe-calls");
	writeFileSync(versionPath, "agent 1.2.3\n");
	writeFileSync(
		options.bin,
		`#!/bin/sh
printf '%s\\n' "$1" >> "${callLog}"
if [ "$1" = "--version" ]; then
	cat "${versionPath}"
else
	printf 'Usage: qoder [options] <prompt>\\nOptions:\\n  -m, --model <name>  Choose model\\n'
fi
`,
		{ mode: 0o700 },
	);
	utimesSync(options.bin, 1000, 1000);
	return { options, versionPath, calls: () => readFileSync(callLog, "utf8").trim().split("\n") };
}

test("capability cache hit spawns zero processes even when external version output changes", async (context) => {
	const { options, versionPath, calls } = countedProbeFixture(context);
	const first = await probeAgentCapabilities(options);
	assert.equal(first.supported && first.root.flags["--model"], 1);
	writeFileSync(versionPath, "agent 1.2.4\n");
	assert.deepEqual(await probeAgentCapabilities(options), first);
	assert.deepEqual(calls(), ["--version", "--help"]);
});

test("executable mtime or size change reruns version and help probes", async (context) => {
	const { options, versionPath, calls } = countedProbeFixture(context);
	assert.equal((await probeAgentCapabilities(options)).supported, true);
	writeFileSync(versionPath, "agent 1.2.4\n");
	utimesSync(options.bin, 2000, 2000);
	const upgraded = await probeAgentCapabilities(options);
	assert.equal(upgraded.supported && upgraded.version, "agent 1.2.4");
	assert.deepEqual(calls(), ["--version", "--help", "--version", "--help"]);

	appendFileSync(options.bin, "\n# binary size change\n");
	utimesSync(options.bin, 2000, 2000);
	assert.deepEqual(await probeAgentCapabilities(options), upgraded);
	assert.deepEqual(calls(), ["--version", "--help", "--version", "--help", "--version", "--help"]);
});

test("probes Codex subcommand help with independent option scopes", async (context) => {
	const options = fixture(context);
	writeFileSync(
		options.bin,
		`#!/bin/sh
case "$*" in
  --version) echo "codex 1.2.3" ;;
  --help) printf 'Usage: codex [COMMAND]\\nCommands:\\n  exec  Execute\\n  app-server  Server\\n' ;;
  "exec --help") printf 'Usage: codex exec [COMMAND]\\nCommands:\\n  resume  Resume\\nOptions:\\n  -s, --sandbox <MODE>  Sandbox\\n' ;;
  "exec resume --help") printf 'Usage: codex exec resume [ID] [PROMPT]\\nOptions:\\n  -m, --model <MODEL>  Model\\n' ;;
esac
`,
		{ mode: 0o700 },
	);
	const capabilities = await probeAgentCapabilities({ ...options, agent: "codex" });
	assert.equal(capabilities.supported, true);
	if (!capabilities.supported) return;
	assert.deepEqual(capabilities.root.commands, ["exec", "app-server"]);
	assert.equal(capabilities.exec?.flags["-s"], 1);
	assert.equal(capabilities.subcommands.resume.flags["-m"], 1);
	assert.equal(capabilities.subcommands.resume.flags["-s"], undefined);
});

test("failed re-probe after cache invalidation skips non-dependent argv validation", async (context) => {
	const { options, versionPath } = countedProbeFixture(context);
	assert.equal((await probeAgentCapabilities(options)).supported, true);
	writeFileSync(versionPath, "unparseable\n");
	utimesSync(options.bin, 2000, 2000);
	const unknown = await probeAgentCapabilities(options);
	assert.equal(unknown.supported, false);
	assert.deepEqual(validateArgv(["prompt"], unknown, "qoder"), {
		ok: true,
		skipped: true,
		reason: "Error: 无法解析 --version 输出",
	});
	assert.equal(validateArgv(["prompt"], unknown, "qoder", ["--required"]).ok, false);
});
