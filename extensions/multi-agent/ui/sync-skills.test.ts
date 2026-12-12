/**
 * `sync-skills` 的契约：主家是唯一真源，profile 里只建符号链接；已有条目一律不动。
 * 用真实临时目录树（真软链、真 lstat），不 mock fs——这条能力本身就是文件系统语义。
 */
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeSync, syncProfileSkills } from "./sync-skills.js";

function tree(context: { after(fn: () => void): void }) {
	const root = mkdtempSync(join(tmpdir(), "sync-skills-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	// 主家 = $HOME/.qoder-cn（与 homeOf 的解析一致），别把 skills 直接摆在 $HOME 下
	const home = join(root, "home");
	const mainHome = join(home, ".qoder-cn");
	const configDir = join(root, "profile");
	mkdirSync(join(mainHome, "skills", "skill-a"), { recursive: true });
	mkdirSync(join(mainHome, "skills", "skill-b"), { recursive: true });
	mkdirSync(join(mainHome, "external-commands", "cmd-a"), { recursive: true });
	mkdirSync(join(configDir, "skills"), { recursive: true });
	const config = { profiles: { fe: { agent: "qoder", configDir } } } as never;
	return { root, home, mainHome, configDir, config };
}

test("默认 dry-run：算出待补条目但不落盘", (context) => {
	const { home, configDir, config } = tree(context);
	const result = syncProfileSkills(config, { env: { HOME: home } as never });
	assert.equal(result.applied, false);
	assert.equal(result.actions.filter((a) => a.status === "linked").length, 3, "两个 skill + 一个 external-command");
	assert.equal(lstatSync(join(configDir, "skills", "skill-a"), { throwIfNoEntry: false }), undefined, "dry-run 不许落盘");
	assert.match(describeSync(result), /待补链/);
});

test("--apply：建成指向主家的符号链接（单一源，不复制内容）", (context) => {
	const { home, mainHome, configDir, config } = tree(context);
	const result = syncProfileSkills(config, { apply: true, env: { HOME: home } as never });
	assert.equal(result.applied, true);
	const link = join(configDir, "skills", "skill-a");
	assert.ok(lstatSync(link).isSymbolicLink(), "必须是符号链接而不是拷贝");
	assert.equal(readlinkSync(link), join(mainHome, "skills", "skill-a"));
});

test("已有条目一律不动：用户自己放的同名目录/链接胜过补链", (context) => {
	const { home, configDir, config } = tree(context);
	// 用户在 profile 里自己放了同名真实目录（内容不同）：补链必须让路
	mkdirSync(join(configDir, "skills", "skill-a"), { recursive: true });
	writeFileSync(join(configDir, "skills", "skill-a", "SKILL.md"), "# user own\n");
	const result = syncProfileSkills(config, { apply: true, env: { HOME: home } as never });
	assert.equal(result.actions.filter((a) => a.name === "skill-a" && a.status === "exists").length, 1);
	assert.ok(!lstatSync(join(configDir, "skills", "skill-a")).isSymbolicLink(), "不许覆盖用户自己的目录");
});

test("幂等：跑第二遍没有新增链接", (context) => {
	const { home, config, configDir } = tree(context);
	syncProfileSkills(config, { apply: true, env: { HOME: home } as never });
	const second = syncProfileSkills(config, { apply: true, env: { HOME: home } as never });
	assert.equal(second.actions.filter((a) => a.status === "linked").length, 0);
	assert.ok(second.actions.every((a) => a.status === "exists"));
	assert.ok(lstatSync(join(configDir, "external-commands", "cmd-a")).isSymbolicLink());
});
