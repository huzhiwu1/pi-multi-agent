/**
 * 极薄的 entry 定义器：`kind` + 类型守卫。
 *
 * 为什么需要它（而不是直接用 pi-durable 的 `defineEntry`）：pi-durable 是 Pi monorepo 的
 * **workspace 包，没有发布到 npm**。`journal.ts` / `question-journal.ts` 会被扩展入口静态导入
 * （`ui/questions.ts` → `state.ts` → 入口），所以只要它们静态 import pi-durable，
 * 没 clone Pi 源码的机器就**连扩展都加载不起来**（家里那台就踩过）。
 *
 * 边界：只有 `orchestration/port.ts` 真的需要 pi-durable 的 harness，而它是**惰性导入**的，
 * 缺失时走既有的「orchestration unavailable」降级。本文件让"记账"这部分彻底摆脱那个依赖。
 *
 * 与上游 `Entry<D>` 结构等价（`{kind, is}`），所以把这些定义交给 `tx.appendEntry()` 仍然成立；
 * 唯一损失是 `JsonValue` 的编译期约束——payload 都是我们自己写的纯 JSON 结构，测试覆盖了往返。
 */

/** 一条日志条目在账本里的形状：`kind` 定位种类，`data` 是负载。 */
export interface EntryRecordLike {
	readonly kind?: string;
	readonly data?: unknown;
}

/** 结构等价于 pi-durable 的 `Entry<D>`（只保留账本侧用到的两个成员）。 */
export interface EntryDefinition<D> {
	readonly kind: string;
	is(entry: EntryRecordLike | undefined): entry is { readonly kind: string; readonly data: D };
}

/**
 * 定义一种条目。
 * 空 kind 直接抛错：它在写日志与折叠日志两处都当键用，空串会让所有条目互相串味。
 */
export function defineEntry<D>(kind: string): EntryDefinition<D> {
	if (typeof kind !== "string" || kind.length === 0) throw new TypeError("Entry kind must be a non-empty string");
	return {
		kind,
		is: (entry: EntryRecordLike | undefined): entry is { readonly kind: string; readonly data: D } =>
			entry !== undefined && entry.kind === kind,
	};
}
