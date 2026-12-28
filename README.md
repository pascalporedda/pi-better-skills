# pi-better-skills

A [Pi](https://pi.dev) extension that installs skills per repository from a personal skill library, instead of loading every skill globally.

## Why this exists

Global skill directories like `~/.agents/skills` and `~/.pi/agent/skills` load every skill into every agent session. Once you collect dozens of skills (TypeScript, Next.js, Vue, Swift, Docker, review workflows), every project pays the prompt bloat and risks irrelevant skills triggering.

`pi-better-skills` splits your skills into two layers:

1. **A personal skill library** that no coding agent auto-discovers (`~/.config/agent-skills` by default).
2. **Per-repository installs** (`.agents/skills` by default) that you toggle on or off with `/skills`.

### Built for dotfiles repositories

Because the library lives in `~/.config/agent-skills` (or `$XDG_CONFIG_HOME/agent-skills`, or any custom path), it drops cleanly into a dotfiles repository (bare git repo, GNU Stow, chezmoi, Nix, etc.):

- Keep all your skills versioned in one place in your dotfiles.
- Delete or empty `~/.agents/skills` and `~/.pi/agent/skills` so agents never load global skills automatically.
- Local project installs default to symlinks, so editing a skill in your dotfiles updates every repo using it immediately without duplicating files.
- Tracked project installs automatically copy files into the repo, so commits stay self-contained and portable for teammates and CI.

## Install

```bash
pi install git:github.com/pascalporedda/pi-better-skills
```

Pin a tag or commit with `@<ref>`, for example `pi install git:github.com/pascalporedda/pi-better-skills@v0.1.0`. To try it for one run without installing:

```bash
pi -e git:github.com/pascalporedda/pi-better-skills
```

Remove it with `pi remove git:github.com/pascalporedda/pi-better-skills`.

## Quick start

1. Put your skill directories (each containing a `SKILL.md`) in `~/.config/agent-skills/`:

```text
~/.config/agent-skills/
├── docker-build-speedup/
│   └── SKILL.md
├── ts-best-practices/
│   └── SKILL.md
└── wrt-worktrees/
    └── SKILL.md
```

2. Open Pi in any repository and run:

```text
/skills
```

You can also pass an initial search query, for example `/skills ts`.

3. Select the skills you want for this repository and press `Enter`. Pi installs them into `.agents/skills` at the repository root (or the current directory outside git) and reloads automatically so the skills are available immediately.

## Controls

| Key                    | Action                                                                 |
| ---------------------- | ---------------------------------------------------------------------- |
| `↑` / `↓` or `j` / `k` | Move selection                                                         |
| `Space`                | Toggle install on/off (defaults to `local` in git repos)               |
| `t`                    | Toggle `local` vs `tracked` on a skill in git repos                    |
| `i`                    | Filter to already-installed skills only (press again for all)          |
| `/`                    | Fuzzy-filter skills by name or description (`Enter` done, `Esc` clear) |
| `Tab`                  | Preview the highlighted `SKILL.md` (`Tab` or `Esc` to go back)         |
| `Enter`                | Apply changes and reload Pi                                            |
| `Esc`                  | Clear active filter, or cancel                                         |

### Re-invoking `/skills`

Running `/skills` again in a repository detects skills already present in `.agents/skills` (matched by folder name or `SKILL.md` name) and lists them first as checked `[x]`. Press `i` to view only installed skills, toggle `local` vs `tracked`, or uncheck skills to remove them.

Project-only skills that exist in `.agents/skills` but not in your personal library are left untouched.

## Local vs tracked skills in git repositories

Inside a git repository (including linked worktrees), each selected skill has an explicit git tracking mode:

- **`[local]` (default):** Installed using your configured `mode` (`symlink` by default) and added to `.git/info/exclude`. It stays invisible in `git status` without touching the repository's `.gitignore`.
- **`[tracked]`:** Copied into `.agents/skills/<skill>` (skipping `.venv`, `__pycache__`, `.DS_Store`, and `.git`) and kept out of `.git/info/exclude`, ready to commit and share with teammates.

Switching a skill between `local` and `tracked` updates `.git/info/exclude` and converts between symlink and copy automatically. Removing or replacing a copied directory always asks for confirmation first so local edits are never lost accidentally. Removing the last skill cleans up empty target directories.

Outside git repositories, tracking tags are hidden and skills install using your configured `mode`.

## Configuration

All defaults work with no config file. To customize, create `pi-better-skills.json` in Pi's agent directory (`~/.pi/agent/pi-better-skills.json`, or `$PI_CODING_AGENT_DIR/pi-better-skills.json`):

```json
{
	"skillsDir": "~/.config/agent-skills",
	"targetDir": ".agents/skills",
	"mode": "symlink"
}
```

| Field       | Default                                                     | Notes                                                                                                          |
| ----------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `skillsDir` | `$XDG_CONFIG_HOME/agent-skills` or `~/.config/agent-skills` | Personal skill library directory. Supports absolute paths, `~/`, or paths relative to `pi-better-skills.json`. |
| `targetDir` | `.agents/skills`                                            | Relative path inside the project root (for example `.pi/skills` for Pi-only installs).                         |
| `mode`      | `"symlink"`                                                 | `"symlink"` or `"copy"` for local/non-git installs. Tracked git skills are always copied.                      |

Configuration errors (invalid JSON, unknown keys, missing `skillsDir`, or a `targetDir` outside the project root) are reported explicitly and never silently fall back to defaults. The extension never creates `skillsDir` for you.

## Development

The repo uses [Vite+](https://viteplus.dev) (`vp`) with pnpm. Node 26 is pinned in `.node-version`.

```bash
vp install
vp check
vp test run
pi -e .
```

`@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` are provided by Pi at runtime (`peerDependencies`) and pinned in `devDependencies` only for type checking.

## License

[MIT](LICENSE) © Pascal Poredda
