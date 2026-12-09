import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dedupeSkills, readNativeInventory } from "./native-inventory.js";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "native-inv-"));
	return {
		root,
		writeToml: (body: string) => writeFileSync(join(root, "config.toml"), body),
		writeSettings: (obj: object) => writeFileSync(join(root, "settings.json"), JSON.stringify(obj)),
		mkdir: (rel: string) => mkdirSync(join(root, rel), { recursive: true }),
		done: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("codex：从 config.toml 读 mcp_servers，从 skills/ 读技能名", () => {
	const f = fixture();
	try {
		f.writeToml('[mcp_servers.browser]\ncommand="x"\n[mcp_servers.search]\ncommand="y"\n');
		f.mkdir("skills/lark-doc");
		const inv = readNativeInventory("codex", { configDir: f.root });
		assert.deepEqual(inv.mcp.sort(), ["browser", "search"]);
		assert.deepEqual(inv.skills, ["lark-doc"]);
		assert.equal(inv.enumerated, true);
	} finally {
		f.done();
	}
});

test("枚举不到（无配置、无技能目录）→ enumerated=false，调用方不得去重", () => {
	const f = fixture();
	try {
		const inv = readNativeInventory("codex", { configDir: f.root });
		assert.equal(inv.enumerated, false);
		assert.deepEqual(dedupeSkills(["a/b", "c/d"], inv), { kept: ["a/b", "c/d"], dropped: [] });
	} finally {
		f.done();
	}
});

test("去重按最后一段比较：原生有 lark-doc 时，注入的 skills/lark-doc 被去掉", () => {
	const f = fixture();
	try {
		f.mkdir("skills/lark-doc");
		const inv = readNativeInventory("qoder", { configDir: f.root });
		const out = dedupeSkills(["skills/lark-doc", "skills/pdf"], inv);
		assert.deepEqual(out.dropped, ["skills/lark-doc"]);
		assert.deepEqual(out.kept, ["skills/pdf"]);
	} finally {
		f.done();
	}
});

test("qoder：从 settings.json 的 mcpServers 读", () => {
	const f = fixture();
	try {
		f.writeSettings({ mcpServers: { fs: {}, web: {} } });
		const inv = readNativeInventory("qoder", { configDir: f.root });
		assert.deepEqual(inv.mcp.sort(), ["fs", "web"]);
		assert.equal(inv.enumerated, true);
	} finally {
		f.done();
	}
});
