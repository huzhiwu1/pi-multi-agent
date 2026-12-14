/**
 * 给运行卡和面板提供两样东西：低成本的日志快照 + 文件的"内容版本"。
 *
 * 为什么版本也放这里：两处缓存（卡片三槽、面板单槽）过去各自算 `size:mtimeMs`，
 * 既会重写同一份逻辑，又都漏掉了两类真实变化（原子替换换了 inode、同一毫秒内原地改写）。
 * 版本与读取用同一套 stat/bigint，才不会出现"版本说没变、内容其实变了"。
 *
 * 快照不上缓存：缓存由视图自己持有（只有视图知道何时重绘）。
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

/**
 * 文件的内容版本：`ino:size:mtimeNs`。
 *
 * 为什么三个都要（评审 R2 实测的漏网场景）：
 * - `ino`：原子替换（写临时文件 + rename）会**换 inode**，此时 size/mtime 可以和旧文件完全一样；
 * - `mtimeNs`：同一毫秒内的两次原地改写，ms 级时间戳看不出来，纳秒级能；
 * - `size`：轮转截断后 size 可能回到旧值，配合另外两个才不误判。
 * 取不到（文件还不存在）→ 空串，与"初始版本"相同，免得首帧白读一次。
 */
export function fileVersionOf(path: string): string {
	try {
		return versionOfStat(statSync(path, { bigint: true }));
	} catch {
		return "";
	}
}

/**
 * 版本串：`dev:ino:size:mtimeNs`。
 *
 * 为什么带 `dev`（评审 R2 的跨环境意见）：inode 只在**同一设备内**唯一；容器 overlay / 跨设备 bind mount
 * 上，不同文件的 inode 可能撞号，缺 dev 会把两个文件当成同一个版本。
 * 注意契约是「元数据版本」：NFS 属性缓存、被恢复的 mtime、硬链接别名改写仍可能看不见——
 * 那不是键能解决的问题，是"缓存只用于渲染"的边界。
 */
function versionOfStat(stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }): string {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

/**
 * 尾部快照。`complete=false` 表示这一帧**没读全**（文件缺失/打开失败/短读），
 * 调用方据此决定"要不要把这个版本写进缓存"——把失败的结果缓存下来，
 * 会让文件恢复可读之后仍然一直显示旧数据（评审 R1）。
 */
export interface TailSnapshot {
	lines: string[];
	readBytes: number;
	/**
	 * 这份快照对应的版本，**取自打开的那个描述符**（而不是先 stat 路径再读）。
	 * 轮转/替换发生在两者之间时，路径版本会和实际读到的内容不一致（评审 R2）。
	 */
	version: string;
	complete: boolean;
}

/**
 * 末尾被切断的多字节序列的起点（返回可安全解码的长度）。
 *
 * 为什么不能"解码后砍掉 U+FFFD"（评审 R3）：文件里**合法**存在 U+FFFD 时，那句话也成立，
 * 于是正常的替换符会被误删。正确做法是在字节层判断：从末尾回看续字节，
 * 用首字节算应有长度，缺几个就切掉几个。
 */
function safeUtf8Length(bytes: Buffer): number {
	let index = bytes.length - 1;
	let continuations = 0;
	while (index >= 0 && continuations < 3 && (bytes[index] & 0xc0) === 0x80) {
		index -= 1;
		continuations += 1;
	}
	if (index < 0) return bytes.length;
	const lead = bytes[index];
	const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
	return continuations + 1 < need ? index : bytes.length;
}

/** 文件缺失或正在轮转时允许这一帧为空，观察面仍可渲染其余信息。 */
export function readTailLines(
	path: string,
	{ maxBytes = 96 * 1024, read = readSync }: { maxBytes?: number; read?: typeof readSync } = {},
): TailSnapshot {
	try {
		const descriptor = openSync(path, "r");
		try {
			// 从打开的文件取尺寸与版本：避免轮转时用旧文件的偏移读新文件，也让缓存键描述"实际读到的那份"。
			const stat = fstatSync(descriptor, { bigint: true });
			const version = versionOfStat(stat);
			const size = Number(stat.size);
			const offset = Math.max(0, size - maxBytes);
			const probe = offset > 0 ? 1 : 0;
			const buffer = Buffer.alloc(size - offset + probe);
			const readBytes = read(descriptor, buffer, 0, buffer.length, offset - probe);
			// 短读 = 这一帧不完整（另一进程正在追加/截断）。返回已有片段，但**不许当作完整快照**。
			const complete = readBytes === buffer.length;
			const bytes = buffer.subarray(0, readBytes);
			let start = probe;
			// 前一字节若是换行，切点处就是完整行。否则先按字节跳过半行，避免解码半个 UTF-8 字符。
			if (probe && bytes[0] !== 0x0a) {
				const newline = bytes.indexOf(0x0a);
				start = newline === -1 ? readBytes : newline + 1;
			}
			const body = bytes.subarray(start);
			const text = body.length ? body.subarray(0, safeUtf8Length(body)).toString("utf8") : "";
			const lines = text ? text.split("\n") : [];
			if (lines.at(-1) === "") lines.pop();
			return { lines, readBytes, version, complete };
		} finally {
			closeSync(descriptor);
		}
	} catch {
		return { lines: [], readBytes: 0, version: "", complete: false };
	}
}
