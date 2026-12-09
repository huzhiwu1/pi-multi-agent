import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// Compilation emits ES modules outside the repo; provide their package boundary.
const output = "/tmp/pi-multi-agent-test";
writeFileSync(join(output, "package.json"), '{"type":"module"}\n');
// 产物在 /tmp，Node 解析不到仓库外的 typebox；它是 Pi 提供的包，从各安装渠道探测后链接进去。
// 少了这一步，任何 import "typebox" 的模块（registerTool 的 schema）都会在加载阶段失败。
const findTypebox = () => {
	const pnpmRoots = [
		join(homedir(), "Library/pnpm/global/5/.pnpm"),
		join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "pnpm/global/5/.pnpm"),
		join(homedir(), ".pnpm/global/5/.pnpm"),
	];
	for (const root of pnpmRoots) {
		if (!existsSync(root)) continue;
		const hit = readdirSync(root).find((entry) => entry.startsWith("typebox@"));
		if (hit) return join(root, hit, "node_modules/typebox");
	}
	const npmRoot = spawnSync("npm", ["root", "-g"], { encoding: "utf8" }).stdout?.trim();
	return npmRoot && existsSync(join(npmRoot, "typebox")) ? join(npmRoot, "typebox") : undefined;
};
const typebox = findTypebox();
if (typebox) {
	mkdirSync(join(output, "node_modules"), { recursive: true });
	const link = join(output, "node_modules", "typebox");
	// 重复跑同一目录时会命中旧链接（EEXIST）；目标随 pnpm 版本变，重建而不是跳过。
	try {
		lstatSync(link);
		unlinkSync(link);
	} catch {
		/* 首次跑：还没有链接 */
	}
	symlinkSync(typebox, link, "dir");
}
const agentDir = mkdtempSync(join(tmpdir(), "codex-bridge-test-"));
try {
	// 递归收集：扩展已按 core/bridge/run/store/ui 分层，测试也在子目录里
	const collect = (dir) =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory() ? collect(join(dir, entry.name)) : entry.name.endsWith(".test.js") ? [join(dir, entry.name)] : [],
		);
	// 收集全部编译产物的测试，不再只收 codex/ —— 否则 providers/ 与 plan-* 的单测永远不会被执行
	// （实测：新增的 providers/shared.test.ts 一直没跑，直到把范围放宽才发现）。
	const files = collect(output).sort();
	if (!files.length) throw new Error("No compiled tests found");
	// collect 返回的已是绝对路径，不要再 join 一次（否则会拼成 codex/tmp/...）
	const result = spawnSync(process.execPath, ["--test", ...files], {
		stdio: "inherit",
		env: {
			...process.env,
			PI_AGENT_DIR: agentDir,
			PI_CODEX_RUNS_DIR: join(agentDir, "runs"),
			PI_CODEX_WORKTREE_DIR: join(agentDir, "worktrees"),
			PI_CODEX_STRUCTURED: "1",
			PI_CODEX_WIDGET: "1",
		},
	});
	process.exitCode = result.status ?? 1;
} finally {
	rmSync(agentDir, { recursive: true, force: true });
}
