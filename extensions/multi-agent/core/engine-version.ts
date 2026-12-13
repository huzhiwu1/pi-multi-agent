/**
 * 「本会话加载的是哪一版代码」——用来回答一个反复发生的问题：
 * 派出去的任务为什么跑的是旧逻辑？
 *
 * 为什么必须有：扩展是**进程启动时加载**的，改完代码不等于生效，得 `/reload`。
 * 2026-12-13 一夜之间，三个外派任务因为同一个已修的 bug（daemon 会话未关导致 resume 撞
 * "already open"）整轮报废——修复就在工作区里，只是本进程还跑着旧版本。
 * 这类浪费没有任何报错，只能靠"事后比对"发现，所以要把判据做成**可读的一行**。
 *
 * 判据：进程加载时刻 vs 当前 HEAD 的提交时刻。HEAD 的提交发生在加载之后 = 本会话落后。
 * 不用文件 mtime：构建/格式化会让 mtime 乱跳，而"有没有新提交"才是我们要关心的分界线。
 */
import { execFileSync } from "node:child_process";

/** 加载时刻与当时的 HEAD：只在首次 import 时算一次（就是进程加载这一版代码的时刻）。 */
const loadedAt = Date.now();
const headAtLoad = readHead();

function readHead(cwd?: string): { sha?: string; committedAt?: number } {
	try {
		const out = execFileSync("git", ["log", "-1", "--format=%H %ct"], {
			cwd: cwd ?? process.cwd(),
			encoding: "utf8",
			timeout: 3000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		const [sha, seconds] = out.split(" ");
		return { sha, committedAt: Number(seconds) * 1000 };
	} catch {
		// 非 git 目录（或没装 git）：不判新鲜度，而不是把所有人都标成"落后"
		return {};
	}
}

export interface EngineFreshness {
	/** 本会话加载时的 HEAD（短 sha）。 */
	loadedHead?: string;
	/** 工作区当前 HEAD（短 sha）。 */
	currentHead?: string;
	/** true = 加载后又有了新提交，本会话跑的是旧逻辑。 */
	stale: boolean;
	/** 供 UI 直接显示的一句话；不落后时为空。 */
	hint: string;
}

/**
 * 读当前状态。**每次调用都重新读 HEAD**——它就是用来发现"这期间又有提交"的。
 * 读不到 git 时返回 `stale: false` 且无 hint：宁可不提醒，也不制造假警报。
 */
export function engineFreshness(cwd?: string): EngineFreshness {
	const short = (sha?: string) => sha?.slice(0, 7);
	if (!headAtLoad.sha) return { stale: false, hint: "" };
	const now = readHead(cwd);
	if (!now.sha) return { loadedHead: short(headAtLoad.sha), stale: false, hint: "" };
	const stale = (now.committedAt ?? 0) > loadedAt && now.sha !== headAtLoad.sha;
	return {
		loadedHead: short(headAtLoad.sha),
		currentHead: short(now.sha),
		stale,
		hint: stale
			? `⚠ 本会话加载的是 ${short(headAtLoad.sha)}，仓库已是 ${short(now.sha)}：新改动要 /reload 才生效（派出去的任务仍按旧逻辑跑）`
			: "",
	};
}

/** 测试用：把"加载时刻"回拨，模拟"加载后又有人提交"。 */
export const engineLoadedAt = (): number => loadedAt;
