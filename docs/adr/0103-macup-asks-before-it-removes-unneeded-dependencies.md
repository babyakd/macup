# ADR 0103: macup asks before it removes unneeded dependencies

> Status: accepted · Date: 2026-12-11 · Deciders: John Valai

## Context

A removal can free dependencies that nothing needs now. Homebrew calls them formulae that "are now
no longer needed", and `brew autoremove` removes them. pip has no such command, and `pip uninstall`
leaves every dependency in place. npm, pnpm, cargo and go install no shared global dependencies.

Homebrew 7 runs autoremove by itself after every `brew uninstall`, unless `HOMEBREW_NO_AUTOREMOVE`
is set. macup does not set it. So a bundle back-out and the Dashboard's Uninstall already remove
unneeded formulae today, and the confirmation does not list them. That breaks the rule in ADR 0039
that the confirmation lists every package it removes, because a bare Enter must not delete
software.

The set is known only after the removal. `brew autoremove --dry-run` run before the removal cannot
see the dependencies that the removal will free.

## Decision

**`Plugin.autoremove?()` is an optional operation, signalled by presence**, as `leaves` is
(ADR 0051). It finds the Unneeded dependencies and, unless the run is a dry run, removes the refs
it is given. In the first version only brew implements it, with `brew autoremove --dry-run` to find
the set and `brew uninstall --formula` to remove the refs the person confirmed.

**macup sets `HOMEBREW_NO_AUTOREMOVE=1` on every brew uninstall it runs.** Unneeded formulae then
leave the machine only through macup's own step, which lists them. The variable ships in the same
change as the step, so no release removes them without a list and no release leaves them behind.

**The step runs after every removal macup makes:** a prune, a bundle back-out, `bundle update
--prune`, and the Dashboard's Uninstall and Uninstall and untrack. It runs once per plugin that has
the operation and removed something.

**It asks a second time.** After the removal, macup lists the Unneeded dependencies and asks, with
no as the default. On the Dashboard a second dialog opens with Cancel in focus. `--yes` answers
both confirmations. A `--dry-run` report says that macup asks about Unneeded dependencies after the
removal, since it cannot list them in advance.

**The step never touches a tracked package.** A name the applist or an adopted bundle claims is
kept, even when the backend reports it as unneeded.

## Alternatives

- **Leave it to Homebrew.** No new operation, but brew keeps removing packages that no
  confirmation lists, and pip never gets the step.
- **One confirmation with a computed guess.** macup would model each backend's dependency graph to
  list the freed dependencies before the removal. That is per-backend knowledge the plugin contract
  keeps out of the host, and the guess can be wrong.
- **A separate verb only.** The person would run autoremove when they remember to. The step fits
  the moment of removal, when the freed set is small and easy to judge.
- **pip in the first version.** macup would compare `pip list --not-required` before and after each
  uninstall. That puts pip's dependency logic in macup. pip can opt in later with one method and no
  host change.

## Consequences

- Fixes the silent brew removal in the back-out and the Dashboard's Uninstall.
- The presence-signalled set grows by one: `autoremove`. CONTEXT.md's Capability entry lists it.
- A removal can now ask twice. Scripts that pass `--yes` see no change in behaviour.
- Until pip implements the operation, a pip uninstall still leaves its dependencies in place.

## Amendment: the variable ships first (2026-12-13, #729)

The owner split the variable from the step, so `HOMEBREW_NO_AUTOREMOVE=1` ships before the first
release (#319) and the step follows in #726. Until the step ships, a brew uninstall leaves its
unneeded formulae in place. That breaks no rule: ADR 0039 needs the confirmation to list every
package macup removes, and macup removes nothing it did not list. The `--debug` trace prints the
variables macup sets for a command, so the variable shows on each uninstall line.
