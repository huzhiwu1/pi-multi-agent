import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PROVIDERS } from "./providers.js";

test("Codex auth detection needs only recent file metadata, even if contents cannot be read", (context) => {
	const home = mkdtempSync(join(tmpdir(), "provider-auth-"));
	context.after(() => rmSync(home, { recursive: true, force: true }));
	const provider = PROVIDERS.find((entry) => entry.id === "codex")!;
	const directory = join(home, ".codex");
	mkdirSync(directory);
	const path = join(directory, "auth.json");
	assert.equal(provider.detectAuth({ home, env: {} }), false);
	writeFileSync(path, "not valid JSON", { mode: 0 });
	assert.equal(provider.detectAuth({ home, env: {} }), true);
	const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
	utimesSync(path, stale, stale);
	assert.equal(provider.detectAuth({ home, env: {} }), false);
});
