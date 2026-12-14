/**
 * `normalizeAction()` 的契约：只剥最外层 shell 包装，剥错比带噪声更糟。
 *
 * 这些用例来自真机事件（`events.jsonl` 的 `tool.call.summary`），不是手编的理想输入：
 * codex 固定给 `Bash /bin/zsh -lc '…'`，且常带 `set -o pipefail`；qoder 给裸命令名 + 路径。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeAction } from "./action-text.js";

test("剥掉 /bin/zsh -lc 包装与 pipefail 前缀，只留真正执行的命令", () => {
	assert.equal(normalizeAction(`/bin/zsh -lc 'rg --files -g "*.ts" extensions'`), `rg --files -g "*.ts" extensions`);
	assert.equal(normalizeAction(`set -o pipefail\nrg --files -g '*.ts' extensions | wc -l`), `rg --files -g '*.ts' extensions | wc -l`);
	assert.equal(normalizeAction(`set -o pipefail; rg -n '^##x' README.md`), `rg -n '^##x' README.md`);
	assert.equal(normalizeAction(`bash -c "npm test"`), "npm test");
	assert.equal(normalizeAction(`/usr/local/bin/bash -lc 'tsc -p tsconfig.json'`), "tsc -p tsconfig.json");
});

test("只剥一层：内层 shell 调用保持原样（它可能是命令本身的一部分）", () => {
	assert.equal(normalizeAction(`bash -c "bash -c 'echo hi'"`), `bash -c 'echo hi'`);
});

test("反向断言：不长的像外层包装就别动它", () => {
	// 参数里出现 -lc 不是包装
	assert.equal(normalizeAction(`rg --files -g '*-lc*' .`), `rg --files -g '*-lc*' .`);
	// 首尾引号不成对时不许剪
	assert.equal(normalizeAction(`cat 'a.json"`), `cat 'a.json"`);
	// 普通命令原样
	assert.equal(normalizeAction("Read extensions/multi-agent/ui/board.ts"), "Read extensions/multi-agent/ui/board.ts");
	// 命令本身就叫 bash 但没 -c：不是包装
	assert.equal(normalizeAction("bash --version"), "bash --version");
});

test("中文与多字节：剥壳后内容不被截断", () => {
	assert.equal(normalizeAction(`/bin/zsh -lc 'rg -n "完成" docs/DEVLOG.md'`), `rg -n "完成" docs/DEVLOG.md`);
});
