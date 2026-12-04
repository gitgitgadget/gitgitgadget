# Working in GitGitGadget

This file is the starting point for coding agents. Follow it before changing
the repository; use the linked skills for the matching task.

## Purpose

GitGitGadget lowers the barrier to contributing to Git by turning GitHub pull
requests into correctly formatted patch series sent to the Git mailing list.
Changes should preserve that workflow, make it easier to contribute and review,
and keep project behavior understandable to maintainers. See [DESIGN.md](DESIGN.md)
for the rationale and data flow, [README.md](README.md) for user-facing behavior,
and [CONTRIBUTING.md](CONTRIBUTING.md) for contributor setup.

## Before changing anything

1. Read the user request and identify the user-visible behavior or maintenance
   problem it addresses.
2. Read the relevant part of [DESIGN.md](DESIGN.md), then trace the behavior
   from its entry point through the implementation and tests. Do not infer the
   architecture from directory names alone.
3. Check for a more specific `AGENTS.md` in the target directory and follow it
   alongside this guide. Check `git status` and preserve existing user changes.
4. Keep context focused: search for relevant symbols and inspect the call path,
   tests, and config you need. Avoid dumping unrelated files or carrying
   unrelated findings into the change.
5. If the expected behavior or an important product decision is unclear, ask
   before encoding an assumption. Otherwise state a narrow assumption and
   proceed.

## Repository map

- `lib/`: shared TypeScript behavior. Start at the closest domain module; trace
  callers and consumers before changing a shared interface.
- `handle-*/`, `update-*/`: GitHub Action entry points and metadata. Follow the
  action into `lib/` and its tests; these directories are not separate npm
  projects.
- `script/`: maintenance and project scripts.
- `tests/`: Vitest tests. Keep tests near the behavior they protect, using
  existing fixtures and helpers where appropriate; group them by module or
  behavior rather than placing them beside source files.
- `azure-pipelines.yml`: CI pipeline. `package.json` is the source of truth for
  Node requirements and build, lint, and test commands.
- GitHub App webhook handling is in the separate
  [`gitgitgadget-github-app`](https://github.com/gitgitgadget/gitgitgadget-github-app)
  repository. This repository triggers that integration; do not assume its
  code or release process is part of this checkout.

For a guided trace across components, use
[trace-project-change](.agents/skills/trace-project-change/SKILL.md).

## Make and verify a change

Trace the current behavior before editing, keep the change focused, and update
tests or documentation when behavior or maintained claims change. Choose
checks by scope: `npm test` runs Vitest; `npm run lint` runs ESLint;
`npm run build` builds development and test outputs; `npm run ci` runs lint and
tests. For a full CI-equivalent check, run `npm run build` and `npm run ci`, as
the pipeline does. For documentation-only changes, check links, paths,
commands, and claims against the repository. Report actual results and review
the complete diff before handing it back. The
[project-change](.agents/skills/project-change/SKILL.md) skill gives the
step-by-step workflow.

Do not open a pull request or run commands that send mail, publish tags/notes,
modify a remote, or deploy unless the user specifically requested that action.

## Commits

Use a short imperative subject, normally `type: description`, matching the
repository history (for example, `fix: handle empty cover letter` or
`test: cover case-insensitive cc detection`). Common types include `feat`,
`fix`, `test`, `docs`, and `build(deps)` / `build(deps-dev)` for dependency
updates. Keep the subject focused; add a body when the reason or consequences
are not clear from the subject. Do not add a commit unless asked. See
[commit-message](.agents/skills/commit-message/SKILL.md) when preparing one.

## Review standard

A reviewer should be able to follow the request to the implementation, tests,
and verification without reconstructing unstated assumptions. Prefer explicit
behavior and evidence over broad cleanup or speculative abstractions.
