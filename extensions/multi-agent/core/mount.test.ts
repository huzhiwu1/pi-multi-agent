import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { createCommandRouter } from "../ui/command-router.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildArgv } from "./argv.js";
import { buildQoderQueryOptions } from "../bridge/sdk-qoder.js";
import { registerMountCommand } from "../ui/mount-command.js";
import {
	applyMcpBlocks,
	applySkillMounts,
	planMcpBlocks,
	planSkillMounts,
	prepareQoderMcp,
	qoderMountPath,
	readMountedQoderMcp,
	resolveMountedCodexHome,
	type MountTarget,
} from "./mount.js";

function write(path: string, data: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data);
}

function fixture(context: TestContext, agent: MountTarget["agent"] = "codex") {
	const root = mkdtempSync(join(tmpdir(), "pi-mount-test-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "pi");
	const configDir = join(root, agent);
	const target: MountTarget = { agent, configDir, qoderMcpPath: qoderMountPath(agentDir, "review") };
	const skills = join(configDir, agent === "codex" ? "plugins/pi-bundle/skills" : "skills");
	const source = (name: string) => join(agentDir, "skills", name);
	const addSkill = (name: string) => write(join(source(name), "SKILL.md"), "# Pi skill\n");
	const setMcp = (servers: object) => write(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
	const mount = () => {
		applyMcpBlocks(planMcpBlocks(agentDir, target));
		applySkillMounts(planSkillMounts(agentDir, target));
	};
	return { root, agentDir, configDir, target, skills, source, addSkill, setMcp, mount };
}

test("mount adds a Codex marketplace, plugin, skill link, and managed MCP block", (context) => {
	const setup = fixture(context);
	setup.addSkill("review");
	setup.setMcp({ files: { command: "node", args: ["server.js"], env: { ACCESS_TOKEN: "${ACCESS_TOKEN}" } } });
	setup.mount();
	assert.equal(readlinkSync(join(setup.skills, "review")), setup.source("review"));
	assert.equal(resolveMountedCodexHome(setup.configDir), setup.configDir);
	const catalog = JSON.parse(readFileSync(join(setup.configDir, ".agents/plugins/marketplace.json"), "utf8"));
	assert.equal(catalog.plugins[0].source.path, "./plugins/pi-bundle");
	const config = readFileSync(join(setup.configDir, "config.toml"), "utf8");
	assert.match(config, /\[plugins\."pi-bundle@pi-local"\]/);
	assert.match(config, /\[mcp_servers.files\]/);
	assert.match(config, /env_vars = \["ACCESS_TOKEN"\]/);
});

test("unmarked skills and configuration report conflicts without replacement", (context) => {
	const setup = fixture(context, "qoder");
	setup.addSkill("review");
	setup.addSkill("existing-link");
	const manual = join(setup.skills, "review", "SKILL.md");
	write(manual, "user skill");
	symlinkSync(setup.source("existing-link"), join(setup.skills, "existing-link"));
	write(setup.target.qoderMcpPath, '{"mcpServers":{}}');
	const skills = planSkillMounts(setup.agentDir, setup.target);
	const mcp = planMcpBlocks(setup.agentDir, setup.target);
	assert.deepEqual(
		skills.map(({ action }) => action),
		["conflict", "conflict"],
	);
	assert.deepEqual(
		mcp.map(({ action }) => action),
		["conflict"],
	);
	applySkillMounts(skills);
	applyMcpBlocks(mcp);
	assert.equal(readFileSync(manual, "utf8"), "user skill");
	assert.equal(readFileSync(setup.target.qoderMcpPath, "utf8"), '{"mcpServers":{}}');
});

test("repeated execution is idempotent and deleted MCP servers leave the managed block", (context) => {
	const setup = fixture(context);
	setup.addSkill("review");
	const config = join(setup.configDir, "config.toml");
	const userConfig = '[mcp_servers.user]\r\ncommand = "local"';
	write(config, userConfig);
	setup.setMcp({ files: { command: "node" }, old: { command: "node" } });
	setup.mount();
	assert.deepEqual(planSkillMounts(setup.agentDir, setup.target), []);
	assert.deepEqual(planMcpBlocks(setup.agentDir, setup.target), []);
	setup.setMcp({ files: { command: "node" } });
	applyMcpBlocks(planMcpBlocks(setup.agentDir, setup.target));
	const next = readFileSync(config, "utf8");
	assert.ok(next.startsWith(userConfig));
	assert.doesNotMatch(next, /mcp_servers\.old/);
	assert.equal(next.match(/managed \(generated/g)?.length, 1);
});

test("prune removes a dangling owned skill and leaves the remaining links", (context) => {
	const setup = fixture(context);
	setup.addSkill("obsolete");
	setup.addSkill("needed");
	setup.mount();
	rmSync(setup.source("obsolete"), { recursive: true });
	assert.equal(readlinkSync(join(setup.skills, "obsolete")), setup.source("obsolete"));
	assert.deepEqual(planSkillMounts(setup.agentDir, setup.target), []);
	const prune = planSkillMounts(setup.agentDir, setup.target, "prune");
	assert.deepEqual(
		prune.map(({ action }) => action),
		["delete"],
	);
	applySkillMounts(prune);
	assert.throws(() => readlinkSync(join(setup.skills, "obsolete")), { code: "ENOENT" });
	assert.equal(readlinkSync(join(setup.skills, "needed")), setup.source("needed"));
});

test("unmount restores outside TOML bytes and preserves a user's skills and links", (context) => {
	const setup = fixture(context);
	const config = join(setup.configDir, "config.toml");
	const userConfig = '# User settings\r\nmodel = "custom"';
	write(config, userConfig);
	setup.addSkill("mounted");
	setup.addSkill("user-link");
	setup.mount();
	const replaced = join(setup.skills, "user-link");
	rmSync(replaced);
	symlinkSync(setup.source("user-link"), replaced);
	const manual = join(setup.skills, "manual", "SKILL.md");
	write(manual, "user skill");
	applyMcpBlocks(planMcpBlocks(setup.agentDir, setup.target, "unmount"));
	applySkillMounts(planSkillMounts(setup.agentDir, setup.target, "unmount"));
	assert.equal(readFileSync(config, "utf8"), userConfig);
	assert.equal(readFileSync(manual, "utf8"), "user skill");
	assert.equal(readlinkSync(replaced), setup.source("user-link"));
	assert.equal(existsSync(join(setup.skills, "mounted")), false);
	assert.equal(resolveMountedCodexHome(setup.configDir), undefined);
});

test("mount refuses plaintext MCP env secrets without exposing the value or creating output", (context) => {
	for (const agent of ["codex", "qoder"] as const) {
		const setup = fixture(context, agent);
		const token = "fixture-plaintext-secret";
		setup.setMcp({ files: { command: "node", env: { API_TOKEN: token } } });
		assert.throws(
			() => setup.mount(),
			(error: Error) => error.message.includes("${ENV}") && !error.message.includes(token),
		);
		assert.equal(existsSync(agent === "codex" ? setup.configDir : setup.target.qoderMcpPath), false);
	}
});

test("Qoder exec and SDK consume the same marked per-attempt MCP snapshot", (context) => {
	const setup = fixture(context, "qoder");
	const script = join(setup.root, "server.cjs");
	write(script, "process.stdout.write(process.env.API_TOKEN ?? '');");
	const files = { command: process.execPath, args: [script], env: { API_TOKEN: "${ACCESS_TOKEN}" } };
	setup.setMcp({ files, skipped: { command: "node", trust: "unreviewed" } });
	setup.mount();
	const runDir = join(setup.root, "run");
	const snapshot = prepareQoderMcp(setup.agentDir, "review", runDir);
	assert.ok(snapshot);
	const { argv } = buildArgv("qoder", {
		cwd: setup.root,
		runDir,
		prompt: "test",
		sandboxKey: "workspace",
		sandboxMode: "workspace-write",
		worktree: false,
		mountedMcpConfig: snapshot.path,
	});
	const index = argv.indexOf("--mcp-config");
	// 默认不 strict：strict 会屏蔽用户自己的 MCP（browser/搜索），研究类任务直接不可用
	assert.deepEqual(argv.slice(index, index + 2), ["--mcp-config", snapshot.path]);
	assert.equal(argv.includes("--strict-mcp-config"), false);
	const options = buildQoderQueryOptions(
		{ cwd: setup.root, prompt: "test", sandbox: "workspace" },
		{
			profile: "review",
			pathToQoderCLIExecutable: "/test/qoderclicn",
			mcpServers: snapshot.servers,
		},
		{},
	);
	const snapshotJson = JSON.parse(readFileSync(snapshot.path, "utf8"));
	assert.deepEqual(options.mcpServers, snapshotJson.mcpServers);
	assert.deepEqual(Object.keys(snapshot.servers), ["files"]);
	assert.ok(snapshot.servers.files.args?.includes(JSON.stringify(files.env)));
	assert.doesNotMatch(readFileSync(snapshot.path, "utf8"), /fixture-credential/);
	const probe = spawnSync(snapshot.servers.files.command, snapshot.servers.files.args, {
		env: { ACCESS_TOKEN: "fixture-credential" },
		encoding: "utf8",
	});
	assert.equal(probe.status, 0);
	assert.equal(probe.stdout, "fixture-credential");
	// 默认不收紧：让 SDK 合并用户自己的 MCP；需要隔离时用 PI_MULTI_AGENT_STRICT_MCP=1
	assert.equal(options.strictMcpConfig, false);
	applyMcpBlocks(planMcpBlocks(setup.agentDir, setup.target, "unmount"));
	assert.equal(prepareQoderMcp(setup.agentDir, "review", join(setup.root, "next-run")), undefined);
	assert.deepEqual(JSON.parse(readFileSync(snapshot.path, "utf8")), snapshotJson);
});

test("/agent-mount --dry-run shows all four action classes without writing", async (context) => {
	const setup = fixture(context, "qoder");
	setup.addSkill("obsolete");
	setup.setMcp({ files: { command: "node" } });
	setup.mount();
	rmSync(setup.source("obsolete"), { recursive: true });
	setup.addSkill("new");
	setup.addSkill("user");
	write(join(setup.skills, "user", "SKILL.md"), "user skill");
	setup.setMcp({ files: { command: "node", args: ["server.js"] } });
	let mountCommand: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	const cli = {
		registerCommand: (name: string, command: typeof mountCommand) => {
			if (name === "agent") mountCommand = command;
		},
	};
	const router = createCommandRouter();
	registerMountCommand(router.agent, () => setup.target, setup.agentDir);
	const unexpectedDispatch = async () => assert.fail("mount should not dispatch tasks");
	router.register(cli, unexpectedDispatch, unexpectedDispatch);
	let output = "";
	assert.ok(mountCommand);
	const commandContext = {
		ui: {
			notify: (message: string) => {
				output = message;
			},
		},
	};
	await mountCommand.handler("mount --dry-run --prune", commandContext as Parameters<typeof mountCommand.handler>[1]);
	assert.match(output, /^挂载计划（dry-run）/);
	for (const action of ["新增", "更新", "冲突", "删除"]) assert.match(output, new RegExp(`^${action} `, "m"));
	assert.equal(existsSync(join(setup.skills, "new")), false);
	assert.equal(readlinkSync(join(setup.skills, "obsolete")), setup.source("obsolete"));
	assert.deepEqual(readMountedQoderMcp(setup.target.qoderMcpPath), { files: { command: "node" } });
	context.diagnostic(output.replaceAll(setup.root, "<fixture>"));
});
