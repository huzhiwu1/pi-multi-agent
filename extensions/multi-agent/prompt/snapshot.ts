import { createHash } from "node:crypto";
import type { CompiledPrompt } from "./types.js";

export type PromptSnapshot = {
	hash: string;
	stablePrefixHash: string;
	bytes: number;
	stablePrefixBytes: number;
	layerHashes: Record<string, string>;
	layerBytes: Record<string, number>;
	trims: string[];
};

export function snapshotCompiledPrompt(prompt: CompiledPrompt): PromptSnapshot {
	return {
		hash: createHash("sha256").update(prompt.text, "utf8").digest("hex"),
		stablePrefixHash: createHash("sha256").update(prompt.stablePrefix, "utf8").digest("hex"),
		bytes: prompt.bytes,
		stablePrefixBytes: Buffer.byteLength(prompt.stablePrefix, "utf8"),
		layerHashes: { ...prompt.layerHashes },
		layerBytes: { ...(prompt.layerBytes ?? {}) },
		trims: [...prompt.trims],
	};
}
