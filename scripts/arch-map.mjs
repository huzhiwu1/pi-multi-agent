#!/usr/bin/env node
/**
 * 全局结构地图：用「统计 + 依赖图」代替「把全部代码读一遍」。
 *
 * 分块评审能看清局部的坏味道，但看不到整体形状——而架构决策恰恰依赖整体：
 * 谁是枢纽、哪里反向依赖、哪些目录已经变成垃圾场、有没有环。
 * 这个脚本只读 import 语句与文件行数，不读实现，所以几十行就能给出全貌。
 *
 * 输出：docs/ARCH-MAP.md（目录级 Mermaid 图 + 反向依赖清单 + 规模表 + 扇入扇出）。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const tracked = execFileSync("git", ["ls-files", "extensions/multi-agent"], { encoding: "utf8" });
const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "extensions/multi-agent"], { encoding: "utf8" });
const files = [...new Set([...tracked.split("\n"), ...untracked.split("\n")])].filter(
	(f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && existsSync(f),
);

const layerOf = (file) => {
	const rel = file.replace("extensions/multi-agent/", "");
	const dir = rel.includes("/") ? rel.split("/")[0] : "(root)";
	return ["core", "run", "bridge", "store", "ui", "prompt", "roles", "app"].includes(dir) ? dir : "(root)";
};

// 允许的依赖方向：ui → run → {core, bridge, store, prompt}；bridge → core；store → core；core 不依赖任何上层
const ALLOWED = {
	ui: ["run", "core", "store", "bridge", "prompt"],
	run: ["core", "bridge", "store", "prompt"],
	bridge: ["core", "prompt"],
	store: ["core"],
	prompt: ["core"],
	app: ["ui", "run", "core", "bridge", "store", "prompt"],
	roles: [],
	"(root)": ["ui", "run", "core", "bridge", "store", "prompt"],
};

const imports = new Map(); // file -> [被运行时依赖的文件]
const layers = new Map(); // 运行时：layer -> Set(layer)
const typeLayers = new Map(); // 纯类型：layer -> Set(layer)
const resolveDep = (file, spec) => {
	const parts = file.split("/");
	parts.pop();
	for (const seg of spec.split("/")) {
		if (seg === "..") parts.pop();
		else if (seg !== ".") parts.push(seg);
	}
	return parts.join("/").replace(/\.js$/, ".ts");
};
for (const file of files) {
	const text = readFileSync(file, "utf8");
	// 区分「运行时依赖」与「纯类型依赖」：类型可以在层间共享（契约），
	// 只有运行时依赖才决定真实耦合方向；否则 core/types.ts 这类类型枢纽会把图判成全红。
	const specs = [...text.matchAll(/import\s+(type\s+)?[^;]*?from\s+"([^"]+)"/g)]
		.map((m) => ({ typeOnly: Boolean(m[1]), spec: m[2] }))
		.filter((d) => d.spec.startsWith("."))
		.map((d) => ({ typeOnly: d.typeOnly, path: resolveDep(file, d.spec) }))
		.filter((d) => files.includes(d.path));
	const valueDeps = specs.filter((d) => !d.typeOnly).map((d) => d.path);
	imports.set(file, valueDeps);
	const from = layerOf(file);
	for (const dep of specs) {
		const to = layerOf(dep.path);
		if (to === from) continue;
		const bucket = dep.typeOnly ? typeLayers : layers;
		if (!bucket.has(from)) bucket.set(from, new Set());
		bucket.get(from).add(to);
	}
}

const violations = [];
for (const [from, targets] of layers) {
	for (const to of targets) {
		if (!(ALLOWED[from] ?? []).includes(to)) violations.push({ from, to });
	}
}

// 目录级扇入/扇出
const fanOut = new Map();
const fanIn = new Map();
for (const [file, deps] of imports) {
	fanOut.set(file, deps.length);
	for (const dep of deps) fanIn.set(dep, (fanIn.get(dep) ?? 0) + 1);
}

const sizes = files.map((f) => ({ file: f, lines: readFileSync(f, "utf8").split("\n").length })).sort((a, b) => b.lines - a.lines);

const hubs = [...fanIn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);

const layerNodes = [...new Set([...layers.keys(), ...files.map(layerOf)])].sort();
const edges = [...layers.entries()].flatMap(([from, tos]) => [...tos].map((to) => `${from} --> ${to}`));

// 环检测（目录级）：标准 DFS + 递归栈，避免重复展开导致的假环爆炸
const cycles = [];
const state = new Map(); // 0=未访问 1=在栈上 2=完成
const stack = [];
const dfs = (node) => {
	state.set(node, 1);
	stack.push(node);
	for (const next of layers.get(node) ?? []) {
		if (next === node) continue;
		const st = state.get(next) ?? 0;
		if (st === 1) cycles.push([...stack.slice(stack.indexOf(next)), next].join(" → "));
		else if (st === 0) dfs(next);
	}
	stack.pop();
	state.set(node, 2);
};

for (const node of layerNodes) if ((state.get(node) ?? 0) === 0) dfs(node);

const md = `# 架构地图（脚本生成，勿手改）

> 由 \`node scripts/arch-map.mjs\` 生成：只看 import 关系与行数，不读实现。
> 用途：分块评审给出局部问题，这张图给出**全局形状**，架构决策看这里。

## 目录级依赖（Mermaid）

\`\`\`mermaid
flowchart LR
${layerNodes.map((l) => `  ${l.replace("(root)", "root")}["${l}"]`).join("\n")}
${edges.map((e) => "  " + e.replace("(root)", "root")).join("\n")}
\`\`\`

允许方向：\`ui → run → {core, bridge, store, prompt}\`；\`bridge → core\`；\`store → core\`；\`core\` 不依赖上层。

## 反向依赖（必须修）

${violations.length ? violations.map((v) => `- \`${v.from}\` → \`${v.to}\`（不允许）`).join("\n") : "- 无"}

## 目录环

${cycles.length ? [...new Set(cycles)].map((c) => `- ${c}`).join("\n") : "- 无"}

## 规模 Top 10（>300 行需要评估拆分）

| 文件 | 行数 |
|---|---|
${sizes
	.slice(0, 10)
	.map((s) => `| \`${s.file.replace("extensions/multi-agent/", "")}\` | ${s.lines} |`)
	.join("\n")}

## 枢纽（被依赖最多，改动影响面最大）

| 文件 | 被依赖次数 |
|---|---|
${hubs.map(([f, n]) => `| \`${f.replace("extensions/multi-agent/", "")}\` | ${n} |`).join("\n")}

## 文件数 / 总行数

- 文件 ${files.length} 个，总行数 ${sizes.reduce((n, s) => n + s.lines, 0)}
- 目录分布：${layerNodes.map((l) => `${l} ${files.filter((f) => layerOf(f) === l).length}`).join(" · ")}
`;

writeFileSync("docs/ARCH-MAP.md", md);
console.log(`已生成 docs/ARCH-MAP.md：${files.length} 文件 / ${violations.length} 处反向依赖 / ${new Set(cycles).size} 个目录环`);
console.log(violations.map((v) => `  ✗ ${v.from} → ${v.to}`).join("\n"));
