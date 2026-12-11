/**
 * Pi 侧自动采集上下文（派发前跑，只读）。
 *
 * 为什么需要（ISSUES 2026-12-11："agent 因上下文不足而拒绝"的高频根因）：
 * V3 的 context 参数靠主 agent 手填——而主 agent 为了省 token，经常只写一句"改 routing.ts"。
 * agent 拿到的是一个**没有任何业务背景**的任务描述，必须自己 grep + read 去探索。
 *
 * 改法：不再靠"提醒主 agent 多写点"，而是让**系统自动补全**。context-pack 在派发前读取：
 * - `task` + `files` 命中的源文件的**模块头**（JSDoc）
 * - 这些文件最近 3 条 git 提交（log）
 * - 仓库 AGENTS.md 里与本次任务关键词相关的章节
 * - Pi 手填的 context 参数里**显式给出的外部 URL**（标注为"外部参考"，不去 fetch）
 *
 * 为什么没有字数上限：agent teams 不对 teammate 之间的通信加字数限制——上限是
 * agent 自己的上下文窗口。同理，我们的 agent（qoder 1M 上下文、codex 200K 上下文）
 * 吃几千字的背景比自己去 grep 整个仓库便宜得多。
 * **"派发端省 token，agent 端花更多去猜"是错误的 trade-off。**
 *
 * 边界：只读、不开新进程（spawnSync 只在 git log 时用——可配置跳过）；失败返回空字符串，不阻塞派发。
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

/** 从源文件中提取模块头（最前面的 JSDoc，最多 8 行）。 */
function extractModuleHead(filePath: string, cwd: string): string | undefined {
	try {
		const content = readFileSync(join(cwd, filePath), "utf8");
		const match = content.match(/^\/\*\*[\s\S]*?\*\//);
		if (!match) return undefined;
		const lines = match[0].split("\n").slice(0, 8);
		return lines.join("\n");
	} catch {
		return undefined;
	}
}

/** 最近 3 条相关提交（log）。失败时返回空字符串。 */
function recentCommits(files: string[], cwd: string): string {
	try {
		const out = spawnSync("git", ["log", "--oneline", "-n", "3", "--", ...files], { cwd, encoding: "utf8", timeout: 5000 });
		return out.stdout.trim();
	} catch {
		return "";
	}
}

/**
 * AGENTS.md 里与任务关键词相关的段落（50 字窗口匹配，最多 3 段）。
 * 和 grep 不一样——这里匹配的是**含义相近**，不是正则：用关键词的子串匹配。
 */
function relevantConventions(cwd: string, keywords: string[]): string[] {
	try {
		const content = readFileSync(join(cwd, "AGENTS.md"), "utf8");
		const lines = content.split("\n");
		const hits: string[] = [];
		for (const keyword of keywords) {
			for (let i = 0; i < lines.length; i++) {
				if (lines[i].toLowerCase().includes(keyword.toLowerCase())) {
					const start = Math.max(0, i - 1);
					const end = Math.min(lines.length, i + 3);
					const lineNum = i + 1;
					const excerpt = lines.slice(start, end).join("\n");
					hits.push("(AGENTS.md:" + lineNum + ") " + excerpt);
					if (hits.length >= 3) break;
				}
			}
			if (hits.length >= 3) break;
		}
		return hits.slice(0, 3);
	} catch {
		return [];
	}
}

/** 从 Pi 手填的 context 里提取 URL（https?://...），标注为外部参考。不 fetch。 */
function extractExternalRefs(text: string): string[] {
	const matches = text.match(/https?:\/\/[^\s)\]>]+/g);
	return matches ? [...new Set(matches)].slice(0, 5) : [];
}

export interface ContextPack {
	/** Agent 可以直接读的文本——插进 brief §1 */
	text: string;
	/** 上游共享板路径（agent 想深挖时可以自己读） */
	upstreamBoard?: string;
}

/**
 * 主入口：从 task + files + cwd 自动生成一个上下文包。
 * `maxChars` 默认为 0（不设上限）。设了就是硬截断——只在**确实需要控制 brief 大小**的场合用。
 */
export function gatherContextPack(opts: {
	task?: string;
	files?: string[];
	cwd: string;
	maxChars?: number;
	/** 已经跑完的上游任务摘要（来自 DAG） */
	upstream?: { summary: string; changedFiles: string[] }[];
}): ContextPack {
	const files = (opts.files ?? []).map(function stripRange(f) {
		return f.replace(/:\d+(?:-\d+)?$/, "");
	});
	const taskWords = (opts.task ?? "").split(/[\s,，]+/).filter(function longWord(w) {
		return w.length >= 3;
	});
	const keywords = [
		...new Set([
			...taskWords,
			...files.flatMap(function popName(f) {
				return f.split("/").pop()?.split(".") ?? [];
			}),
		]),
	];
	const sections: string[] = [];

	// ① 任务目标
	sections.push("## 任务目标\n" + (opts.task ?? "（未指定）"));

	// ② 模块关系（从源文件的 JSDoc 提取）
	if (files.length) {
		const heads = files
			.map(function readHead(f) {
				return { file: f, head: extractModuleHead(f, opts.cwd) };
			})
			.filter(function hasHead(h) {
				return h.head;
			});
		if (heads.length) {
			const headText = heads
				.map(function formatHead(h) {
					return "### " + h.file + "\n" + h.head;
				})
				.join("\n\n");
			sections.push("## 涉及模块\n" + headText);
		}
	}

	// ③ 最近提交
	const commits = recentCommits(files, opts.cwd);
	if (commits) sections.push("## 最近相关提交\n```\n" + commits + "\n```");

	// ④ 仓库约定
	const conventions = relevantConventions(opts.cwd, keywords);
	if (conventions.length) sections.push("## 相关约定\n" + conventions.join("\n\n"));

	// ⑤ 外部参考（从 Pi 手填的 context 里提取的 URL）
	const refs = extractExternalRefs(opts.task ?? "");
	if (refs.length)
		sections.push(
			"## 外部参考\n" +
				refs
					.map(function url(u) {
						return "- " + u;
					})
					.join("\n") +
				"\n\n需要时自行访问这些地址获取更多信息。",
		);

	// ⑥ 上游结果（DAG：前一个任务做了什么）
	if (opts.upstream?.length) {
		const upstreamText = opts.upstream
			.map(function fmt(u) {
				return "- 结论：「" + u.summary + "」\n- 改动：" + (u.changedFiles.join("、") || "无");
			})
			.join("\n\n");
		sections.push("## 上游任务已完成\n" + upstreamText + "\n\n基于以上结果继续——不要重复改这些文件，除非你确定它们是错的。");
	}

	let text = sections.join("\n\n---\n\n");
	if (opts.maxChars && text.length > opts.maxChars) {
		text = text.slice(0, opts.maxChars) + "\n\n（上下文已截断；更多细节请读仓库文件或共享板）";
	}
	return { text };
}
