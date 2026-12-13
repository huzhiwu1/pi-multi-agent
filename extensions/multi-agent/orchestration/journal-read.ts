/**
 * 把整份编排日志读出来（分页读到底）。
 *
 * 为什么单独成模块：port.ts 是装配根且长期贴着 450 行上限，而"怎么读日志"是纯读取逻辑，
 * 与装配无关；抽出来之后 port 只留一行调用。
 *
 * 三条不能改的约束（都是踩过的坑）：
 *  1. **必须显式 `order: "ascending"`**：上游 EntryQuery 默认是 descending（最新在前），
 *     反过来喂给 fold 会让每个 run 的链从 seq=2 开始，被判"链头缺失"（实测踩过）。
 *  2. **必须分页取完**：只取第一页（1000）会让待答/相位静默停在旧事实上。
 *  3. **只读实例也要能读**：第二个 Pi 因 owner.lock 降级只读时，观测面不能瞎——
 *     所以这里只要求 storage 存在，不要求可写。
 */
import type { JournalEntry } from "./journal.js";

/** 单页读取器：由 port 在类型已知处构造（这样本模块不复制上游 storage 的类型）。
 *  query/cursor 用 unknown：上游的 conversationId 是 branded 类型（编译期区分用途），
 *  本模块不 import pi-durable，只能以 unknown 收下再原样传回（运行时就是 number）。 */
export type PageScanner = (
	query: { conversationId: unknown; order: "ascending" },
	limit: number,
	cursor: unknown,
) => Promise<{
	readonly items: readonly { kind: string; data: unknown }[];
	readonly next?: unknown;
}>;

/**
 * 读全部条目。
 * `storage` 缺失时**抛错**而不是返回空数组：把"读不到"伪装成"没有内容"是最坏的失败方式
 * （提问列表会永远显示 0 待答）。调用方负责把错误暴露给用户。
 */
export async function readAllJournalEntries(scan: PageScanner, conversationId: number | undefined): Promise<JournalEntry[]> {
	if (conversationId === undefined) return [];
	const items: JournalEntry[] = [];
	let cursor: unknown;
	for (let page = 0; page < 50; page++) {
		const scanned = await scan({ conversationId, order: "ascending" }, 1000, cursor);
		items.push(...scanned.items.map((item: { kind: string; data: unknown }) => ({ kind: item.kind, data: item.data }) as JournalEntry));
		cursor = scanned.next;
		if (cursor === undefined || scanned.items.length === 0) break;
	}
	return items;
}
