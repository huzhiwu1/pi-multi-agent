import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// Compilation emits ES modules outside the repo; provide their package boundary.
const output = "/tmp/pi-multi-agent-test";
writeFileSync(join(output, "package.json"), '{"type":"module"}\n');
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
			PI_CODEX_WIDGET_ROWS: "6",
		},
	});
	process.exitCode = result.status ?? 1;
} finally {
	rmSync(agentDir, { recursive: true, force: true });
}
