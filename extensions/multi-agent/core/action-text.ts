/**
 * 动作行的「去外壳」：把 `Bash /bin/zsh -lc "cat x"` 还原成 `Bash cat x`。
 *
 * 为什么需要（2026-12-14 用户实测）：派发时 codex/qoder 都会用一层 shell 包装执行命令
 * （`/bin/zsh -lc '…'`、`bash -c "…"`），有时还前置 `set -o pipefail`。这层包装对读屏的人是纯噪声：
 * 真正有用的是"它执行了什么"，而不是"它通过哪个 shell 执行"。底部面板一行只有 68 字符，
 * 包装就能吃掉 20 多个。
 *
 * 边界（故意保守）：只剥**最外层**、且能配对的那层包装。参数里出现的 `-lc`、成对的引号、
 * 甚至命令本身就叫 bash，都不动——剥错了会让人以为它跑的是另一条命令，比带噪声更糟。
 */

/** 形如 `/bin/zsh -lc …`、`zsh -lc …`、`bash -c …`、`sh -lc …` 的最外层包装。 */
const SHELL_WRAPPER = /^(?:(?:[\w./-]*\/)?(?:zsh|bash|sh))\s+-[a-z]*c\s+([\s\S]+)$/u;

/** 去掉配对的整体引号（只在首尾同类引号时；不碰内部引号）。 */
function stripOuterQuotes(text: string): string {
	const first = text.at(0);
	if ((first === '"' || first === "'") && text.length > 1 && text.at(-1) === first) return text.slice(1, -1);
	return text;
}

/**
 * 剥掉执行器自带的外壳：
 * 1. 前置的 `set -o pipefail`（codex 为拿到退出码自己加的，不是用户命令的一部分）；
 * 2. 最外层的 `<shell> -<flags>c "…"`；
 * 3. 该层配对的整体引号。
 *
 * 反直觉处：**只剥一层**。`bash -c "bash -c 'x'"` 保留了内层——那层可能是命令本身的一部分
 * （例如脚本里显式调用 shell），再剥就会改变语义。
 */
export function normalizeAction(text: string): string {
	let body = text.trim();
	// `set -o pipefail` 可能单独一行，也可能与命令同句（`set -o pipefail; rg …`）。
	// 分隔符可能是换行、`;`，或**已经被人压成空格**（调用方先 oneLine 再进来就会这样）。
	body = body.replace(/^set\s+-o\s+pipefail(?:\s*[;\n]\s*|\s+)/u, "");
	const wrapped = SHELL_WRAPPER.exec(body);
	if (wrapped) body = stripOuterQuotes(wrapped[1].trim());
	return body.trim();
}
