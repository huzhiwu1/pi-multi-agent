/**
 * 仅用于本仓库的 `tsc --noEmit` 类型检查：typebox 由 Pi 运行时提供，
 * 仓库内不装依赖（保持零依赖），所以这里给一个最小声明。
 * 真实 schema 的类型推导交给运行时的 Pi，扩展里只用到 Type.Object/Array/Optional/String/Number/Boolean。
 */
declare module "typebox" {
	export const Type: any;
	export type Static<T, K extends PropertyKey = never> = any;
	export type TSchema = any;
}
