import assert from "node:assert/strict";
import test from "node:test";
import { resolveControlLevel } from "./control.js";

test("the default Codex launch has L1 control", () => {
	assert.equal(resolveControlLevel({ agent: "codex" }), "L1");
});

test("an active configuration root establishes L2 control", () => {
	assert.equal(resolveControlLevel({ agent: "codex", configDir: "/configured" }), "L2");
	assert.equal(resolveControlLevel({ agent: "codex", mountedMarketplace: true }), "L2");
	assert.equal(resolveControlLevel({ agent: "qoder", configDir: "/configured" }), "L2");
});
