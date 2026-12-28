import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';

export const CONFIG_FILENAME = 'pi-better-skills.json';
export const DEFAULT_TARGET_DIR = '.agents/skills';
export const DEFAULT_MODE: InstallMode = 'symlink';

export type InstallMode = 'symlink' | 'copy';

export interface ResolvedConfig {
	skillsDir: string;
	targetDir: string;
	mode: InstallMode;
	configPath: string;
	isDefaultSkillsDir: boolean;
}

export type ConfigResult = { ok: true; config: ResolvedConfig } | { ok: false; error: string };
export type SkillsDirCheck = { ok: true; dir: string } | { ok: false; error: string };

const ALLOWED_KEYS = new Set(['skillsDir', 'targetDir', 'mode']);

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && 'code' in error;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expandPath(rawPath: string, configPath: string, homeDir: string): string {
	if (rawPath === '~') return homeDir;
	if (rawPath.startsWith('~/')) return join(homeDir, rawPath.slice(2));
	if (isAbsolute(rawPath)) return rawPath;
	return resolve(dirname(configPath), rawPath);
}

function normalizeTargetDir(rawTargetDir: string): string | null {
	const trimmed = rawTargetDir.trim().replaceAll('\\', '/');
	if (!trimmed || trimmed.startsWith('/') || /^[A-Za-z]:\//.test(trimmed)) return null;
	const normalized = posix.normalize(trimmed).replace(/\/+$/, '');
	if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
		return null;
	}
	return normalized;
}

export function getDefaultSkillsDir(
	homeDir = homedir(),
	env: NodeJS.ProcessEnv = process.env,
): string {
	const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
	if (xdgConfigHome && isAbsolute(xdgConfigHome)) {
		return join(xdgConfigHome, 'agent-skills');
	}
	return join(homeDir, '.config', 'agent-skills');
}

export function resolveConfig(options: {
	configPath: string;
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
}): ConfigResult {
	const { configPath, homeDir = homedir(), env = process.env } = options;
	const defaultSkillsDir = getDefaultSkillsDir(homeDir, env);

	const invalid = (reason: string): ConfigResult => ({
		ok: false,
		error: `Invalid pi-better-skills config ${configPath}: ${reason}`,
	});

	let raw: string;
	try {
		raw = readFileSync(configPath, 'utf8');
	} catch (error) {
		if (isErrnoException(error) && error.code === 'ENOENT') {
			return {
				ok: true,
				config: {
					skillsDir: defaultSkillsDir,
					targetDir: DEFAULT_TARGET_DIR,
					mode: DEFAULT_MODE,
					configPath,
					isDefaultSkillsDir: true,
				},
			};
		}
		return invalid(`cannot read file (${error instanceof Error ? error.message : String(error)})`);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return invalid(`not valid JSON (${error instanceof Error ? error.message : String(error)})`);
	}

	if (!isPlainObject(parsed)) return invalid('expected a JSON object');

	const unknownKeys = Object.keys(parsed).filter((key) => !ALLOWED_KEYS.has(key));
	if (unknownKeys.length > 0) {
		return invalid(
			`unknown key(s) ${unknownKeys.join(', ')}; supported keys are "skillsDir", "targetDir", and "mode"`,
		);
	}

	let skillsDir = defaultSkillsDir;
	let isDefaultSkillsDir = true;
	if (parsed.skillsDir !== undefined) {
		if (typeof parsed.skillsDir !== 'string' || parsed.skillsDir.trim() === '') {
			return invalid(`"skillsDir" must be a non-empty string`);
		}
		skillsDir = expandPath(parsed.skillsDir.trim(), configPath, homeDir);
		isDefaultSkillsDir = false;
	}

	let targetDir = DEFAULT_TARGET_DIR;
	if (parsed.targetDir !== undefined) {
		if (typeof parsed.targetDir !== 'string') {
			return invalid(`"targetDir" must be a relative directory path inside the project`);
		}
		const normalized = normalizeTargetDir(parsed.targetDir);
		if (!normalized) {
			return invalid(`"targetDir" must be a relative path inside the project root`);
		}
		targetDir = normalized;
	}

	let mode: InstallMode = DEFAULT_MODE;
	if (parsed.mode !== undefined) {
		if (parsed.mode !== 'symlink' && parsed.mode !== 'copy') {
			return invalid(`"mode" must be "symlink" or "copy"`);
		}
		mode = parsed.mode;
	}

	return {
		ok: true,
		config: {
			skillsDir,
			targetDir,
			mode,
			configPath,
			isDefaultSkillsDir,
		},
	};
}

export function checkSkillsDir(config: ResolvedConfig): SkillsDirCheck {
	const where = config.isDefaultSkillsDir
		? `Skills library ${config.skillsDir}`
		: `Skills library ${config.skillsDir} (configured in ${config.configPath})`;

	try {
		if (statSync(config.skillsDir).isDirectory()) {
			return { ok: true, dir: config.skillsDir };
		}
		return { ok: false, error: `${where} is not a directory` };
	} catch (error) {
		if (isErrnoException(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
			const hint = config.isDefaultSkillsDir
				? ` Create it or set "skillsDir" in ${config.configPath}.`
				: '';
			return { ok: false, error: `${where} does not exist.${hint}` };
		}
		return {
			ok: false,
			error: `${where} cannot be accessed (${error instanceof Error ? error.message : String(error)})`,
		};
	}
}
