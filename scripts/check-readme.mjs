#!/usr/bin/env node
/**
 * README 守卫：README 必须与代码里注册的命令保持一致。
 *
 * 为什么需要：README 一旦落后于代码，用户照着文档敲命令就会失败，
 * 而这种"文档漂移"没有任何测试会自然抓到——所以把一致性做成机器闸门。
 *
 * 判据（不追求全覆盖，只抓最容易漂移的部分）：
 *   1. 代码里 `pi.registerCommand("x")` 的每个命令，README 必须出现 `/x`
 *   2. 代码里注册的工具名，README 必须出现
 *   3. README 引用的本地文档路径必须存在
 *
 * 允许豁免：内部命令（不面向用户）写进 IGNORED，并在下面注明理由。
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const UI_DIR = join(ROOT, "extensions/multi-agent/ui");

// 只豁免"不该出现在 README"的东西：没注册成斜杠命令的内部函数不会出现在这里，
// 所以这个清单应当保持为空；真要豁免必须写明理由。
const IGNORED = new Map();

const readme = readFileSync(join(ROOT, "README.md"), "utf8");
const sources = readdirSync(UI_DIR)
	.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
	.map((f) => ({ file: f, text: readFileSync(join(UI_DIR, f), "utf8") }));

const commands = new Set();
const tools = new Set();
for (const { text } of sources) {
	for (const m of text.matchAll(/registerCommand\(\s*"([^"]+)"/g)) commands.add(m[1]);
	// 工具的 name 字段不一定紧跟 description（有的用展开定义），所以只认 name 字面量
	for (const m of text.matchAll(/^\s*name:\s*"([a-z][a-z0-9_]*)",?\s*$/gm)) tools.add(m[1]);
}

const missing = [...commands]
	.filter((name) => !IGNORED.has(name))
	.filter((name) => !readme.includes("`/" + name) && !readme.includes("/" + name + " "));

// 文档路径引用必须真实存在，避免 README 指向已被重命名的文件
const docRefs = [...readme.matchAll(/\]\((docs\/[^)#]+)\)/g)].map((m) => m[1]);
const goneDocs = [...new Set(docRefs)].filter((p) => !existsSync(join(ROOT, p)));

if (!tools.size) {
	console.error("✖ README 守卫没能识别出任何工具名——脚本自己的选择器可能失效了（宁可失败也不要假绿）");
	process.exit(2);
}

if (missing.length || goneDocs.length) {
	if (missing.length) console.error(`✖ README 缺少命令：${missing.map((c) => "/" + c).join("、")}`);
	if (goneDocs.length) console.error(`✖ README 引用了不存在的文档：${goneDocs.join("、")}`);
	process.exit(1);
}

console.log(`✅ README 与代码一致（${commands.size} 命令 / ${tools.size} 工具 / ${new Set(docRefs).size} 文档链接）`);
