/**
 * Resolves task roles within the permissions granted by the selected profile.
 * The same permission ceiling applies whether a role comes from explicit input, routing, or a default.
 */
import type { RoleDefinition } from "./types.js";

export type RoleRoutingRequest = {
	role?: string;
	tags?: string[];
	intent?: "read" | "write";
	language?: string;
	defaultRole: string;
	profileSandbox: RoleDefinition["defaultSandbox"];
	profileAllowedSkills?: string[];
	profileAllowedPaths?: string[];
};

export type ResolvedRole<Definition extends RoleDefinition = RoleDefinition> = {
	role: Definition;
	matchedBy: "explicit" | "routing" | "default";
};

const SANDBOX_LEVEL: Record<RoleDefinition["defaultSandbox"], number> = { read: 0, workspace: 1, full: 2 };

function assertRoleTightensProfile(role: RoleDefinition, request: RoleRoutingRequest): void {
	if (typeof request.profileSandbox !== "string" || !Object.hasOwn(SANDBOX_LEVEL, request.profileSandbox)) {
		throw new Error(`Invalid profileSandbox for role ${role.name}: received ${JSON.stringify(request.profileSandbox)}`);
	}
	if (SANDBOX_LEVEL[role.defaultSandbox] > SANDBOX_LEVEL[request.profileSandbox]) {
		throw new Error(`Role ${role.name} widens sandbox from ${request.profileSandbox} to ${role.defaultSandbox}`);
	}
	if (request.profileAllowedSkills && role.allowedSkills.some((skill) => !request.profileAllowedSkills!.includes(skill))) {
		throw new Error(`Role ${role.name} widens allowed skills beyond the profile allowlist`);
	}
	if (request.profileAllowedPaths && role.allowedPaths?.some((path) => !request.profileAllowedPaths!.includes(path))) {
		throw new Error(`Role ${role.name} widens allowed paths beyond the profile allowlist`);
	}
}

function routingScore(role: RoleDefinition, request: RoleRoutingRequest): number | undefined {
	const routing = role.routing;
	if (!routing || routing.intent !== request.intent || !request.intent) return undefined;
	const requestedTags = new Set(request.tags ?? []);
	if (!routing.tags.length || !routing.tags.every((tag) => requestedTags.has(tag))) return undefined;
	if (routing.languages?.length && (!request.language || !routing.languages.includes(request.language))) return undefined;
	return routing.tags.length * 10 + (routing.languages?.length ? 1 : 0);
}

export function resolveRoleForTask<Definition extends RoleDefinition>(
	roles: Definition[],
	request: RoleRoutingRequest,
): ResolvedRole<Definition> {
	const roleByName = (name: string) => {
		const matches = roles.filter((candidate) => candidate.name === name);
		if (matches.length > 1) throw new Error(`Ambiguous role: ${name} (${matches.length} definitions)`);
		return matches[0];
	};
	let role: Definition | undefined;
	let matchedBy: ResolvedRole["matchedBy"];
	if (request.role !== undefined) {
		role = roleByName(request.role);
		if (!role)
			throw new Error(
				`Unknown explicit role: ${request.role}. Available roles: ${[...new Set(roles.map((candidate) => candidate.name))].sort().join(", ") || "(none)"}`,
			);
		matchedBy = "explicit";
	} else {
		const matches = roles
			.map((candidate) => ({ role: candidate, score: routingScore(candidate, request) }))
			.filter((match): match is { role: Definition; score: number } => match.score !== undefined);
		if (matches.length) {
			const highestScore = Math.max(...matches.map((match) => match.score));
			const bestMatches = matches.filter((match) => match.score === highestScore);
			// Reject ties so permission and prompt selection cannot depend on filesystem discovery order.
			if (bestMatches.length > 1)
				throw new Error(
					`Ambiguous role routing: ${bestMatches
						.map((match) => match.role.name)
						.sort()
						.join(", ")}`,
				);
			role = bestMatches[0]!.role;
			matchedBy = "routing";
		} else {
			role = roleByName(request.defaultRole);
			if (!role) throw new Error(`Unknown default role: ${request.defaultRole}`);
			matchedBy = "default";
		}
	}
	assertRoleTightensProfile(role, request);
	return { role, matchedBy };
}

/**
 * 角色声明的 `model:` 只有一半能用：`.pi/agents/*.md`（上游格式）里写的是 Pi 的 `provider/model`
 * （例 `anthropic/claude-opus-4-6`），那是 Pi 子会话的模型 id，传给 codex/qoder CLI 会直接失败。
 *
 * 判据：含 `/` 视为 Pi 模型 id → 忽略（回落到 profile/agents.json），别让一个兼容目录把整条派发打挂。
 */
export function cliRoleModel(role?: { defaultModel?: string }): string | undefined {
	const model = role?.defaultModel?.trim();
	if (!model || model.includes("/")) return undefined;
	return model;
}
