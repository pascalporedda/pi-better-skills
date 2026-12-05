import {
	cpSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseFrontmatter, type ExecResult } from "@earendil-works/pi-coding-agent";
import type { InstallMode, ResolvedConfig } from "./config.ts";

export type TrackingState = "local" | "tracked";
export type InstallKind = InstallMode;

export interface LibrarySkill {
	dirName: string;
	sourcePath: string;
	name: string;
	description: string;
	body: string;
}

export interface InstalledEntry {
	dirName: string;
	path: string;
	name: string;
	kind: InstallKind;
	excluded: boolean;
	tracking: TrackingState;
}

export interface ProjectContext {
	projectRoot: string;
	targetDir: string;
	targetRoot: string;
	isGitRepo: boolean;
	excludeFile: string | null;
}

export interface SkillEntry {
	skill: LibrarySkill;
	installed: InstalledEntry | null;
}

export interface ProjectSkillsState {
	project: ProjectContext;
	entries: SkillEntry[];
	repoOnly: InstalledEntry[];
}

export type SkillChange =
	| {
			type: "install";
			skill: LibrarySkill;
			tracking: TrackingState;
			kind: InstallKind;
	  }
	| {
			type: "remove";
			skill: LibrarySkill;
			installed: InstalledEntry;
	  }
	| {
			type: "update";
			skill: LibrarySkill;
			installed: InstalledEntry;
			tracking: TrackingState;
			kind: InstallKind;
			replaceFiles: boolean;
	  };

export interface ApplySummary {
	installed: number;
	installedLocal: number;
	installedTracked: number;
	removed: number;
	updated: number;
}

export type ExecFn = (
	command: string,
	args: string[],
	options?: { cwd?: string },
) => Promise<ExecResult>;

const COPY_SKIP_NAMES = new Set([".venv", "__pycache__", ".DS_Store", ".git"]);

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error;
}

function parseSkillFile(skillFilePath: string, fallbackName: string): {
	name: string;
	description: string;
	body: string;
} {
	const raw = readFileSync(skillFilePath, "utf8");
	const { frontmatter, body } = parseFrontmatter<{ name?: unknown; description?: unknown }>(raw);
	const name =
		typeof frontmatter.name === "string" && frontmatter.name.trim() !== ""
			? frontmatter.name.trim()
			: fallbackName;
	const description =
		typeof frontmatter.description === "string"
			? frontmatter.description.replace(/\s+/g, " ").trim()
			: "";
	return { name, description, body: body.trim() };
}

export function loadLibrarySkills(skillsDir: string): LibrarySkill[] {
	const skills: LibrarySkill[] = [];
	for (const entryName of readdirSync(skillsDir)) {
		if (entryName.startsWith(".")) continue;
		const sourcePath = join(skillsDir, entryName);

		try {
			if (!statSync(sourcePath).isDirectory()) continue;
		} catch (error) {
			if (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) continue;
			throw error;
		}

		const skillFile = join(sourcePath, "SKILL.md");
		let parsed: { name: string; description: string; body: string };
		try {
			parsed = parseSkillFile(skillFile, entryName);
		} catch (error) {
			if (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) continue;
			throw error;
		}

		skills.push({
			dirName: entryName,
			sourcePath,
			name: parsed.name,
			description: parsed.description,
			body: parsed.body,
		});
	}

	return skills.sort(
		(a, b) =>
			a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
			a.dirName.localeCompare(b.dirName),
	);
}

export async function resolveProjectContext(
	exec: ExecFn,
	cwd: string,
	targetDir: string,
): Promise<ProjectContext> {
	let projectRoot = cwd;
	let isGitRepo = false;
	let excludeFile: string | null = null;

	try {
		const topLevel = await exec("git", ["rev-parse", "--show-toplevel"], { cwd });
		if (topLevel.code === 0 && topLevel.stdout.trim() !== "") {
			projectRoot = topLevel.stdout.trim();
			isGitRepo = true;
			const excludeRes = await exec("git", ["rev-parse", "--git-path", "info/exclude"], {
				cwd: projectRoot,
			});
			if (excludeRes.code === 0 && excludeRes.stdout.trim() !== "") {
				excludeFile = resolve(projectRoot, excludeRes.stdout.trim());
			}
		}
	} catch {
		isGitRepo = false;
	}

	return {
		projectRoot,
		targetDir,
		targetRoot: join(projectRoot, ...targetDir.split("/")),
		isGitRepo,
		excludeFile,
	};
}

function normalizeExcludePattern(line: string): string {
	return line.trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

function readExcludeSet(excludeFile: string | null): Set<string> {
	const patterns = new Set<string>();
	if (!excludeFile) return patterns;

	let raw: string;
	try {
		raw = readFileSync(excludeFile, "utf8");
	} catch (error) {
		if (isErrnoException(error) && error.code === "ENOENT") return patterns;
		throw error;
	}

	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		patterns.add(normalizeExcludePattern(trimmed));
	}
	return patterns;
}

function updateExcludeFile(
	excludeFile: string,
	toAdd: Iterable<string>,
	toRemove: Iterable<string>,
): void {
	const addList = [...new Set(toAdd)].map(normalizeExcludePattern);
	const removeSet = new Set([...toRemove].map(normalizeExcludePattern));
	if (addList.length === 0 && removeSet.size === 0) return;

	let existing = "";
	try {
		existing = readFileSync(excludeFile, "utf8");
	} catch (error) {
		if (!isErrnoException(error) || error.code !== "ENOENT") throw error;
	}

	const rawLines = existing === "" ? [] : existing.replace(/\r?\n$/, "").split(/\r?\n/);
	const keptLines: string[] = [];
	const remainingPatterns = new Set<string>();
	let changed = false;

	for (const line of rawLines) {
		const trimmed = line.trim();
		if (trimmed && !trimmed.startsWith("#")) {
			const normalized = normalizeExcludePattern(trimmed);
			if (removeSet.has(normalized)) {
				changed = true;
				continue;
			}
			remainingPatterns.add(normalized);
		}
		keptLines.push(line);
	}

	for (const pattern of addList) {
		if (removeSet.has(pattern) || remainingPatterns.has(pattern)) continue;
		keptLines.push(pattern);
		remainingPatterns.add(pattern);
		changed = true;
	}

	if (!changed) return;

	mkdirSync(dirname(excludeFile), { recursive: true });
	const output = keptLines.length === 0 ? "" : `${keptLines.join("\n")}\n`;
	writeFileSync(excludeFile, output, "utf8");
}

function scanInstalledEntries(project: ProjectContext): InstalledEntry[] {
	let names: string[];
	try {
		names = readdirSync(project.targetRoot);
	} catch (error) {
		if (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
			return [];
		}
		throw error;
	}

	const excludeSet = readExcludeSet(project.excludeFile);
	const installed: InstalledEntry[] = [];

	for (const entryName of names) {
		if (entryName.startsWith(".")) continue;
		const entryPath = join(project.targetRoot, entryName);
		const stat = lstatSync(entryPath);

		let kind: InstallKind;
		if (stat.isSymbolicLink()) {
			kind = "symlink";
		} else if (stat.isDirectory()) {
			kind = "copy";
		} else {
			continue;
		}

		let parsedName = entryName;
		try {
			parsedName = parseSkillFile(join(entryPath, "SKILL.md"), entryName).name;
		} catch (error) {
			if (!isErrnoException(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
				throw error;
			}
		}

		const excludePattern = `${project.targetDir}/${entryName}`;
		const excluded = project.isGitRepo && excludeSet.has(excludePattern);
		const tracking: TrackingState = project.isGitRepo ? (excluded ? "local" : "tracked") : "local";

		installed.push({
			dirName: entryName,
			path: entryPath,
			name: parsedName,
			kind,
			excluded,
			tracking,
		});
	}

	return installed.sort(
		(a, b) =>
			a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
			a.dirName.localeCompare(b.dirName),
	);
}

export function loadProjectSkillsState(
	project: ProjectContext,
	librarySkills: LibrarySkill[],
): ProjectSkillsState {
	const installedList = scanInstalledEntries(project);
	const claimed = new Set<string>();
	const matchedBySkill = new Map<string, InstalledEntry>();

	for (const skill of librarySkills) {
		const exact = installedList.find(
			(item) => !claimed.has(item.dirName) && item.dirName === skill.dirName,
		);
		if (exact) {
			claimed.add(exact.dirName);
			matchedBySkill.set(skill.dirName, exact);
		}
	}

	for (const skill of librarySkills) {
		if (matchedBySkill.has(skill.dirName)) continue;
		const byName = installedList.find(
			(item) =>
				!claimed.has(item.dirName) &&
				(item.name === skill.name ||
					item.dirName === skill.name ||
					item.name === skill.dirName),
		);
		if (byName) {
			claimed.add(byName.dirName);
			matchedBySkill.set(skill.dirName, byName);
		}
	}

	return {
		project,
		entries: librarySkills.map((skill) => ({
			skill,
			installed: matchedBySkill.get(skill.dirName) ?? null,
		})),
		repoOnly: installedList.filter((item) => !claimed.has(item.dirName)),
	};
}

function desiredInstallKind(
	isGitRepo: boolean,
	tracking: TrackingState,
	defaultMode: InstallMode,
): InstallKind {
	if (isGitRepo && tracking === "tracked") return "copy";
	return defaultMode;
}

export function planSkillChanges(
	state: ProjectSkillsState,
	desired: ReadonlyMap<string, TrackingState>,
	config: ResolvedConfig,
): SkillChange[] {
	const changes: SkillChange[] = [];

	for (const entry of state.entries) {
		const wantedTracking = desired.get(entry.skill.dirName) ?? null;

		if (entry.installed === null && wantedTracking !== null) {
			changes.push({
				type: "install",
				skill: entry.skill,
				tracking: wantedTracking,
				kind: desiredInstallKind(state.project.isGitRepo, wantedTracking, config.mode),
			});
			continue;
		}

		if (entry.installed !== null && wantedTracking === null) {
			changes.push({
				type: "remove",
				skill: entry.skill,
				installed: entry.installed,
			});
			continue;
		}

		if (
			entry.installed !== null &&
			wantedTracking !== null &&
			state.project.isGitRepo &&
			wantedTracking !== entry.installed.tracking
		) {
			const kind = desiredInstallKind(true, wantedTracking, config.mode);
			changes.push({
				type: "update",
				skill: entry.skill,
				installed: entry.installed,
				tracking: wantedTracking,
				kind,
				replaceFiles: entry.installed.kind !== kind,
			});
		}
	}

	return changes;
}

export function getCopiedPathsToDelete(changes: readonly SkillChange[]): string[] {
	const paths: string[] = [];
	for (const change of changes) {
		if (change.type === "remove" && change.installed.kind === "copy") {
			paths.push(`${change.installed.dirName}`);
		} else if (
			change.type === "update" &&
			change.replaceFiles &&
			change.installed.kind === "copy"
		) {
			paths.push(`${change.installed.dirName}`);
		}
	}
	return paths;
}

function writeSkillEntry(sourcePath: string, destPath: string, kind: InstallKind): void {
	mkdirSync(dirname(destPath), { recursive: true });
	if (kind === "symlink") {
		symlinkSync(sourcePath, destPath, "dir");
		return;
	}
	cpSync(sourcePath, destPath, {
		recursive: true,
		dereference: true,
		filter: (src) => !COPY_SKIP_NAMES.has(basename(src)),
	});
}

function pruneEmptyTargetDirs(project: ProjectContext): void {
	const segments = project.targetDir.split("/");
	for (let depth = segments.length; depth >= 1; depth--) {
		const dirPath = join(project.projectRoot, ...segments.slice(0, depth));
		try {
			if (readdirSync(dirPath).length === 0) {
				rmdirSync(dirPath);
			} else {
				break;
			}
		} catch (error) {
			if (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
				continue;
			}
			break;
		}
	}
}

export function applySkillChanges(
	project: ProjectContext,
	changes: readonly SkillChange[],
): ApplySummary {
	const summary: ApplySummary = {
		installed: 0,
		installedLocal: 0,
		installedTracked: 0,
		removed: 0,
		updated: 0,
	};

	const excludeAdd: string[] = [];
	const excludeRemove: string[] = [];

	for (const change of changes) {
		if (change.type === "install") {
			const destPath = join(project.targetRoot, change.skill.dirName);
			writeSkillEntry(change.skill.sourcePath, destPath, change.kind);
			if (project.isGitRepo) {
				const pattern = `${project.targetDir}/${change.skill.dirName}`;
				if (change.tracking === "local") {
					excludeAdd.push(pattern);
					summary.installedLocal++;
				} else {
					excludeRemove.push(pattern);
					summary.installedTracked++;
				}
			}
			summary.installed++;
			continue;
		}

		if (change.type === "remove") {
			rmSync(change.installed.path, { recursive: true, force: true });
			if (project.isGitRepo) {
				excludeRemove.push(`${project.targetDir}/${change.installed.dirName}`);
			}
			summary.removed++;
			continue;
		}

		if (change.replaceFiles) {
			rmSync(change.installed.path, { recursive: true, force: true });
			const destPath = join(project.targetRoot, change.skill.dirName);
			writeSkillEntry(change.skill.sourcePath, destPath, change.kind);
			if (change.installed.dirName !== change.skill.dirName) {
				excludeRemove.push(`${project.targetDir}/${change.installed.dirName}`);
			}
		}

		if (project.isGitRepo) {
			const activeDirName = change.replaceFiles
				? change.skill.dirName
				: change.installed.dirName;
			const pattern = `${project.targetDir}/${activeDirName}`;
			if (change.tracking === "local") {
				excludeAdd.push(pattern);
			} else {
				excludeRemove.push(pattern);
			}
		}
		summary.updated++;
	}

	if (project.isGitRepo && project.excludeFile) {
		updateExcludeFile(project.excludeFile, excludeAdd, excludeRemove);
	}

	if (summary.removed > 0) {
		pruneEmptyTargetDirs(project);
	}

	return summary;
}
