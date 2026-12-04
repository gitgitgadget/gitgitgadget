---
name: project-change
description: Guide a focused GitGitGadget implementation from request through tests, checks, and review summary.
---

# Implement a project change

Use for feature, bug-fix, and maintenance work in this repository. Follow
[AGENTS.md](../../../AGENTS.md); use
[trace-project-change](../trace-project-change/SKILL.md) first when ownership
or data flow spans multiple components.

1. Translate the request into observable behavior and identify affected users
   and interfaces. Check the current worktree before editing.
2. Find the implementation and existing tests. Record relevant assumptions and
   side effects; ask only when a missing decision changes the solution.
3. Make a narrow, complete change that follows local patterns. Add or adjust
   tests for changed behavior and update docs when their claims become stale.
4. Run the checks appropriate to the scope using commands in `AGENTS.md`.
   Distinguish passed, failed, and not-run checks in your report.
5. Inspect the final diff and report the behavior changed, key files, and
   verification so a reviewer can check the result quickly.

Do not send mail, publish Git data, deploy, or open a pull request unless the
user explicitly asks for that external action.
