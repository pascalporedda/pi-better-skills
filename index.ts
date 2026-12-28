import { join } from 'node:path';
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	getAgentDir,
} from '@earendil-works/pi-coding-agent';
import {
	decodePrintableKey,
	fuzzyFilter,
	isKeyRelease,
	Key,
	matchesKey,
	truncateToWidth,
	wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import { checkSkillsDir, CONFIG_FILENAME, resolveConfig } from './config.ts';
import {
	applySkillChanges,
	getCopiedPathsToDelete,
	loadLibrarySkills,
	loadProjectSkillsState,
	planSkillChanges,
	resolveProjectContext,
	type ApplySummary,
	type ProjectSkillsState,
	type SkillEntry,
	type TrackingState,
} from './skills.ts';

interface MenuRow {
	text: string;
	itemIndex: number | null;
}

function hasControlChar(data: string): boolean {
	for (let i = 0; i < data.length; i++) {
		const code = data.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function extractPrintable(data: string): string | null {
	const decoded = decodePrintableKey(data);
	if (decoded !== undefined) return decoded;
	if (data.length > 0 && !data.startsWith('\x1b') && !hasControlChar(data)) {
		return data;
	}
	return null;
}

function formatSummary(summary: ApplySummary, isGitRepo: boolean, targetDir: string): string {
	const parts: string[] = [];
	if (summary.installed > 0) {
		if (isGitRepo) {
			const detail: string[] = [];
			if (summary.installedLocal > 0) detail.push(`${summary.installedLocal} local`);
			if (summary.installedTracked > 0) detail.push(`${summary.installedTracked} tracked`);
			parts.push(`installed ${summary.installed} (${detail.join(', ')})`);
		} else {
			parts.push(`installed ${summary.installed}`);
		}
	}
	if (summary.updated > 0) {
		parts.push(`updated ${summary.updated}`);
	}
	if (summary.removed > 0) {
		parts.push(`removed ${summary.removed}`);
	}
	return `Skills (${targetDir}): ${parts.join(', ')}`;
}

async function openSkillsMenu(
	ctx: ExtensionCommandContext,
	state: ProjectSkillsState,
	initialFilter: string,
): Promise<Map<string, TrackingState> | null> {
	const initialInstalled = new Set<string>();
	const working = new Map<string, TrackingState>();

	for (const entry of state.entries) {
		if (entry.installed !== null) {
			initialInstalled.add(entry.skill.dirName);
			working.set(entry.skill.dirName, entry.installed.tracking);
		}
	}

	const orderedEntries = [
		...state.entries.filter((entry) => entry.installed !== null),
		...state.entries.filter((entry) => entry.installed === null),
	];

	const confirmed = await ctx.ui.custom<boolean>((tui, theme, _keybindings, done) => {
		let mode: 'list' | 'filter' | 'preview' = 'list';
		let installedOnly = false;
		let filterText = initialFilter;
		let cursor = 0;
		let listScroll = 0;
		let previewScroll = 0;

		const getVisibleEntries = (): SkillEntry[] => {
			const base = installedOnly
				? orderedEntries.filter(
						(entry) =>
							initialInstalled.has(entry.skill.dirName) || working.has(entry.skill.dirName),
					)
				: orderedEntries;

			const trimmed = filterText.trim();
			if (!trimmed) return base;
			return fuzzyFilter(
				base,
				trimmed,
				(entry) => `${entry.skill.name} ${entry.skill.dirName} ${entry.skill.description}`,
			);
		};

		const clampCursor = (count: number) => {
			if (count === 0) {
				cursor = 0;
				return;
			}
			if (cursor >= count) cursor = count - 1;
			if (cursor < 0) cursor = 0;
		};

		const formatRow = (entry: SkillEntry, idx: number, width: number): string => {
			const pointer = idx === cursor ? theme.fg('accent', '> ') : '  ';
			const tracking = working.get(entry.skill.dirName);
			const checkbox = tracking !== undefined ? theme.fg('success', '[x]') : theme.fg('dim', '[ ]');

			let badge = '';
			if (state.project.isGitRepo && tracking !== undefined) {
				badge =
					tracking === 'tracked'
						? ` ${theme.fg('warning', '[tracked]')}`
						: ` ${theme.fg('accent', '[local]')}`;
			}

			const nameLabel =
				entry.skill.name !== entry.skill.dirName
					? `${theme.bold(entry.skill.name)} ${theme.fg('dim', `(${entry.skill.dirName})`)}`
					: theme.bold(entry.skill.name);
			const desc = entry.skill.description ? theme.fg('dim', ` - ${entry.skill.description}`) : '';

			return truncateToWidth(`${pointer}${checkbox} ${nameLabel}${badge}${desc}`, width);
		};

		const buildListRows = (visible: SkillEntry[], width: number): MenuRow[] => {
			const rows: MenuRow[] = [];

			if (visible.length === 0) {
				const emptyMsg =
					installedOnly && !filterText.trim()
						? 'No library skills installed in this project yet. Press i to show all skills.'
						: 'No matching skills.';
				rows.push({
					text: truncateToWidth(`  ${theme.fg('dim', emptyMsg)}`, width),
					itemIndex: null,
				});
			} else if (filterText.trim() !== '' || installedOnly) {
				if (installedOnly) {
					rows.push({
						text: truncateToWidth(theme.fg('dim', `Installed (${visible.length})`), width),
						itemIndex: null,
					});
				}
				visible.forEach((entry, idx) => {
					rows.push({ text: formatRow(entry, idx, width), itemIndex: idx });
				});
			} else {
				const installedItems = visible.filter((entry) => initialInstalled.has(entry.skill.dirName));
				const availableItems = visible.filter(
					(entry) => !initialInstalled.has(entry.skill.dirName),
				);

				let idx = 0;
				if (installedItems.length > 0) {
					rows.push({
						text: truncateToWidth(theme.fg('dim', `Installed (${installedItems.length})`), width),
						itemIndex: null,
					});
					for (const entry of installedItems) {
						rows.push({ text: formatRow(entry, idx, width), itemIndex: idx });
						idx++;
					}
					if (availableItems.length > 0) {
						rows.push({ text: '', itemIndex: null });
					}
				}

				if (availableItems.length > 0) {
					rows.push({
						text: truncateToWidth(theme.fg('dim', `Available (${availableItems.length})`), width),
						itemIndex: null,
					});
					for (const entry of availableItems) {
						rows.push({ text: formatRow(entry, idx, width), itemIndex: idx });
						idx++;
					}
				}
			}

			if (state.repoOnly.length > 0) {
				const filteredRepoOnly = filterText.trim()
					? fuzzyFilter(state.repoOnly, filterText.trim(), (item) => `${item.name} ${item.dirName}`)
					: state.repoOnly;

				if (installedOnly && filteredRepoOnly.length > 0) {
					rows.push({ text: '', itemIndex: null });
					rows.push({
						text: truncateToWidth(
							theme.fg('dim', `Project-only in ${state.project.targetDir} (untouched)`),
							width,
						),
						itemIndex: null,
					});
					for (const item of filteredRepoOnly) {
						const suffix = item.name !== item.dirName ? ` (${item.dirName})` : '';
						rows.push({
							text: truncateToWidth(
								`  ${theme.fg('dim', '[repo]')} ${theme.fg('dim', `${item.name}${suffix}`)}`,
								width,
							),
							itemIndex: null,
						});
					}
				} else if (!installedOnly && !filterText.trim()) {
					const label =
						state.repoOnly.length === 1
							? '1 project-only skill untouched'
							: `${state.repoOnly.length} project-only skills untouched`;
					rows.push({ text: '', itemIndex: null });
					rows.push({
						text: truncateToWidth(`  ${theme.fg('dim', label)}`, width),
						itemIndex: null,
					});
				}
			}

			return rows;
		};

		const buildPreviewRows = (entry: SkillEntry, width: number): string[] => {
			const rows: string[] = [];
			const tracking = working.get(entry.skill.dirName);

			rows.push(truncateToWidth(theme.bold(entry.skill.name), width));

			const metaParts = [entry.skill.dirName];
			if (tracking !== undefined) {
				if (state.project.isGitRepo) {
					metaParts.push(
						tracking === 'tracked'
							? 'selected: tracked (copy, committed in git)'
							: 'selected: local (.git/info/exclude)',
					);
				} else {
					metaParts.push('selected');
				}
			} else {
				metaParts.push('not installed');
			}
			if (entry.installed !== null) {
				metaParts.push(`on disk: ${entry.installed.kind}`);
			}
			rows.push(truncateToWidth(theme.fg('dim', metaParts.join(' · ')), width));
			rows.push(truncateToWidth(theme.fg('dim', entry.skill.sourcePath), width));
			rows.push(theme.fg('dim', '-'.repeat(Math.min(width, 40))));

			if (entry.skill.description) {
				for (const wrapped of wrapTextWithAnsi(entry.skill.description, width)) {
					rows.push(truncateToWidth(theme.fg('dim', wrapped), width));
				}
				rows.push('');
			}

			const bodyText = entry.skill.body || '(empty SKILL.md body)';
			for (const line of bodyText.split(/\r?\n/)) {
				if (line === '') {
					rows.push('');
					continue;
				}
				for (const wrapped of wrapTextWithAnsi(line, width)) {
					rows.push(truncateToWidth(wrapped, width));
				}
			}
			return rows;
		};

		const viewport = (
			lines: string[],
			scroll: number,
			maxView: number,
			focusRow?: number,
		): { out: string[]; scroll: number } => {
			const clipped = lines.length > maxView;
			const view = clipped ? Math.max(1, maxView - 2) : maxView;

			let s = Math.min(Math.max(0, scroll), Math.max(0, lines.length - view));
			if (focusRow !== undefined && focusRow >= 0) {
				if (focusRow < s) s = focusRow;
				else if (focusRow >= s + view) s = focusRow - view + 1;
			}

			const visible = lines.slice(s, s + view);
			if (!clipped) return { out: visible, scroll: s };

			const above = s;
			const below = lines.length - (s + view);
			return {
				out: [
					above > 0 ? theme.fg('dim', `  ↑ ${above} more`) : '',
					...visible,
					below > 0 ? theme.fg('dim', `  ↓ ${below} more`) : '',
				],
				scroll: s,
			};
		};

		return {
			render(width: number): string[] {
				const visible = getVisibleEntries();
				clampCursor(visible.length);
				const previewEntry = mode === 'preview' ? visible[cursor] : undefined;
				if (mode === 'preview' && !previewEntry) {
					mode = 'list';
				}

				const showFilterLine = mode === 'filter' || filterText !== '';
				const chromeLines = showFilterLine ? 8 : 7;
				const maxView = Math.max(5, tui.terminal.rows - chromeLines - 3);

				let title: string;
				let hints: string;
				let content: string[];
				const headerLines: string[] = [];

				if (previewEntry) {
					const rows = buildPreviewRows(previewEntry, width);
					const v = viewport(rows, previewScroll, maxView);
					content = v.out;
					previewScroll = v.scroll;
					title = `Preview: ${previewEntry.skill.name}`;
					hints = '↑↓ scroll • Tab/Esc back';
				} else {
					const rows = buildListRows(visible, width);
					const cursorRow =
						visible.length > 0 ? rows.findIndex((row) => row.itemIndex === cursor) : undefined;
					const v = viewport(
						rows.map((row) => row.text),
						listScroll,
						maxView,
						cursorRow,
					);
					content = v.out;
					listScroll = v.scroll;

					const viewTag = installedOnly ? ` ${theme.fg('accent', '[installed only]')}` : '';
					title = `Project skills (${state.project.targetDir}) · ${working.size}/${state.entries.length} selected`;

					headerLines.push(
						truncateToWidth(` ${theme.fg('accent', theme.bold(title))}${viewTag}`, width),
					);

					if (showFilterLine) {
						const filterCursor = mode === 'filter' ? theme.fg('accent', '_') : '';
						headerLines.push(
							truncateToWidth(` ${theme.fg('dim', 'Filter:')} ${filterText}${filterCursor}`, width),
						);
					}

					if (mode === 'filter') {
						hints = 'Type to filter • ↑↓ navigate • Enter done • Esc clear';
					} else {
						const parts = ['↑↓ navigate', 'Space toggle'];
						if (state.project.isGitRepo) parts.push('t local/tracked');
						parts.push(installedOnly ? 'i all' : 'i installed');
						parts.push('/ filter', 'Tab preview', 'Enter apply', 'Esc cancel');
						hints = parts.join(' • ');
					}
				}

				if (mode === 'preview') {
					headerLines.push(truncateToWidth(` ${theme.fg('accent', theme.bold(title))}`, width));
				}

				return [
					theme.fg('accent', '─'.repeat(width)),
					...headerLines,
					'',
					...content,
					'',
					truncateToWidth(theme.fg('dim', ` ${hints}`), width),
					theme.fg('accent', '─'.repeat(width)),
				];
			},
			invalidate() {},
			handleInput(data: string) {
				if (isKeyRelease(data)) return;

				if (matchesKey(data, Key.ctrl('c'))) {
					done(false);
					return;
				}

				const visible = getVisibleEntries();
				clampCursor(visible.length);

				if (mode === 'preview') {
					if (matchesKey(data, Key.up) || matchesKey(data, 'k')) {
						previewScroll = Math.max(0, previewScroll - 1);
						tui.requestRender();
					} else if (matchesKey(data, Key.down) || matchesKey(data, 'j')) {
						previewScroll++;
						tui.requestRender();
					} else if (matchesKey(data, Key.pageUp)) {
						previewScroll = Math.max(0, previewScroll - 10);
						tui.requestRender();
					} else if (matchesKey(data, Key.pageDown)) {
						previewScroll += 10;
						tui.requestRender();
					} else if (matchesKey(data, Key.tab) || matchesKey(data, Key.escape)) {
						mode = 'list';
						tui.requestRender();
					}
					return;
				}

				if (mode === 'filter') {
					if (matchesKey(data, Key.escape)) {
						filterText = '';
						cursor = 0;
						listScroll = 0;
						mode = 'list';
						tui.requestRender();
					} else if (matchesKey(data, Key.enter)) {
						mode = 'list';
						tui.requestRender();
					} else if (matchesKey(data, Key.up)) {
						if (visible.length > 0) cursor = (cursor - 1 + visible.length) % visible.length;
						tui.requestRender();
					} else if (matchesKey(data, Key.down)) {
						if (visible.length > 0) cursor = (cursor + 1) % visible.length;
						tui.requestRender();
					} else if (matchesKey(data, Key.tab)) {
						if (visible.length > 0) {
							mode = 'preview';
							previewScroll = 0;
							tui.requestRender();
						}
					} else if (matchesKey(data, Key.backspace)) {
						filterText = filterText.slice(0, -1);
						cursor = 0;
						listScroll = 0;
						tui.requestRender();
					} else if (matchesKey(data, Key.ctrl('u'))) {
						filterText = '';
						cursor = 0;
						listScroll = 0;
						tui.requestRender();
					} else {
						const ch = extractPrintable(data);
						if (ch !== null) {
							filterText += ch;
							cursor = 0;
							listScroll = 0;
							tui.requestRender();
						}
					}
					return;
				}

				if (matchesKey(data, Key.up) || matchesKey(data, 'k')) {
					if (visible.length > 0) cursor = (cursor - 1 + visible.length) % visible.length;
					tui.requestRender();
				} else if (matchesKey(data, Key.down) || matchesKey(data, 'j')) {
					if (visible.length > 0) cursor = (cursor + 1) % visible.length;
					tui.requestRender();
				} else if (matchesKey(data, Key.space)) {
					const entry = visible[cursor];
					if (!entry) return;
					if (working.has(entry.skill.dirName)) {
						working.delete(entry.skill.dirName);
					} else {
						working.set(entry.skill.dirName, 'local');
					}
					tui.requestRender();
				} else if (matchesKey(data, 't') && state.project.isGitRepo) {
					const entry = visible[cursor];
					if (!entry) return;
					const current = working.get(entry.skill.dirName);
					working.set(entry.skill.dirName, current === 'tracked' ? 'local' : 'tracked');
					tui.requestRender();
				} else if (matchesKey(data, 'i')) {
					installedOnly = !installedOnly;
					cursor = 0;
					listScroll = 0;
					tui.requestRender();
				} else if (matchesKey(data, Key.slash)) {
					mode = 'filter';
					tui.requestRender();
				} else if (matchesKey(data, Key.tab)) {
					if (visible.length > 0) {
						mode = 'preview';
						previewScroll = 0;
						tui.requestRender();
					}
				} else if (matchesKey(data, Key.enter)) {
					done(true);
				} else if (matchesKey(data, Key.escape)) {
					if (filterText !== '') {
						filterText = '';
						cursor = 0;
						listScroll = 0;
						tui.requestRender();
					} else if (installedOnly) {
						installedOnly = false;
						cursor = 0;
						listScroll = 0;
						tui.requestRender();
					} else {
						done(false);
					}
				}
			},
		};
	});

	return confirmed ? working : null;
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand('skills', {
		description: 'Install or remove project skills from your personal skill library',
		handler: async (args, ctx) => {
			if (!ctx.hasUI || ctx.mode !== 'tui') {
				ctx.ui.notify('Skill installer requires interactive TUI mode', 'warning');
				return;
			}

			const configResult = resolveConfig({
				configPath: join(getAgentDir(), CONFIG_FILENAME),
			});
			if (!configResult.ok) {
				ctx.ui.notify(configResult.error, 'error');
				return;
			}

			const dirCheck = checkSkillsDir(configResult.config);
			if (!dirCheck.ok) {
				ctx.ui.notify(dirCheck.error, 'error');
				return;
			}

			let librarySkills;
			try {
				librarySkills = loadLibrarySkills(dirCheck.dir);
			} catch (error) {
				ctx.ui.notify(
					`Failed to read skills library: ${error instanceof Error ? error.message : String(error)}`,
					'error',
				);
				return;
			}

			if (librarySkills.length === 0) {
				ctx.ui.notify(`No skills with SKILL.md found in ${dirCheck.dir}`, 'warning');
				return;
			}

			const project = await resolveProjectContext(
				(command, cmdArgs, options) => pi.exec(command, cmdArgs, options),
				ctx.cwd,
				configResult.config.targetDir,
			);

			let state: ProjectSkillsState;
			try {
				state = loadProjectSkillsState(project, librarySkills);
			} catch (error) {
				ctx.ui.notify(
					`Failed to inspect project skills: ${error instanceof Error ? error.message : String(error)}`,
					'error',
				);
				return;
			}

			const desired = await openSkillsMenu(ctx, state, args.trim());
			if (!desired) return;

			const changes = planSkillChanges(state, desired, configResult.config);
			if (changes.length === 0) {
				ctx.ui.notify('No skill changes to apply', 'info');
				return;
			}

			const copiedToDelete = getCopiedPathsToDelete(changes);
			if (copiedToDelete.length > 0) {
				const ok = await ctx.ui.confirm(
					'Remove copied skill directories?',
					`This will delete copied files in ${project.targetDir}: ${copiedToDelete.join(', ')}. Continue?`,
				);
				if (!ok) return;
			}

			let summary: ApplySummary;
			try {
				summary = applySkillChanges(project, changes);
			} catch (error) {
				ctx.ui.notify(
					`Failed to apply skill changes: ${error instanceof Error ? error.message : String(error)}`,
					'error',
				);
				return;
			}

			ctx.ui.notify(formatSummary(summary, project.isGitRepo, project.targetDir), 'info');
			await ctx.reload();
			return;
		},
	});
}
