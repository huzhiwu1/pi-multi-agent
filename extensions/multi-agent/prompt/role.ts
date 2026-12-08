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

export type ResolvedRole = { role: RoleDefinition; matchedBy: "explicit" | "routing" | "default" };

const SANDBOX_LEVEL: Record<RoleDefinition["defaultSandbox"], number> = { read: 0, workspace: 1, full: 2 };

function assertRoleTightensProfile(role: RoleDefinition, request: RoleRoutingRequest): void {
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

export function resolveRoleForTask(roles: RoleDefinition[], request: RoleRoutingRequest): ResolvedRole {
	const roleByName = new Map(roles.map((role) => [role.name, role]));
	let role: RoleDefinition | undefined;
	let matchedBy: ResolvedRole["matchedBy"];
	if (request.role) {
		role = roleByName.get(request.role);
		if (!role) throw new Error(`Unknown explicit role: ${request.role}`);
		matchedBy = "explicit";
	} else {
		const matches = roles
			.map((candidate) => ({ role: candidate, score: routingScore(candidate, request) }))
			.filter((match): match is { role: RoleDefinition; score: number } => match.score !== undefined);
		if (matches.length) {
			const highestScore = Math.max(...matches.map((match) => match.score));
			const bestMatches = matches.filter((match) => match.score === highestScore);
			if (bestMatches.length > 1) throw new Error(`Ambiguous role routing: ${bestMatches.map((match) => match.role.name).sort().join(", ")}`);
			role = bestMatches[0]!.role;
			matchedBy = "routing";
		} else {
			role = roleByName.get(request.defaultRole);
			if (!role) throw new Error(`Unknown default role: ${request.defaultRole}`);
			matchedBy = "default";
		}
	}
	assertRoleTightensProfile(role, request);
	return { role, matchedBy };
}
