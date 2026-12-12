/**
 * 回归：挂载清理必须幂等、可回滚，且绝不动用户所有的文件（2026-12-12，B4 注入退役）。
 *
 * 背景：mount=none 之前，`/agent mount` 会往 codex/qoder 的 home 注入 marketplace/plugin/
 * config.toml 托管块/skills 软链/qoder 挂载文件。退役后这些存量要靠清理收走，而清理是
 * 不可逆操作——一旦"跑两遍第二遍还有变更"或"误删用户文件"，用户配置就永久损坏。
 *
 * 锁住的契约（不是实现细节）：
 * 1. 对账：apply 一遍后再 plan，动作列表必须为空（磁盘状态 == 期望状态）。
 * 2. 备份先行：apply 产生的每个删除/更新都能在 backup-<ts>/manifest.json 里找到 before 字节。
 * 3. 旧/未知 marker 一律 conflict，用户字节原样保留（反向断言）。
 */
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
	applyMcpBlocks,
	applySkillMounts,
	backupMountChanges,
	planMcpBlocks,
	planSkillMounts,
	qoderMountPath,
	type MountTarget,
} from "../../extensions/multi-agent/core/mount.js";

function write(path: string, data: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data);
}

function legacyCodexHome(root: string): MountTarget {
	const agentDir = join(root, "pi");
	const configDir = join(root, "codex-profile");
	const target: MountTarget = { agent: "codex", configDir, qoderMcpPath: qoderMountPath(agentDir, "review") };
	const skills = join(configDir, "plugins/pi-bundle/skills");
	const markerDir = join(configDir, ".pi-multi-agent/skill-links");
	// 旧版注入产物 1：skills 软链 + Pi marker
	const link = join(skills, "review");
	mkdirSync(dirname(link), { recursive: true });
	const skillSource = join(agentDir, "skills", "review");
	write(join(skillSource, "SKILL.md"), "# Pi skill\n");
	symlinkSync(skillSource, link, "dir");
	const metadata = lstatSync(link, { bigint: true });
	write(
		join(markerDir, "review"),
		`${JSON.stringify({ target: skillSource, identity: `${metadata.dev}:${metadata.ino}:${metadata.birthtimeNs}` }, null, 2)}\n`,
	);
	// 旧版注入产物 2：marketplace / plugin.json / config.toml 托管块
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
			'model = "user"',
			"# >>> pi-multi-agent managed (generated, do not edit) >>>",
			"[marketplaces.pi-local]",
			"# <<< pi-multi-agent managed <<<",
			"",
		].join("\n"),
	);
	// 用户自己的东西：无 marker 软链 + 未知 marker，清理必须绕开
	symlinkSync(skillSource, join(skills, "user-own"), "dir");
	write(join(markerDir, "legacy-unknown"), "old-version-marker");
	return target;
}

test("清理跑两遍：第二遍无变更；备份能对上每个被删/被改的 before 字节；用户文件原样保留", (t) => {
	const root = mkdtempSync(join(tmpdir(), "mount-cleanup-regression-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const target = legacyCodexHome(root);
	const skills = join(target.configDir, "plugins/pi-bundle/skills");

	const firstMcp = planMcpBlocks(target);
	const firstSkills = planSkillMounts(target, "unmount");
	const changes = [...firstSkills, ...firstMcp].filter((entry) => entry.change !== undefined);
	assert.ok(changes.length >= 4, "存量注入产物应被完整发现");
	// legacy-unknown 的 marker 认不出来 → 只能 conflict，绝不进变更集
	assert.ok(firstSkills.some((entry) => entry.action === "conflict" && entry.path.endsWith("legacy-unknown")));

	const backupPath = backupMountChanges(target, [...firstSkills, ...firstMcp]);
	assert.ok(backupPath);
	applyMcpBlocks(firstMcp);
	applySkillMounts(firstSkills);

	// 对账：manifest 里每个条目都对应一个真的消失/被改的路径，且 before 字节可回滚
	const manifest = JSON.parse(readFileSync(backupPath, "utf8"));
	assert.equal(manifest.entries.length, changes.length);
	const tomlEntry = manifest.entries.find((entry: { path: string }) => entry.path.endsWith("config.toml"));
	assert.equal(readFileSync(join(target.configDir, "config.toml"), "utf8"), 'model = "user"');
	assert.match(tomlEntry.before.content, /pi-multi-agent managed/, "备份必须存下改动前的托管块字节");
	const skillEntry = manifest.entries.find((entry: { path: string }) => entry.path.endsWith(join("skills", "review")));
	assert.equal(skillEntry.before.target, join(root, "pi", "skills", "review"));
	assert.match(skillEntry.before.identity, /^\d+:\d+:\d+$/);
	assert.equal(existsSync(join(target.configDir, ".agents/plugins/marketplace.json")), false);

	// 契约核心：第二遍必须"无变更"（幂等），也不许再建备份目录
	assert.deepEqual(planMcpBlocks(target), []);
	assert.deepEqual(
		planSkillMounts(target, "unmount").filter((entry) => entry.action !== "conflict"),
		[],
	);
	assert.equal(backupMountChanges(target, [...planSkillMounts(target, "unmount"), ...planMcpBlocks(target)]), undefined);

	// 反向断言：用户所有（无 marker / 未知 marker）的东西一个字节都没动
	assert.equal(readlinkSync(join(skills, "user-own")), join(root, "pi", "skills", "review"));
	assert.equal(readFileSync(join(target.configDir, ".pi-multi-agent/skill-links/legacy-unknown"), "utf8"), "old-version-marker");
});
