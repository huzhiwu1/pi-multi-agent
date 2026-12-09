import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "setup-menu-"));
test.after(() => rmSync(directory, { recursive: true, force: true }));
process.env.PI_AGENT_DIR = directory;
const configPath = join(directory, "agents.json");

const { PROVIDERS } = await import("../core/providers.js");
const { runSetupMenu } = await import("./setup-menu.js");

const qoder = PROVIDERS.find((entry) => entry.id === "qoder-cn")!;

function seed(config: unknown): void {
	writeFileSync(configPath, JSON.stringify(config));
}
type SavedProfile = { transport?: string; configDir?: string; env?: Record<string, string> };
function read(): { profiles: Record<string, SavedProfile>; defaults?: Record<string, string> } {
	return JSON.parse(readFileSync(configPath, "utf8"));
}

/** 按顺序喂 select/input 的答案，并记录问了什么 */
function ctxWith(answers: (string | undefined)[]) {
	const queue = [...answers];
	const asked: string[] = [];
	const ctx = {
		hasUI: true,
		ui: {
			async select(title: string, options: string[]) {
				asked.push(`${title}:${options.length}`);
				return queue.shift();
			},
			async input(title: string) {
				asked.push(`input:${title}`);
				return queue.shift();
			},
			notify() {},
		},
	};
	return { ctx, asked };
}

// 状态表由命令层提供：菜单只管编排，这里用一个可断言的占位
const statusText = () => "status-table";
const persistPat = (name: string, token: string) => {
	const config = read();
	config.profiles[name].env = { QODERCN_PERSONAL_ACCESS_TOKEN: token };
	seed(config);
	return true;
};

test("菜单第一项就是状态表（新用户不用记 --check）", async () => {
	seed({ profiles: { "qoder-a": { agent: "qoder", configDir: join(directory, "a") } } });
	const { ctx } = ctxWith(["查看状态（安装 / 登录 / 认证来源 / 模型数）"]);
	assert.equal(await runSetupMenu({ ctx, provider: qoder, statusText, persistPat }), "status-table");
});

test("配 PAT：先选账户再问 token，写进选中的那个账户", async () => {
	seed({
		profiles: {
			"qoder-a": { agent: "qoder", configDir: join(directory, "a") },
			"qoder-b": { agent: "qoder", configDir: join(directory, "b") },
		},
	});
	const { ctx, asked } = ctxWith(["配 PAT（粘贴一次，写进账户）", "qoder-b · CLI 默认", "pt-bbbbbbbbbbbbbbbbbbbbbbbb"]);
	const result = await runSetupMenu({ ctx, provider: qoder, statusText, persistPat });
	assert.match(result!, /已把 PAT（pt-bb…bbbb）持久写入 qoder-b\.env/);
	assert.match(asked[1], /^给哪个账户配 PAT？:3$/); // 两个账户 + 「← 返回上一步」
	assert.equal(read().profiles["qoder-b"].env?.QODERCN_PERSONAL_ACCESS_TOKEN, "pt-bbbbbbbbbbbbbbbbbbbbbbbb");
});

test("添加账户（手动目录）：名字从目录推导，并设为默认", async () => {
	seed({ profiles: {} });
	const { ctx } = ctxWith(["添加账户（手动填目录）", "~/.qoder-cn-c"]);
	const result = await runSetupMenu({ ctx, provider: qoder, statusText, persistPat });
	assert.match(result!, /qoder-cn-c 已添加/);
	const saved = read();
	assert.equal(saved.profiles["qoder-cn-c"].configDir, "~/.qoder-cn-c");
	assert.equal(saved.defaults?.qoder, "qoder-cn-c");
});

test("添加账户（扫描）：已注册的目录不再出现在候选里", async () => {
	seed({ profiles: { "qoder-a": { agent: "qoder", configDir: "/tmp/known-a" } } });
	const { ctx } = ctxWith(["添加账户（自动扫描已登录目录）", "qoder-b  /tmp/fresh-b"]);
	const scanDirs = () => [
		{ dir: "/tmp/known-a", name: "qoder-a" },
		{ dir: "/tmp/fresh-b", name: "qoder-b" },
	];
	const result = await runSetupMenu({ ctx, provider: qoder, statusText, persistPat, scanDirs });
	assert.match(result!, /qoder-b 已添加/);
	assert.ok(!result!.includes("known-a"));
});

test("配 PAT 时可以退回主菜单，而不是退出整个交互", async () => {
	seed({ profiles: { "qoder-a": { agent: "qoder", configDir: join(directory, "a") } } });
	// 配 PAT → 账户步选"返回" → 回主菜单 → 选状态表
	const { ctx } = ctxWith(["配 PAT（粘贴一次，写进账户）", "← 返回上一步", "查看状态（安装 / 登录 / 认证来源 / 模型数）"]);
	assert.equal(await runSetupMenu({ ctx, provider: qoder, statusText, persistPat }), "status-table");
});

test("切换默认 / 改传输 / 删除都要显式确认，Esc 一律不写盘", async () => {
	seed({
		profiles: {
			"qoder-a": { agent: "qoder", configDir: join(directory, "a") },
			"qoder-b": { agent: "qoder", configDir: join(directory, "b") },
		},
		defaults: { qoder: "qoder-a" },
	});
	const before = readFileSync(configPath, "utf8");

	assert.equal(await runSetupMenu({ ctx: ctxWith([undefined]).ctx, provider: qoder, statusText, persistPat }), undefined);
	assert.equal(readFileSync(configPath, "utf8"), before);

	// 删除需要二次确认：第一下选"保留"不该写盘
	await runSetupMenu({ ctx: ctxWith(["删除账户", "qoder-a", "保留"]).ctx, provider: qoder, statusText, persistPat });
	assert.equal(readFileSync(configPath, "utf8"), before);

	const transport = await runSetupMenu({
		ctx: ctxWith(["改传输（exec / sdk / auto）", "qoder-a · 当前 auto", "sdk（走 SDK，需要 PAT）"]).ctx,
		provider: qoder,
		statusText,
		persistPat,
	});
	assert.match(transport!, /qoder-a: transport 已设为 sdk/);
	assert.equal(read().profiles["qoder-a"].transport, "sdk");

	const switched = await runSetupMenu({
		ctx: ctxWith(["切换默认账户", "qoder · qoder-b · CLI 默认（当前默认）"].slice(0, 1).concat([])).ctx,
		provider: qoder,
		statusText,
		persistPat,
	});
	assert.equal(switched, undefined);
});

test("手填目录带 ~ 时，身份探测用展开后的绝对路径（否则 CLI 会在 cwd 建字面量 ~ 目录）", async () => {
	seed({ profiles: {} });
	// 假 CLI 把收到的 --config-dir 记下来，用来断言我们传了什么
	const seen = join(directory, "seen-configdir.txt");
	const fake = join(directory, "qoder-record");
	writeFileSync(
		fake,
		`#!${process.execPath}
const fs = require("node:fs");
const i = process.argv.indexOf("--config-dir");
if (i > 0) fs.writeFileSync(${JSON.stringify(seen)}, process.argv[i + 1]);
console.log("Username: 测试账户");
process.exit(0);
`,
		{ mode: 0o700 },
	);
	// 身份探测走 resolveBin("qoder")：用环境变量把这台机器上真实的 qoderclicn 换掉，测试才不受本机安装影响
	process.env.PI_QODER_BIN = fake;
	try {
		const { ctx } = ctxWith(["添加账户（手动填目录）", "~/qoder-recorded"]);
		await runSetupMenu({ ctx, provider: qoder, statusText, persistPat });
	} finally {
		delete process.env.PI_QODER_BIN;
	}
	assert.equal(readFileSync(seen, "utf8").startsWith("/"), true);
	assert.equal(readFileSync(seen, "utf8").includes("~"), false);
});
