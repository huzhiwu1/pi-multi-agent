#!/usr/bin/env node
/**
 * codex 模型不可用的只读诊断：一条命令回答"为什么我的 codex 用不了某个模型"。
 *
 * 起因（docs/ISSUES.md 的 I-015 / I-016）：同一个模型、同一份代码，一台机器能用、另一台报
 * `model_not_in_accessible_catalog`，起初被归因为"账号没权限"。定案其实是
 * 「models_cache.json 的 client_version 与实际运行的 codex 二进制版本不一致 → 客户端不复用缓存 →
 * 联网刷新 → 网络不佳时回退 fallback 元数据」。当时靠人手逐个跑 --version、翻缓存才查清，
 * 这里把那套排查固化成脚本。
 *
 * 边界与契约：
 * - 只读：不写任何文件，也不主动触发模型目录刷新——刷新依赖网络，会把"现状"冲掉。
 * - 二进制的发现范围与择优规则跟随扩展（extensions/multi-agent/core/agents-config.ts）：
 *   PATH 命中 + `<CODEX_HOME>/packages/app-server-daemon/releases/<版本>/bin/codex`，多份并存取版本最新的。
 *   那边的规则改了，这里要跟着改。
 * - 缓存位置与 core/providers.ts 的 codexHome() 同口径（CODEX_HOME 优先，否则 ~/.codex）；
 *   只读 models_cache.json 的 client_version / fetched_at / models[].slug，不碰 auth.json 等凭据。
 * - 服务端的"账号可访问目录"读不到：脚本只能确证前两种原因，账号权限是排除后的剩余解释。
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const DEFAULT_MODEL = "gpt-6.2-sol";
// codex 是体积很大的单文件二进制，冷启动明显慢于普通 CLI；超时后按"版本未知"继续，不让一个二进制拖垮整轮诊断。
const VERSION_QUERY_TIMEOUT_MS = 15000;
const EXIT_FOUND_PROBLEM = 1;
const EXIT_USAGE_ERROR = 2;

const HELP_TEXT = `codex 模型诊断（只读）：回答"为什么我的 codex 用不了某个模型"

用法：
  node scripts/diagnose-codex-model.mjs [--model <slug>]

检查四段：
  1. 二进制：找出 PATH 与 app-server-daemon 版本目录下的所有 codex，逐个运行 --version
  2. 缓存：读取 models_cache.json 的 client_version / fetched_at / 模型数量 / 目标模型是否在缓存里
  3. 版本对齐：将选用的二进制版本 对比 缓存的 client_version
  4. 结论：版本不一致 / 客户端拿不到目录 / 账号无权限，三种判定与对应修法

选项：
  --model <slug>  要检查的模型 slug，默认 ${DEFAULT_MODEL}；slug 区分大小写（通常全小写）
  --help, -h      显示本说明

环境变量：
  CODEX_HOME      codex 配置目录（缓存与版本目录都从这里找），默认 ~/.codex

退出码：
  0  版本一致，且目标模型在缓存里
  1  发现版本不一致、目标模型不在缓存里，或信息不足无法判定
  2  用法错误

全程只读：不写任何文件，也不触发模型目录刷新。`;

/**
 * 三种判定按"本脚本能确证的程度"排列：前两种有本地证据；
 * 账号可访问目录在服务端、脚本读不到，只能在前两种都排除后作为剩余解释。
 */
const JUDGEMENTS = [
	{
		name: "版本不一致",
		sign: "二进制版本 ≠ 缓存 client_version；客户端不复用缓存而联网刷新，刷新失败时日志出现 Defaulting to fallback metadata",
		fix: "让两边同版本：把 agents.json 的 profiles.codex.bin 指向与缓存 client_version 同版本的可执行文件；或继续用版本最新的二进制，在网络正常时跑一次 codex 把缓存刷成同一版本。对齐后重跑本脚本确认。",
	},
	{
		name: "客户端拿不到目录",
		sign: "models_cache.json 缺失或无法解析，或缓存清单里没有目标模型",
		fix: "在终端用同一个二进制联网跑一次 codex，让它重新拉取目录（公司网络/代理下先确认能连上）；若只是模型名不对，核对 slug（区分大小写、通常全小写）或改用缓存清单里的模型。",
	},
	{
		name: "账号无权限",
		sign: "版本一致、模型也在缓存里，但 turn/start 仍报 model_not_in_accessible_catalog",
		fix: "先看 <runDir>/app-server.stderr.log 有没有刷新超时或 Defaulting to fallback metadata（有 = 网络问题，不是账号）；排除后即当前账号的可访问目录里没有该模型：改用目录里有的模型，或更换账号/套餐。",
	},
];

function parseArguments(argv) {
	const options = { model: DEFAULT_MODEL, showHelp: false, error: undefined };
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index];
		if (argument === "--help" || argument === "-h") options.showHelp = true;
		else if (argument === "--model" || argument.startsWith("--model=")) {
			const inline = argument.startsWith("--model=");
			const modelValue = inline ? argument.slice("--model=".length) : argv[index + 1];
			// --model 后面没跟值、或跟的又是别的选项：明确报错，而不是把 "--help" 当成模型名去缓存里查。
			if (!modelValue || modelValue.startsWith("--")) {
				options.error = "--model 需要一个模型 slug，例如 --model gpt-6.2-sol";
				return options;
			}
			options.model = modelValue;
			if (!inline) index += 1;
		} else {
			options.error = `无法识别的参数 ${argument}`;
			return options;
		}
	}
	return options;
}

function isExecutableFile(filePath) {
	try {
		const stats = statSync(filePath);
		return stats.isFile() && (stats.mode & 0o111) !== 0;
	} catch {
		return false;
	}
}

function parseVersion(text) {
	const match = text.match(/(\d+)\.(\d+)\.(\d+)/);
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** 语义化版本比较：返回负数 / 0 / 正数，与 Array.sort 比较函数的约定一致 */
function compareVersions(left, right) {
	for (let index = 0; index < left.length; index += 1) {
		const difference = left[index] - right[index];
		if (difference !== 0) return difference;
	}
	return 0;
}

function queryVersion(binaryPath) {
	const run = spawnSync(binaryPath, ["--version"], {
		encoding: "utf8",
		timeout: VERSION_QUERY_TIMEOUT_MS,
	});
	const output = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
	const versionParts = parseVersion(output);
	return {
		versionParts,
		// 版本未知时留下原始线索（超时错误、stderr 首行）：它本身就是要报给用户的诊断结论
		detail: versionParts ? "" : (run.error?.message ?? (output.split("\n")[0] || `退出码 ${run.status}`)),
	};
}

function discoverBinaries(codexHomeDirectory) {
	const binaries = [];
	const addCandidate = (filePath, source) => {
		// PATH 里常有多个入口指向同一份文件（软链、包管理器垫片）：按真实路径归并，--version 只跑一次。
		const realPath = realpathSync(filePath);
		const existing = binaries.find((binary) => binary.realPath === realPath);
		if (existing) existing.aliases.push(filePath);
		else
			binaries.push({
				path: filePath,
				realPath,
				source,
				aliases: [],
				...queryVersion(filePath),
			});
	};

	for (const directory of new Set((process.env.PATH ?? "").split(delimiter))) {
		// POSIX 规定空的 PATH 段表示"当前目录"；诊断脚本不去执行当前目录里来路不明的 codex，直接跳过。
		if (!directory) continue;
		const filePath = join(directory, "codex");
		if (isExecutableFile(filePath)) addCandidate(filePath, "PATH");
	}

	const releasesDirectory = join(codexHomeDirectory, "packages/app-server-daemon/releases");
	let releaseEntries = [];
	try {
		releaseEntries = readdirSync(releasesDirectory);
	} catch {
		// 没有 self-update 包目录是常态（npm 全局安装的机器上就没有），不算错误。
	}
	const sortedReleases = releaseEntries
		.map((entry) => ({ entry, versionParts: parseVersion(entry) }))
		.filter((release) => release.versionParts)
		.sort((left, right) => compareVersions(right.versionParts, left.versionParts));
	for (const { entry } of sortedReleases) {
		const filePath = join(releasesDirectory, entry, "bin", "codex");
		if (isExecutableFile(filePath)) addCandidate(filePath, "版本目录");
	}
	return binaries;
}

/** 与扩展的择优规则一致（core/agents-config.ts 的 newestByVersion）：多份并存时选版本最新的 */
function newestBinary(binaries) {
	return binaries
		.filter((binary) => binary.versionParts)
		.sort((left, right) => compareVersions(right.versionParts, left.versionParts))[0];
}

function readModelCache(codexHomeDirectory) {
	const cachePath = join(codexHomeDirectory, "models_cache.json");
	let text;
	try {
		text = readFileSync(cachePath, "utf8");
	} catch {
		return { status: "missing", cachePath };
	}
	try {
		const parsed = JSON.parse(text);
		return {
			status: "ok",
			cachePath,
			clientVersion: typeof parsed.client_version === "string" ? parsed.client_version : undefined,
			fetchedAt: typeof parsed.fetched_at === "string" ? parsed.fetched_at : undefined,
			models: (Array.isArray(parsed.models) ? parsed.models : []).flatMap((model) =>
				typeof model?.slug === "string" ? [{ slug: model.slug, displayName: model.display_name }] : [],
			),
		};
	} catch (error) {
		return { status: "unreadable", cachePath, reason: error.message };
	}
}

function unknownAlignmentReason(selected, cache) {
	if (!selected) return "没有能读出版本的 codex 二进制";
	if (cache.status !== "ok") return "缓存缺失或无法解析，没有 client_version 可比";
	return `缓存里的 client_version 无法识别（${cache.clientVersion ?? "缺失"}）`;
}

function alignmentMark(binary, cacheVersionParts) {
	if (!binary.versionParts || !cacheVersionParts) return "?";
	return compareVersions(binary.versionParts, cacheVersionParts) === 0 ? "✓" : "✗";
}

/** 版本不一致排最前：缓存会被客户端弃用，后面拿缓存做的比较都不可信；目录其次；账号权限只能靠排除法。 */
function judgeDiagnosis({ alignment, cache, targetModel, model }) {
	if (alignment === "mismatch") {
		return {
			judgement: "版本不一致",
			title: "版本不一致",
			evidence: "将选用的二进制与缓存 client_version 版本不同，客户端不会复用这份缓存，而是联网刷新",
		};
	}
	if (cache.status !== "ok") {
		return {
			judgement: "客户端拿不到目录",
			title: "客户端拿不到目录",
			evidence: `models_cache.json ${cache.status === "missing" ? "不存在" : "无法解析"}，客户端手里没有模型目录`,
		};
	}
	if (!targetModel) {
		return {
			judgement: "客户端拿不到目录",
			title: "客户端拿不到目录",
			evidence: `缓存清单里没有 ${model}；若 slug 确认无误，则可能是缓存过旧，或服务端没有把它下发给当前账号`,
		};
	}
	if (alignment === "unknown") {
		return {
			judgement: undefined,
			title: "无法判定（信息不足）",
			evidence: "目标模型在缓存里，但二进制与缓存是否同版本缺少可比信息",
		};
	}
	return {
		judgement: undefined,
		title: "版本与目录都正常",
		evidence: `目标模型 ${model} 在缓存里，且二进制与缓存版本一致；若派发仍被拒绝，剩余解释见「账号无权限」`,
	};
}

function main() {
	const options = parseArguments(process.argv.slice(2));
	if (options.showHelp) {
		console.log(HELP_TEXT);
		return 0;
	}
	if (options.error) {
		console.error(`参数错误：${options.error}\n`);
		console.error(HELP_TEXT);
		return EXIT_USAGE_ERROR;
	}

	const codexHomeDirectory = process.env.CODEX_HOME || join(homedir(), ".codex");
	const cache = readModelCache(codexHomeDirectory);
	const binaries = discoverBinaries(codexHomeDirectory);
	const selected = newestBinary(binaries);
	const cacheVersionParts = cache.status === "ok" ? parseVersion(cache.clientVersion) : undefined;
	const targetModel = cache.status === "ok" ? cache.models.find((model) => model.slug === options.model) : undefined;
	const alignment =
		selected && cacheVersionParts
			? compareVersions(selected.versionParts, cacheVersionParts) === 0
				? "aligned"
				: "mismatch"
			: "unknown";

	console.log(`① 二进制（共 ${binaries.length} 个）`);
	if (binaries.length === 0) console.log("  ✗ PATH 与版本目录里都没有找到 codex 可执行文件");
	for (const binary of binaries) {
		console.log(`  [${binary.source}] ${binary.path}`);
		const versionText = binary.versionParts ? binary.versionParts.join(".") : `版本未知（${binary.detail}）`;
		const selectedText = binary === selected ? "  ← 将被选用（版本最新）" : "";
		const aliasText = binary.aliases.length ? `  同一文件的其它路径：${binary.aliases.join("，")}` : "";
		console.log(`      版本 ${versionText}${selectedText}${aliasText}`);
	}

	console.log(`\n② 缓存：${cache.cachePath}`);
	if (cache.status === "missing") {
		console.log("  ✗ 文件不存在：codex 还没有成功拉取过模型目录");
	} else if (cache.status === "unreadable") {
		console.log(`  ✗ 无法解析（${cache.reason}）；若 codex 正在重写该文件，稍后重跑`);
	} else {
		console.log(`  client_version：${cache.clientVersion ?? "（缺失）"}`);
		console.log(`  fetched_at：${cache.fetchedAt ?? "（缺失）"}`);
		console.log(`  模型数量：${cache.models.length}`);
		if (targetModel) {
			console.log(`  目标模型 ${options.model}：✓ 在缓存里（显示名 ${targetModel.displayName ?? "（无）"}）`);
		} else {
			console.log(`  ✗ 目标模型 ${options.model} 不在缓存里`);
			const caseVariants = cache.models
				.map((model) => model.slug)
				.filter((slug) => slug.toLowerCase() === options.model.toLowerCase());
			// 缓存里的 slug 全小写、显示名才首字母大写，很容易把显示名当成 slug 传进来，所以单独提示。
			if (caseVariants.length) {
				console.log(`    提示：缓存里有仅大小写不同的 ${caseVariants.join("、")}——slug 必须逐字符一致`);
			}
			console.log(`    缓存里的模型：${cache.models.map((model) => model.slug).join("、") || "（空）"}`);
		}
	}

	console.log("\n③ 版本对齐");
	if (alignment === "unknown") {
		console.log(`  ? 无法判定：${unknownAlignmentReason(selected, cache)}`);
	} else {
		console.log(`  将选用的二进制：${selected.path}`);
		const comparison = `二进制 ${selected.versionParts.join(".")} vs 缓存 client_version ${cache.clientVersion}`;
		if (alignment === "aligned") {
			console.log(`  ${comparison}：✓ 一致，缓存可被直接复用`);
		} else {
			console.log(`  ${comparison}`);
			console.log("  ⚠ 版本不一致：会触发刷新，网络不佳时会回退 fallback 元数据");
		}
	}
	// 终端里直接敲 codex 用的是 PATH 上第一个命中，未必是将被选用的那个，所以每个二进制都对照一遍。
	if (binaries.length > 1) {
		console.log("  各二进制与缓存 client_version 的对照：");
		for (const binary of binaries) {
			const versionText = binary.versionParts ? binary.versionParts.join(".") : "版本未知";
			console.log(`    ${alignmentMark(binary, cacheVersionParts)} ${versionText}  ${binary.path}`);
		}
	}

	const verdict = judgeDiagnosis({ alignment, cache, targetModel, model: options.model });
	console.log("\n④ 结论与建议");
	console.log(`  本次判定：${verdict.title}`);
	console.log(`  依据：${verdict.evidence}`);
	console.log("\n  三种判定与对应修法（▶ = 本次命中）：");
	for (const judgement of JUDGEMENTS) {
		console.log(`  ${judgement.name === verdict.judgement ? "▶" : " "} ${judgement.name}`);
		console.log(`      特征：${judgement.sign}`);
		console.log(`      修法：${judgement.fix}`);
	}

	const problems = [];
	if (alignment === "mismatch") problems.push("版本不一致");
	if (!targetModel) problems.push(`目标模型 ${options.model} 不在缓存里`);
	if (alignment === "unknown") problems.push("无法判定版本是否一致");
	const exitCode = problems.length ? EXIT_FOUND_PROBLEM : 0;
	console.log(`\n退出码：${exitCode}${problems.length ? `（${problems.join("；")}）` : ""}`);
	return exitCode;
}

process.exitCode = main();
