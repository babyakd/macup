# Plugins

Each file in this directory is one package-manager plugin. The plugin
*host* lives in [`src/plugins/`](../src/plugins/). This directory holds
only implementations. Adding a new plugin is typically:

1. Create `plugins/<id>.ts` exporting a `Plugin` as default. It opens with
   a `@module` header, and a method that throws carries `@throws`, as
   `src/` does ([coding standards](../../../docs/CODING_STANDARDS.md)).
2. Import and append it to `BUILTIN_PLUGINS` in
   [`src/plugins/registry.ts`](../src/plugins/registry.ts), real plugins
   only. The composite `all` is a host surface built over that list, not a
   member of it (`src/commands/composite.ts`, ADR 0033, ADR 0053).
3. Write an integration test at `test/integration/plugins/<id>.test.ts` that
   exercises `list` / `install` / `update` against recorded fixtures.

That's it: no edits to dispatch, help, or completion code. The
registry drives everything. A plugin that tracks packages also adds its key
to `ApplistKeySchema` in `src/config/schema.ts`, which builds the applist's
package block from it, and a description in `src/meta.ts`. It becomes a bundle
target with no edit, and the conformance test in
`test/unit/bundles/package-block-conformance.test.ts` names the key when the
applist lacks it (ADR 0041).

## The contract

A plugin is a TypeScript module that exports a `Plugin` conforming to
[`src/plugins/types.ts`](../src/plugins/types.ts):

```ts
import { ErrPluginUnavailable } from '../src/errors';
import type { Plugin } from '../src/plugins/types';

// Each entry declares one partition of this plugin's packages: its id (what
// `--subtype=<id>` names it), the name the Dashboard shows for it, its
// PackageKind, the applist key it tracks under, and its CLI shortcut flag (optional — a subtype with
// none is reached only via `--subtype=<id>`).
const SUBTYPES = [
  { id: 'formulas', displayName: 'Formulas', kind: 'formula', configKey: 'brew.formulas', flag: 'formula' },
  { id: 'casks', displayName: 'Casks', kind: 'cask', configKey: 'brew.casks', flag: 'cask' },
] as const;

const brew: Plugin = {
  manifest: {
    id: 'brew',
    displayName: 'Homebrew',
    subtypes: SUBTYPES,
    supportedOS: ['darwin'],
    requires: ['brew'],
    // Derived from the table above, not hand-duplicated.
    configKeys: SUBTYPES.map((s) => s.configKey),
    capabilities: {
      list: true,
      install: true,
      update: true,
      track: true,
      untrack: true,
      outdated: true,
    },
  },
  /** @throws {@link ErrPluginUnavailable} when `brew` is not on PATH. */
  async check(ctx) {
    if (!ctx.exec.onPath('brew')) {
      throw new ErrPluginUnavailable('brew', '`brew` not found on PATH');
    }
  },
  async list(ctx, opts) {
    /* call brew, parse JSON, return PackageStatus[] */
  },
  async install(ctx, refs, opts) {
    /* brew install ... */
  },
  async update(ctx, refs, opts) {
    /* brew upgrade ... */
  },
};

export default brew;
```

## Manifest fields

| Field | Purpose |
|---|---|
| `id` | Unique, lowercase. Used on CLI (`macup <id> ...`), in config keys, and in error messages. |
| `displayName` | Human-readable. Shown in help and the dashboard. |
| `subtypes` | Optional. A table of `SubtypeEntry` (`{ id, displayName, kind, configKey, flag? }`), one per partition of this plugin's packages (brew's `formulas`/`casks` are the only ones today). `id` is what `--subtype=<id>` names. `displayName` is what the Dashboard's subtype control shows (`Casks`). `kind` is the `PackageKind` those packages carry. `configKey` is the applist key they track under. `flag`, if declared, is the CLI shortcut (`--cask` for brew's `casks`). Read by the host (the command factory, the composite, the dashboard's search, the completions generators, and the docs metadata) via the helpers in `src/plugins/subtype-table.ts`, so a new subtyped plugin needs no edit to any of them. |
| `supportedOS` | Array of `NodeJS.Platform`. Registry filters plugins whose host platform isn't listed. |
| `requires` | PATH binaries that must resolve. Registry filters plugins whose binaries are missing. |
| `configKeys` | Dotted-path YAML keys in `applist.yaml` that this plugin reads/writes (e.g. `['brew.formulas', 'brew.casks']` or `['npm']`). Two-segment keys resolve to a list nested under a plugin block, and one-segment keys to a top-level list. For a subtyped plugin, derive this from `subtypes` (`SUBTYPES.map((s) => s.configKey)`) rather than declaring it separately. A plugin without subtypes declares it directly. The host reads it: a plugin with at least one key gets `pin`/`unpin`/`skip`/`unskip`. `track`/`untrack` are config mutations handled by the store, not the plugin. |
| `capabilities` | Declares which operations the plugin implements. Must match the methods actually defined. |
| `compareVersions` | Optional. Override the default semver comparator for non-semver versioning schemes (brew casks, mas, etc.). |
| `packageIdentity` | Optional. Map a name to the package it denotes, so a tracked spelling matches the name the plugin lists. brew maps `user/tap/foo` to `foo`. Default: the name itself. `init`, `untrack`, tracked scoping in `list` and `update`, pins, skips and the Dashboard compare with it and keep the user's spelling (#170, #429, ADR 0074). |
| `checkTimeoutMs` | Optional. How long the dashboard's check of this plugin may take, in milliseconds, when the default 30 seconds is too short. A positive integer: the conformance suite fails on any other value. brew declares `90_000`, since `brew outdated` asks the network. A check that runs past it shows as timed out. See ADR 0084. |
| `elevates` | Optional. The operations that need root, each named on its own (`['install', 'update']` for `system`). The host asks for the password once before the run and runs every command those operations issue as `sudo -n <command>`, or `sudo -n env KEY=VALUE <command>` when the call passes an `env`, so that env must hold no secret. The plugin never calls `sudo` itself. A refusal reports each ref as failed and the rest of the run carries on, and a dry run asks for nothing. See ADR 0040 and ADR 0075. |

## Cross-platform plugins

`supportedOS: ['darwin']` is the default for all 1.0 built-ins. The
contract supports any `NodeJS.Platform`, so an `apt` or `pacman` plugin
(`supportedOS: ['linux']`) or a `winget` plugin (`supportedOS: ['win32']`)
is a valid shape, those just aren't shipped in core. The registry
silently skips any plugin whose `supportedOS` doesn't include the
running host.

## Error handling

Plugins should throw `ErrPluginUnavailable` (from `src/errors.ts`) from
`check()` when their required state isn't met (binary missing, not
authenticated, etc.). The host's `all` fan-out (`src/commands/composite.ts`)
catches this and continues with the remaining plugins, so one unavailable
plugin doesn't abort a bulk operation.

Any other errors propagate and abort the current command with exit 1.

## Pins and skip

Pin enforcement uses semver by default. For non-semver versioning
schemes (e.g. brew's calendar-style pseudo-versions, or mas's
App-Store-reported versions), the plugin should set `compareVersions`
on its manifest. `src/plugins/selection.ts` routes an incomparable pair to
`pinUnenforceable`: the upgrade proceeds and the host reports the pin
as unenforceable (ADR 0034).

`track` / `untrack` / `pin` / `unpin` / `skip` / `unskip` are
config-file operations. Plugins do not implement them; they are
handled uniformly by `ConfigStore` based on the plugin's
`configKeys`.

## Health check

A plugin that wants a health check run after its own `install` or `update`
implements the optional `healthCheck(ctx, opts)` method. The host calls it
once, after all refs for that command have been applied, whenever the plugin
defines it (presence is the signal, same as `search`, with no separate
capabilities flag). `opts` is the same `MutateOptions` the mutation ran under,
so under `--dry-run` the check prints what it would run and runs nothing,
like every other mutating verb. brew, npm, and pnpm implement it by running
the package manager's own `doctor` command (`brew doctor`, `npm doctor`,
`pnpm doctor`) through the `runUnlessDryRun` helper, which carries that gate.

## Leaves

A plugin with a dependency closure, where listing installs also lists what
was pulled in for them, implements the optional `leaves(ctx, opts?)` method:
the installed packages a person chose, as `PackageRef[]`, scoped by
`opts.subtype` the way `list` is. A subtype with no closure answers with
everything installed under it. Bare `macup init` files leaves rather than the
whole closure when the method exists and otherwise scans `list()`, so a plugin
whose every install is a leaf already (npm, pnpm, pip) declares nothing.
Presence is the signal, as with `search` and `healthCheck` (ADR 0051). brew
implements it with `brew leaves` for formulas and the names-only cask listing
for casks, and turns a non-zero exit into a throw so `init` records a failed
plugin rather than an empty list.

## Info

A plugin with a command that describes one package implements the optional
`infoCommand(ctx, ref)` method and declares `info: true` in its capabilities,
which offers `macup <plugin> info <name>` and lets the Dashboard's Info sidebar
run it (ADR 0094). The method answers the command without running it: its
`cmd`, its `args`, and any `env` the plugin needs. Run any lookup the command
needs inside it, as go lists its install directory, and throw `ErrInfoFailed`
when the package cannot be named. The host runs the command as a query, so
the Dashboard shows it before its output, and throws naming it on a non-zero
exit. A plugin with no such command leaves both out. The conformance suite
holds the flag and the method together.

## Rollback

A plugin that can install a named earlier version implements the optional
`rollback(ctx, ref, version, opts)` method. `macup undo --run` calls it once
per package in the newest run record, with the version the package had before
that update run, and reports a package whose plugin lacks the method as not
reverted (ADR 0078). Build it on `mutateRefs`, so `--dry-run` prints the
command and a non-zero exit throws `ErrMutateFailed`. npm, pnpm and pip
implement it. Declare it only when the plugin installs the named version
reliably. Presence is the signal, as with `search`.

## Uninstall

A plugin the bundle back-out can remove from implements the optional
`uninstall(ctx, refs, opts)` method. Only the back-out calls it: there is no
`macup <plugin> uninstall` (ADR 0039). Build it on `mutateRefs`, so
`--dry-run` prints the command and every ref is attempted. Pass no flag that
widens what the plugin removes, such as `--force`. When the plugin refuses a
removal by its own rule, pass `mutateRefs` a `refused` predicate that
recognises the refusal, and the failure carries `refused: true` (ADR 0082). An
environment the removal needs goes in the same options as `env`, as brew's
`HOMEBREW_NO_AUTOREMOVE=1` does. `opts.zap` is the
opt-in for brew's `--zap` on a cask, and every other plugin ignores it. A
plugin whose removal needs root names `uninstall` in `elevates`, as appstore
does. Presence is the signal, as with `search`.

## Kinds for explicit names

A ref taken from `list()` keeps the kind the listing reported. An explicit
`install <name>` has no listing, so the host takes the subtype table's kind,
or the plugin id for a plugin with no subtypes. A plugin that lists kinds the
table cannot name implements the optional `kindForName(name)` method, and the
host asks it first, falling back to the table on `undefined` (ADR 0072).
xcode answers `xcode-app` for `Xcode` and `xcode-clt` for
`Command Line Tools`. Presence is the signal, as with `search`.

## Changes links

A plugin that can say where to read what changed in a package implements the
optional `changes(ctx, refs)` method. `macup outdated --changes` calls it with
the plugin's outdated refs and expects one `PackageChanges | undefined` per
ref, in the same order. The host calls it only under that flag, so `outdated`
without it runs no extra subprocess. A throw costs this plugin's rows their
links and never fails the command. Presence is the signal, as with `search`.
The shared rules live in `src/plugins/changes.ts`: `changesFrom` turns the
homepage, repository and download URLs a plugin reports into the page to
read, with a GitHub source giving its releases page, and `npmViewChanges` is
the `npm view` lookup npm and pnpm share (ADR 0076). brew reads `brew info --json=v2` and pip reads `pip3 show --verbose`.
A plugin with no page to link but its own description of the update answers
a `title` instead of a `url`: system answers the `softwareupdate` title, and
the host shows it where a link would go (ADR 0083).
A plugin with nothing to link (appstore, xcode) declares nothing.
