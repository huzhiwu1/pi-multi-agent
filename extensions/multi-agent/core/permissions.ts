/**
 * Share the protection policy between agents.json validation and the write guard.
 * Configuration can extend the existing defaults. Exceptions apply to individual
 * paths so a single permission entry cannot release an entire subtree.
 */
import { isAbsolute, posix, matchesGlob } from "node:path";

export interface PermissionsConfig {
	roots?: string[];
	protected?: string[];
	protectedAllow?: string[];
}

const PROTECTED = [
	/^\.git(\/|$)/,
	/^node_modules(\/|$)/,
	/(^|\/)\.env(\.|$)/,
	/(^|\/)id_(rsa|ed25519)(\.|$)/,
	/(^|\/)\.ssh(\/|$)/,
	/(^|\/)\.aws(\/|$)/,
	/(^|\/)credentials(\.json)?$/i,
];

export function isProtectedPath(path: string, config?: PermissionsConfig): boolean {
	return PROTECTED.some((pattern) => pattern.test(path)) || (config?.protected ?? []).some((pattern) => matchesGlob(path, pattern));
}

// Immutable repository metadata and credential paths remain protected even with a configured exception.
const IMMUTABLE = /(^|\/)(?:\.git|\.ssh|\.aws|credentials(?:\.json)?|id_(?:rsa|ed25519)[^/]*)(?:\/|$)|\.(?:pem|key)$/i;

export function validatePermissions(config: PermissionsConfig): string[] {
	const errors: string[] = [];
	for (const root of config.roots ?? []) {
		if (!isAbsolute(root)) errors.push(`permissions.roots: ${root} must be an absolute path`);
	}
	for (const path of config.protectedAllow ?? []) {
		// Compare canonical root-relative names so a spelling variation cannot broaden the grant.
		if (
			isAbsolute(path) ||
			path.startsWith("../") ||
			path === ".." ||
			posix.normalize(path) !== path ||
			/[*?{}[\]\\]/.test(path) ||
			IMMUTABLE.test(path) ||
			!isProtectedPath(path, config)
		) {
			errors.push(`permissions.protectedAllow: ${path} must name an exact protected path`);
		}
	}
	return errors;
}
