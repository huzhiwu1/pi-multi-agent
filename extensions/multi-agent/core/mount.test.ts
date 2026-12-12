/**
 * mount 清理契约（B4：注入退役，mount=none 默认）。
 *
 * 锁住的行为：
 * 1. 清理是 marker 驱动的——只收 Pi 自己记录过的软链/托管文件；旧/未知 marker 视为用户所有，
 *    只报 conflict 绝不删（反例断言在下面每条用例里）。
 * 2. 清理幂等：apply 之后再 plan 必须为空（"跑两遍第二遍无变更"）。
 * 3. apply 前备份：manifest 存 before 字节与软链 {target, identity}。
 * 4. MCP 投递只走 withMcp 名单：未声明不投递；未知名字在派发边界报错。
 * 5. codex 的 configDir 直通 CODEX_HOME 前必须确认 auth.json 存在。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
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
	backupMountChanges,
	checkMcpRequest,
	planMcpBlocks,
	planSkillMounts,
	prepareQoderMcp,
	qoderMountPath,
	resolveCodexLaunchHome,
	type MountMode,
	type MountTarget,
} from "./mount.js";

function write(path: string, data: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data);
}

/** 悬空软链的存在性判定：existsSync 会**跟随**链接（源已删就返回 false），
 *  而这里要问的是"这条链接还在不在"，只能用 lstat（不跟随）。 */
function linkExists(path: string): boolean {
	return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function fixture(context: TestContext, agent: MountTarget["agent"] = "codex") {
	const root = mkdtempSync(join(tmpdir(), "pi-mount-test-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "pi");
	const configDir = join(root, agent);
	const target: MountTarget = { agent, configDir, qoderMcpPath: qoderMountPath(agentDir, "review") };
	const skills = join(configDir, agent === "codex" ? "plugins/pi-bundle/skills" : "skills");
	const markerDir = join(configDir, ".pi-multi-agent/skill-links");
	const source = (name: string) => join(agentDir, "skills", name);
	const addSkill = (name: string) => write(join(source(name), "SKILL.md"), "# Pi skill\n");
	const setMcp = (servers: object) => write(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: servers }));
	// 模拟旧版 sync 注入留下的产物：软链 + marker（identity 计算与 core/mount.ts readState 一致）。
	const legacySkillLink = (name: string) => {
		const link = join(skills, name);
		mkdirSync(dirname(link), { recursive: true });
		symlinkSync(source(name), link, "dir");
		const metadata = lstatSync(link, { bigint: true });
		const identity = `${metadata.dev}:${metadata.ino}:${metadata.birthtimeNs}`;
		write(join(markerDir, name), `${JSON.stringify({ target: source(name), identity }, null, 2)}\n`);
	};
	const legacyCodexBlocks = () => {
		write(
			join(configDir, ".agents/plugins/marketplace.json"),
			`${JSON.stringify({ _piManaged: true, name: "pi-local", plugins: [] }, null, 2)}\n`,
		);
		write(
			join(configDir, "plugins/pi-bundle/.codex-plugin/plugin.json"),
			`${JSON.stringify({ _piManaged: true, name: "pi-bundle" }, null, 2)}\n`,
		);
		write(
			join(configDir, "config.toml"),
			[
				"# User settings\r",
				'model = "custom"',
				"# >>> pi-multi-agent managed (generated, do not edit) >>>",
				"[marketplaces.pi-local]",
				"# <<< pi-multi-agent managed <<<",
				"",
			].join("\n"),
		);
	};
	const legacyQoderMount = (servers: object) =>
		write(target.qoderMcpPath, `${JSON.stringify({ _piManaged: true, mcpServers: servers }, null, 2)}\n`);
	const cleanup = (mode: MountMode) => {
		applyMcpBlocks(planMcpBlocks(target));
		applySkillMounts(planSkillMounts(target, mode));
	};
	return {
		root,
		agentDir,
		configDir,
		target,
		skills,
		markerDir,
		source,
		addSkill,
		setMcp,
		legacySkillLink,
		legacyCodexBlocks,
		legacyQoderMount,
		cleanup,
	};
}

test("unmount 清走 codex 存量注入产物，托管块外的用户字节原样保留，第二遍无变更", (context) => {
	const setup = fixture(context);
	setup.addSkill("review");
	setup.legacySkillLink("review");
	setup.legacyCodexBlocks();
	const mcp = planMcpBlocks(setup.target);
	const skills = planSkillMounts(setup.target, "unmount");
	assert.deepEqual(
		mcp.map(({ action }) => action),
		["delete", "delete", "update"],
	);
	assert.deepEqual(
		skills.map(({ action }) => action),
		["delete"],
	);
	const backup = backupMountChanges(setup.target, [...skills, ...mcp]);
	assert.ok(backup);
	applyMcpBlocks(mcp);
	applySkillMounts(skills);
	assert.equal(readFileSync(join(setup.configDir, "config.toml"), "utf8"), '# User settings\r\nmodel = "custom"');
	assert.equal(existsSync(join(setup.configDir, ".agents/plugins/marketplace.json")), false);
	assert.equal(existsSync(join(setup.configDir, "plugins/pi-bundle/.codex-plugin/plugin.json")), false);
	assert.equal(existsSync(join(setup.skills, "review")), false);
	assert.equal(existsSync(join(setup.markerDir, "review")), false);
	// 幂等：清理后再 plan 必须为空（验收口径「跑两遍第二遍无变更」）
	assert.deepEqual(planMcpBlocks(setup.target), []);
	assert.deepEqual(planSkillMounts(setup.target, "unmount"), []);
	// 备份 manifest 存 before 字节与软链身份，是清理唯一的回滚依据
	const manifest = JSON.parse(readFileSync(backup, "utf8"));
	const tomlEntry = manifest.entries.find((entry: { path: string }) => entry.path.endsWith("config.toml"));
	assert.match(tomlEntry.before.content, /pi-multi-agent managed/);
	assert.match(tomlEntry.before.content, /model = "custom"/);
	const skillEntry = manifest.entries.find((entry: { kind: string }) => entry.kind === "skill");
	assert.equal(skillEntry.before.target, setup.source("review"));
	assert.match(skillEntry.before.identity, /^\d+:\d+:\d+$/);
});

test("prune 只收源已消失的悬空软链，源还在的链接与用户链接都不动", (context) => {
	const setup = fixture(context);
	setup.addSkill("obsolete");
	setup.addSkill("needed");
	setup.legacySkillLink("obsolete");
	setup.legacySkillLink("needed");
	rmSync(setup.source("obsolete"), { recursive: true });
	const prune = planSkillMounts(setup.target, "prune");
	assert.deepEqual(
		prune.map(({ path }) => path),
		[join(setup.skills, "obsolete")],
	);
	applySkillMounts(prune);
	assert.equal(linkExists(join(setup.skills, "obsolete")), false, "悬空链接必须真的被删（existsSync 在这里恒为 false，测不出区别）");
	assert.equal(readlinkSync(join(setup.skills, "needed")), setup.source("needed"));
	assert.deepEqual(planSkillMounts(setup.target, "prune"), []);
	// unmount 才收走源仍存在的链接
	const unmount = planSkillMounts(setup.target, "unmount");
	assert.deepEqual(
		unmount.map(({ path }) => path),
		[join(setup.skills, "needed")],
	);
});

test("用户软链、被替换的软链与未知 marker 一律 conflict，绝不删除", (context) => {
	const setup = fixture(context, "qoder");
	setup.addSkill("user-link");
	setup.addSkill("replaced");
	// Pi 记录过、但用户把软链换成了指向别处：identity/target 对不上 → conflict
	setup.legacySkillLink("replaced");
	rmSync(join(setup.skills, "replaced"));
	symlinkSync(setup.source("user-link"), join(setup.skills, "replaced"), "dir");
	// 用户自己建的软链（没有 Pi marker）：marker 驱动清理根本看不见它
	symlinkSync(setup.source("user-link"), join(setup.skills, "user-link"), "dir");
	// 未知 marker（认不出内容）+ 对应软链缺失：视为用户所有
	write(join(setup.markerDir, "ghost"), "not-json");
	const manual = join(setup.skills, "manual", "SKILL.md");
	write(manual, "user skill");
	const actions = planSkillMounts(setup.target, "unmount");
	assert.deepEqual(
		actions.map(({ action }) => action),
		["conflict", "conflict"],
	);
	assert.deepEqual(actions.map(({ path }) => path).sort(), [join(setup.skills, "ghost"), join(setup.skills, "replaced")].sort());
	applySkillMounts(actions);
	assert.equal(readlinkSync(join(setup.skills, "user-link")), setup.source("user-link"));
	assert.equal(readlinkSync(join(setup.skills, "replaced")), setup.source("user-link"));
	assert.equal(readFileSync(join(setup.markerDir, "ghost"), "utf8"), "not-json");
	assert.equal(readFileSync(manual, "utf8"), "user skill");
});

test("qoder 存量挂载文件带 Pi 标记才删；用户文件只报 conflict 且字节不动", (context) => {
	const setup = fixture(context, "qoder");
	setup.legacyQoderMount({ files: { command: "node" } });
	const actions = planMcpBlocks(setup.target);
	assert.deepEqual(
		actions.map(({ action }) => action),
		["delete"],
	);
	applyMcpBlocks(actions);
	assert.equal(existsSync(setup.target.qoderMcpPath), false);
	assert.deepEqual(planMcpBlocks(setup.target), []);
	write(setup.target.qoderMcpPath, '{"mcpServers":{}}');
	const conflictActions = planMcpBlocks(setup.target);
	assert.deepEqual(
		conflictActions.map(({ action }) => action),
		["conflict"],
	);
	applyMcpBlocks(conflictActions);
	assert.equal(readFileSync(setup.target.qoderMcpPath, "utf8"), '{"mcpServers":{}}');
});

test("withMcp 校验：未知名字报错、未审核不候选、明文秘密被拒且不泄露值", (context) => {
	const setup = fixture(context, "qoder");
	setup.setMcp({ files: { command: "node" }, skipped: { command: "node", trust: "unreviewed" } });
	assert.equal(checkMcpRequest(setup.agentDir, ["files"]), undefined);
	assert.match(checkMcpRequest(setup.agentDir, ["files", "nope"]) ?? "", /nope/);
	assert.match(checkMcpRequest(setup.agentDir, ["skipped"]) ?? "", /skipped/);
	const token = "fixture-plaintext-secret";
	setup.setMcp({ leaky: { command: "node", env: { API_TOKEN: token } } });
	const refused = checkMcpRequest(setup.agentDir, ["leaky"]);
	assert.ok(refused?.includes("${ENV}"), "拒绝原因要指向 ${ENV} 引用写法");
	assert.ok(!String(refused).includes(token), "错误信息不许回显明文秘密");
});

test("Qoder exec 与 SDK 消费同一份按名单过滤的 per-attempt 快照；未声明不投递", (context) => {
	const setup = fixture(context, "qoder");
	const script = join(setup.root, "server.cjs");
	write(script, "process.stdout.write(process.env.API_TOKEN ?? '');");
	const files = { command: process.execPath, args: [script], env: { API_TOKEN: "${ACCESS_TOKEN}" } };
	setup.setMcp({ files, other: { command: "node" }, skipped: { command: "node", trust: "unreviewed" } });
	const runDir = join(setup.root, "run");
	// 反向断言：不声明 withMcp 就一个 MCP 都不投递（mount=none 默认）
	assert.equal(prepareQoderMcp(setup.agentDir, runDir, []), undefined);
	const snapshot = prepareQoderMcp(setup.agentDir, runDir, ["files"]);
	assert.ok(snapshot);
	assert.deepEqual(Object.keys(snapshot.servers), ["files"], "名单外的 server 不许混进快照");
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
		{ profile: "review", pathToQoderCLIExecutable: "/test/qoderclicn", mcpServers: snapshot.servers },
		{},
	);
	const snapshotJson = JSON.parse(readFileSync(snapshot.path, "utf8"));
	assert.deepEqual(options.mcpServers, snapshotJson.mcpServers);
	assert.ok(snapshot.servers.files.args?.includes(JSON.stringify(files.env)));
	const probe = spawnSync(snapshot.servers.files.command, snapshot.servers.files.args, {
		env: { ACCESS_TOKEN: "fixture-credential" },
		encoding: "utf8",
	});
	assert.equal(probe.status, 0);
	assert.equal(probe.stdout, "fixture-credential");
	assert.equal(options.strictMcpConfig, false);
	// 幂等：同一 attemptDir 重复 prepare，快照字节不变
	prepareQoderMcp(setup.agentDir, runDir, ["files"]);
	assert.deepEqual(JSON.parse(readFileSync(snapshot.path, "utf8")), snapshotJson);
});

test("resolveCodexLaunchHome：configDir 有 auth.json 才直通，否则退回默认 home", (context) => {
	const setup = fixture(context);
	assert.equal(resolveCodexLaunchHome(undefined), undefined);
	assert.equal(resolveCodexLaunchHome(setup.configDir), undefined, "没登录过的 configDir 不许直通");
	write(join(setup.configDir, "auth.json"), "{}");
	assert.equal(resolveCodexLaunchHome(setup.configDir), setup.configDir);
});

test("/agent mount --dry-run 不落盘；--apply 先备份，跑第二遍无变更且不再备份", async (context) => {
	const setup = fixture(context, "qoder");
	setup.addSkill("obsolete");
	setup.legacySkillLink("obsolete");
	setup.legacyQoderMount({ files: { command: "node" } });
	rmSync(setup.source("obsolete"), { recursive: true });
	let mountCommand: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	const cli = {
		registerCommand: (name: string, command: typeof mountCommand) => {
			if (name === "agent") mountCommand = command;
		},
	};
	const router = createCommandRouter();
	registerMountCommand(router.agent, () => setup.target);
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
	const handlerArgs = commandContext as Parameters<typeof mountCommand.handler>[1];
	await mountCommand.handler("mount --dry-run", handlerArgs);
	assert.match(output, /^挂载计划（dry-run）/);
	assert.match(output, /^删除 /m);
	assert.equal(linkExists(join(setup.skills, "obsolete")), true, "dry-run 不许落盘");
	assert.equal(existsSync(setup.target.qoderMcpPath), true);
	await mountCommand.handler("mount --apply --prune", handlerArgs);
	assert.match(output, /^挂载执行结果/);
	assert.match(output, /备份：/);
	assert.equal(linkExists(join(setup.skills, "obsolete")), false);
	assert.equal(linkExists(setup.target.qoderMcpPath), false);
	const backups = () => readdirSync(setup.configDir, { recursive: false }).filter((name) => String(name).startsWith("backup-"));
	const backupCount = backups().length;
	assert.equal(backupCount, 1);
	await mountCommand.handler("mount --apply", handlerArgs);
	assert.match(output, /没有变更/);
	assert.equal(backups().length, backupCount, "无变更时不许再建备份目录");
	// 退役旗标不再被接受
	await mountCommand.handler("mount --check", handlerArgs);
	assert.match(output, /^用法：/);
	context.diagnostic(output.replaceAll(setup.root, "<fixture>"));
});
