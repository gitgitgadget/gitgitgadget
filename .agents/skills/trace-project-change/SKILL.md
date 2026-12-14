---
name: trace-project-change
description: Trace a GitGitGadget behavior across entry points, shared modules, tests, and external boundaries before changing it.
---

# Trace a project change

Use this when a task crosses directories, touches a shared module, or the right
implementation point is not obvious. Start with the repository map in
[AGENTS.md](../../../AGENTS.md) and the relevant section of
[DESIGN.md](../../../DESIGN.md).

1. Restate the requested behavior in one sentence and identify who or what
   triggers it.
2. Locate the entry point, follow its calls into `lib/`, and find tests that
   demonstrate current behavior. Search for symbols and inspect the relevant
   call path; avoid loading unrelated files into context.
3. Write down the relevant input, output, side effect, and boundary (GitHub,
   Git, mail, Git notes, or filesystem). Check whether another component
   consumes the same interface.
4. Determine whether the change belongs in this repository. GitHub App webhook
   handling is maintained in the separate repository linked by `AGENTS.md`.
5. Make the smallest change at the correct boundary, then revisit the callers
   and tests you traced to confirm the behavior remains consistent.

If the evidence points to more than one plausible owner, explain the options
and ask a focused question before making a cross-boundary assumption.
