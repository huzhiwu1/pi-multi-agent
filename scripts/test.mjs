import * as os from "node:os";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Compilation emits ES modules outside the repo; provide their package boundary.
// 输出目录可用 PI_TEST_OUT 覆盖：并行派单时两个写者各用各的目录，
// 否则互相 rm -rf 会产出假失败（实测：同一份代码在两个 worktree 同时跑闸门，结果互毁）。
const output = process.env.PI_TEST_OUT ?? "/tmp/pi-multi-agent-test";
writeFileSync(join(output, "package.json"), '{"type":"module"}\n');
// 产物在 /tmp，Node 解析不到仓库里的依赖。把仓库 node_modules 整体软链进输出目录：
// typebox、@earendil-works/pi-durable 以及今后任何新依赖都能直接解析，不必逐包探测。
// 不把 outDir 移回仓库内：很多用例靠 import.meta.url 推算仓库根，移了会成片红。
const repoNodeModules = fileURLToPath(new URL("../node_modules", import.meta.url));
const linkedNodeModules = join(output, "node_modules");
// 重复跑同一目录时会命中旧链接（EEXIST），且链接目标随依赖变化；重建而不是跳过。
// 用 rmSync 而不是 unlinkSync：旧版本在这里建过真实目录（内含 typebox 链接），unlink 对目录会抛 EISDIR。
rmSync(linkedNodeModules, { recursive: true, force: true });
if (existsSync(repoNodeModules)) symlinkSync(repoNodeModules, linkedNodeModules, "dir");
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
	// 并发上限：node --test 默认按 CPU 核数并行，而本仓有大量"真起子进程 + 计时"的用例
	// （bridge/termination、questions 的 detach、orchestrator 的基线用例…）。满核并行时互相抢 CPU，
	// 结果是同一份代码在 CI/本地随机红两三条、单跑又全绿——实测一周内至少 6 次。
	// 4 是折中：整套仍在 40s 量级，抖动明显下降。需要更快可以 PI_TEST_CONCURRENCY 调大。
	const cpus = os.cpus().length;
	const concurrency = Number(process.env.PI_TEST_CONCURRENCY ?? Math.min(4, Math.max(2, Math.floor(cpus / 2))));
	// 测试必须自带"已登录的 codex"，不能依赖跑测试那台机器：
	// 删掉 exec 传输后，codex 派发只剩 app-server，而未登录会被硬失败（transport.ts:156 只查 auth.json 非空）。
	// 于是同一份代码在"登录过的本机"全绿、在 CI（无 ~/.codex）整片红——2026-12-13 的 27 条红就是这么来的。
	// 这里给一个临时 CODEX_HOME + 占位 auth.json：不碰任何真实凭据，也让两处（本地/CI）走同一条路。
	const codexHome = join(agentDir, "codex-home");
	mkdirSync(codexHome, { recursive: true });
	writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "test-placeholder" }));

	const result = spawnSync(process.execPath, ["--test", `--test-concurrency=${concurrency}`, ...files], {
		stdio: "inherit",
		env: {
			...process.env,
			CODEX_HOME: codexHome,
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
