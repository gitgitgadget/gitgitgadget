---
name: commit-message
description: Choose and format a GitGitGadget commit subject and body using this repository's history.
---

# Format a commit message

Use when asked to prepare or create a commit. Match the repository's recent
history and the commit guidance in [AGENTS.md](../../../AGENTS.md).

1. Describe the change in a short imperative subject: usually
   `<type>: <what changed>`. Use a scope only when it makes the subject clearer.
2. Choose a type that reflects the change (`feat`, `fix`, `test`, `docs`, or
   the established `build(deps)` / `build(deps-dev)` dependency convention).
3. Keep the subject specific and concise. Avoid ending punctuation and vague
   subjects such as “updates” or “changes”.
4. Add a body only when it explains motivation, constraints, or consequences
   that the subject cannot convey. Separate it from the subject with a blank
   line and wrap it for readability.
5. Do not create the commit unless the user asked to commit; report the proposed
   subject for review otherwise.
