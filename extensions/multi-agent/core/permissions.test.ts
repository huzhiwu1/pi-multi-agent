import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { validateConfig } from "./schema/validate.js";
import { checkWriteScope } from "../run/sandbox-guard.js";

test("configured protection extends default protection", () => {
	const scope = checkWriteScope(resolve("repo"), ["db/migrations/schema.sql", ".git/config"], [], {
		protected: ["**/migrations/**"],
	});
	assert.deepEqual(scope.protected, ["db/migrations/schema.sql", ".git/config"]);
});

test("permission exception applies to the exact protected path", () => {
	const permissions = { protectedAllow: [".env.local"] };
	assert.deepEqual(validateConfig({ permissions }).errors, []);
	const scope = checkWriteScope(resolve("repo"), [".env.local", ".env.production"], [], permissions);
	assert.deepEqual(scope.permissionExceptions, [".env.local"]);
	assert.deepEqual(scope.protected, [".env.production"]);
});

test("undeclared roots and the parent of the checkout are rejected", () => {
	const root = resolve("repo");
	const extra = resolve("other");
	assert.deepEqual(
		checkWriteScope(root, ["..", resolve("unlisted/file"), resolve(extra, "file")], [], {
			roots: [extra],
		}).escaped,
		["..", resolve("unlisted/file")],
	);
});

test("permissions config rejects relative roots and invalid exceptions", () => {
	const { errors } = validateConfig({
		permissions: { roots: ["relative"], protectedAllow: ["ordinary.txt", ".git/config"] },
	});
	assert.equal(errors.length, 3);
});
