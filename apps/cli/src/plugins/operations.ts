/**
 * The operations behind macup's verbs, as functions that return data: "what
 * does this plugin track for this scope", "list this plugin for this scope"
 * (issue #141, the first slice of #134's operations module), the plan and
 * apply behind `install` and `update` (#142): which refs will act, which were
 * withheld and why, and what happened to each, and the applist verbs, track,
 * untrack, pin, unpin, skip and unskip, each a mutation staged on the store
 * and saved, returning what changed and where the backup went (#143). An
 * operation never prints, never reads the TTY, and never sets the process
 * exit code; the generated CLI tree, the composite fan-out, and the dashboard
 * consume it and render what comes back, and the bundle work (ADR 0038) is
 * the expected next consumer.
 *
 * Before this module, `macup <plugin> list` held its tracked scoping inline
 * and wrapped the logger to fish warnings back out of the prose it had just
 * emitted, the wizard kept its own copies of the tracked read, and the
 * pin/skip selection, the tracked filter, and the per-ref mutate loop lived
 * twice, once in the command factory and once in the composite. One function
 * each now, tested through the data they return.
 *
 * @module
 */

import type { ApplistKey } from '../config/schema';
import type { ConfigStore, SaveResult } from '../config/store';
import { ErrAmbiguousPackage, ErrInfoFailed, ErrMutateFailed, type MutateFailure } from '../errors';
import { DEFAULT_PILLS, DEFAULT_THEME, type PillStyle, type ThemeName } from '../ui/theme';
import { ElevatedExecRunner, type Elevation, declinedMessage, elevates } from './elevation';
import { boundFailureText, boundedFailureMessage } from './helpers';
import { type DryRanPlugin, type FailedPlugin, type RanPlugin, dryRan } from './plugin-run';
import { type ProbeOptions, errorMessage, probe, probeOrThrow, probeOutcomeReason } from './probe';
import {
  type NameIdentity,
  type SelectionPolicy,
  type SelectionResult,
  ownName,
  resolveSelection,
} from './selection';
import { configKeyForSubtype, kindForConfigKey, packageRefForSubtype } from './subtype-table';
import type {
  InfoCommand,
  ListOptions,
  MutateOptions,
  PackageInfo,
  PackageRef,
  PackageStatus,
  Plugin,
  PluginContext,
  PluginManifest,
  UninstallOptions,
} from './types';

/**
 * The applist reads an operation makes: the `list(key)` slice of
 * `ConfigStore`, which the init scaffold's `ScaffoldStore` and the list
 * regression test's `{ list }` double also satisfy. Nothing here writes.
 */
export interface TrackedStore {
  /** The names tracked under one key, in file order. */
  list(key: ApplistKey): readonly string[];
  /**
   * The marker on a listed package, when a moved bundle added or removed it
   * (ADR 0063). Absent on a store with no adopted bundles.
   */
  marker?(pluginId: string, ref: PackageRef): RowMarker | undefined;
  /**
   * Who holds a name in the tracked set: `applist` for a literal entry, then
   * each adopted bundle that lists the package, by reference and in
   * `bundles:` order (#433). Empty when nothing does. Absent on a store with
   * no adopted bundles, where every listed name is the applist's.
   */
  claims?(key: ApplistKey, name: string): readonly string[];
  /**
   * The adopted bundles that contribute nothing: dangling, with no last-known
   * set to stand in (#433). Absent means none.
   */
  unresolved?(): readonly UnresolvedBundle[];
  /**
   * The backend id a tracked name carries: an App Store app's id, from an
   * adopted bundle that lists the app by a label (ADR 0090). Undefined for a
   * name with none, and absent on a store with no adopted bundles, so the
   * name is matched by Package identity alone.
   */
  id?(key: ApplistKey, name: string): string | undefined;
}

/** The claim a literal applist entry makes, named before any bundle's (#433). */
export const APPLIST_CLAIM = 'applist';

/** An adopted bundle that does not resolve and has no last-known set, with why. */
export interface UnresolvedBundle {
  /** The reference as `bundles:` holds it. */
  readonly ref: string;
  /** Why it did not resolve, naming the fix where there is one. */
  readonly reason: string;
}

/**
 * A note on a listed row from a moved bundle: `added` since its last-known
 * set, or `removed` from it and left on the machine (ADR 0063).
 */
export type RowMarker = 'added' | 'removed';

/**
 * The applist keys one scope reads: the subtype's own key when a subtype is
 * named, every declared key when none is. Resolved through the manifest's
 * subtype table (ADR 0049) so brew's `casks` reaches `brew.casks` without
 * this module knowing brew exists.
 */
export function trackedKeys(manifest: PluginManifest, subtype?: string): ApplistKey[] {
  if (subtype === undefined) return [...manifest.configKeys];
  const key = configKeyForSubtype(manifest, subtype);
  return key === undefined ? [] : [key];
}

/**
 * The package a name denotes under this plugin, for comparing a tracked
 * spelling with another: the manifest's `packageIdentity` rule, or
 * {@link ownName} (ADR 0074).
 */
export function identityRule(manifest: PluginManifest): NameIdentity {
  return manifest.packageIdentity ?? ownName;
}

/**
 * The tracked spellings a name stands for (ADR 0074): the same spelling when
 * it is tracked, else every entry with the same identity, in file order. Two
 * or more is an ambiguous name, none a name that is not tracked.
 */
export function trackedMatches(
  tracked: readonly string[],
  name: string,
  identity: (name: string) => string,
): string[] {
  if (tracked.includes(name)) return [name];
  return tracked.filter((t) => identity(t) === identity(name));
}

/** One tracked package as the host matches it against a listing: its spelling, and its id where it carries one. */
export interface TrackedEntry {
  readonly name: string;
  /** An App Store app's id (ADR 0090). */
  readonly id?: string;
}

/**
 * Whether a listed ref is this tracked package (ADR 0074, amended for #429):
 * by id where both carry one, so a bundle's relabelled App Store app is the
 * app `mas list` names otherwise, as `samePackage` compares state records
 * (ADR 0090). Otherwise by Package identity, so a tracked `user/tap/foo` is
 * the `foo` brew lists. Tracked scoping in `list` and `update` and the
 * dashboard's tracked rows all match through it.
 */
export function sameTracked(entry: TrackedEntry, ref: PackageRef, identity: NameIdentity): boolean {
  if (entry.id !== undefined && ref.id !== undefined) return entry.id === ref.id;
  return identity(entry.name) === identity(ref.name);
}

/**
 * What this plugin tracks for this scope, as {@link trackedNames} names it,
 * each with the id the store gives it, for matching against a listing through
 * {@link sameTracked}.
 */
export function trackedEntries(
  plugin: Plugin,
  store: TrackedStore,
  subtype?: string,
): TrackedEntry[] {
  const entries = new Map<string, TrackedEntry>();
  for (const key of trackedKeys(plugin.manifest, subtype)) {
    for (const name of store.list(key)) {
      if (entries.has(name)) continue;
      const id = store.id?.(key, name);
      entries.set(name, id === undefined ? { name } : { name, id });
    }
  }
  return [...entries.values()];
}

// Whether any of `entries` is the listed ref, under this plugin's identity rule.
function tracksRef(plugin: Plugin, entries: readonly TrackedEntry[]): (ref: PackageRef) => boolean {
  const identity = identityRule(plugin.manifest);
  return (ref) => entries.some((e) => sameTracked(e, ref, identity));
}

/**
 * What this plugin tracks for this scope: the names under one subtype's key,
 * or under every declared key when no subtype is given, so a plugin with
 * several subtypes (brew) reports its whole tracked set rather than half of
 * it. De-duplicated, in key order then file order.
 */
export function trackedNames(plugin: Plugin, store: TrackedStore, subtype?: string): string[] {
  return trackedEntries(plugin, store, subtype).map((e) => e.name);
}

/** How one {@link listPackages} call is scoped: the plugin's own `ListOptions`, plus the host-side switch. */
export interface ListScope extends ListOptions {
  /** Everything installed, with no tracked scoping; the tracked names come back as {@link ListResult.tracked}. */
  readonly showAll?: boolean;
}

/** What {@link listPackages} returns, all of it data. */
export interface ListResult {
  /** The plugin's statuses after tracked scoping. */
  readonly statuses: PackageStatus[];
  /**
   * Nothing was tracked under the scope, so `statuses` is everything
   * installed instead. A consumer renders the "showing all installed" notice
   * from this rather than from a side channel.
   */
  readonly fellBackToAll: boolean;
  /**
   * Every warning the plugin logged during the query, in order. A backend
   * that warns and returns `[]` (pnpm's global bin dir not on PATH) is
   * otherwise indistinguishable from one with nothing installed (#51).
   */
  readonly warnings: string[];
  /**
   * Under `showAll` only, the listed names the tracked set covers, matched as
   * {@link sameTracked} matches them, so a consumer marks a row by its own
   * name among everything installed (#5, #429). Empty for a plugin with no
   * applist keys, which tracks nothing.
   */
  readonly tracked?: ReadonlySet<string>;
  /**
   * The rows a moved bundle marks, by {@link refKey}. Absent when the store
   * marks none (ADR 0063).
   */
  readonly markers?: ReadonlyMap<string, RowMarker>;
}

/**
 * List this plugin for this scope: one availability probe (ADR 0050), then
 * tracked scoping unless `showAll`, with every warning the plugin logs on the
 * way recorded as data. Each warning still reaches `ctx.log.warn`, so where
 * and whether it shows stays the host logger's decision. `openStore` runs
 * after the probe, and never for a plugin with no applist keys, because
 * opening it is not a read (ADR 0054). Under `showAll` it runs to name the
 * tracked rows rather than to scope them (ADR 0073).
 * `probeOpts.timeoutMs` bounds the probe, as the dashboard's checks do (#303).
 * @throws whatever `check()` or `list()` threw: `ErrPluginUnavailable` for a
 * missing backend, or the plugin's own error. Unchanged from the direct calls
 * this replaces, so a consumer's error boundary sees the same thing. A probe
 * that ran out of time throws `ProbeTimeoutError`.
 */
export async function listPackages(
  plugin: Plugin,
  ctx: PluginContext,
  openStore: () => Promise<TrackedStore>,
  scope: ListScope,
  probeOpts: Pick<ProbeOptions, 'timeoutMs'> = {},
): Promise<ListResult> {
  const warnings: string[] = [];
  const observed: PluginContext = {
    ...ctx,
    log: {
      ...ctx.log,
      warn: (msg: string) => {
        warnings.push(msg);
        ctx.log.warn(msg);
      },
    },
  };

  const { showAll, ...listOpts } = scope;
  const statuses = await probeOrThrow(plugin, observed, listOpts, probeOpts);

  if (plugin.manifest.configKeys.length === 0) {
    return showAll
      ? { statuses, fellBackToAll: false, warnings, tracked: new Set<string>() }
      : { statuses, fellBackToAll: false, warnings };
  }
  const store = await openStore();
  const entries = trackedEntries(plugin, store, scope.subtype);
  const isTracked = tracksRef(plugin, entries);
  const markers = markersOf(plugin, store, statuses);
  const marked = markers.size > 0 ? { markers } : {};
  if (showAll) {
    const tracked = new Set(statuses.filter((s) => isTracked(s.ref)).map((s) => s.ref.name));
    return { statuses, fellBackToAll: false, warnings, tracked, ...marked };
  }
  if (entries.length === 0) {
    return { statuses, fellBackToAll: true, warnings, ...marked };
  }
  // A removed row stays in the listing although nothing tracks it now: the
  // marker is where a read verb says a moved bundle left it (ADR 0063).
  return {
    statuses: statuses.filter((s) => isTracked(s.ref) || markers.get(refKey(s.ref)) === 'removed'),
    fellBackToAll: false,
    warnings,
    ...marked,
  };
}

/** `status` with the `marker` a moved bundle gives its row, for a JSON listing (ADR 0063). */
export function withMarker(
  status: PackageStatus,
  markers: ReadonlyMap<string, RowMarker> | undefined,
): PackageStatus & { marker?: RowMarker } {
  const marker = markers?.get(refKey(status.ref));
  return marker === undefined ? status : { ...status, marker };
}

/**
 * The rows of `plugin`'s `statuses` a moved bundle marks, by {@link refKey}:
 * empty when the store marks none (ADR 0063). `list` and `all list` share it.
 */
export function markersOf(
  plugin: Plugin,
  store: TrackedStore,
  statuses: readonly PackageStatus[],
): Map<string, RowMarker> {
  const markers = new Map<string, RowMarker>();
  if (store.marker === undefined) return markers;
  for (const s of statuses) {
    const marker = store.marker(plugin.manifest.id, s.ref);
    if (marker !== undefined) markers.set(refKey(s.ref), marker);
  }
  return markers;
}

/**
 * The applist reads an update plan makes: the tracked names, plus the pin and
 * skip policy for one plugin. The `list(key)` and `selectionFor(pluginId)`
 * slice of `ConfigStore`.
 */
export interface PolicyStore extends TrackedStore {
  /** The pin/skip policy for one plugin, flat scope and subtype layers (ADR 0035). */
  selectionFor(pluginId: string): SelectionPolicy;
}

/** How one {@link planUpdate} call is scoped. */
export interface UpdateScope {
  /** Restrict the listing, and the tracked read, to one subtype. */
  readonly subtype?: string;
  /**
   * Explicit names: only these are upgraded, and tracked scoping does not
   * apply, so an untracked package can be named outright.
   */
  readonly names?: readonly string[];
  /** Everything outdated, with no tracked scoping (`--all`). */
  readonly showAll?: boolean;
}

/**
 * What {@link planUpdate} returns. The withheld buckets are reported over the
 * whole outdated listing rather than the scoped set, as the verb always
 * printed them, so a pin on an untracked package still says so; only `refs`
 * is scoped.
 */
export interface UpdatePlan {
  /**
   * The refs to upgrade: the upgradable set, then the pin-unenforceable
   * set, each in listing order, scoped to the explicit names, or to the
   * tracked set unless `showAll`. Each is the plugin's own ref, id included
   * (#73).
   */
  readonly refs: PackageRef[];
  /** The outdated listing the plan was selected from, which is also the run's before snapshot. */
  readonly statuses: PackageStatus[];
  /** Outdated, but a pin holds them at or below the current version. */
  readonly pinnedBlocked: PackageStatus[];
  /** Outdated and pinned, but latest-vs-pin could not be ordered, so they upgrade anyway and are reported (ADR 0034). */
  readonly pinUnenforceable: PackageStatus[];
  /** Taken out of consideration by the user; skip wins over pin and over outdated. */
  readonly skipped: PackageStatus[];
  /** Currency could not be determined; never upgraded (ADR 0036). */
  readonly uncheckable: PackageStatus[];
  /** The explicit names with no ref to upgrade, in the order given. */
  readonly unmatched: string[];
}

/** The applist read that decides which packages are held back: the pin and skip policy alone. */
export type PolicyLookup = Pick<PolicyStore, 'selectionFor'>;

/**
 * The pin and skip rule over one plugin's listing: {@link resolveSelection}
 * with the plugin's policy, Package identity rule and version comparator. The
 * one rule `update`, `outdated` and `check` hold a package back by, so a
 * skipped or pinned package is never nagged about where it is never upgraded
 * (#731).
 */
export function selectionOf(
  plugin: Plugin,
  statuses: readonly PackageStatus[],
  store: PolicyLookup,
): SelectionResult {
  const { manifest } = plugin;
  return resolveSelection(
    statuses,
    store.selectionFor(manifest.id),
    identityRule(manifest),
    manifest.compareVersions,
  );
}

/** The backend ids `skip.all` leaves out of the Composite: its runs, `outdated` and `check` (ADR 0037). */
export function skippedFromAll(store: PolicyLookup): ReadonlySet<string> {
  return store.selectionFor('all').skipped;
}

/**
 * Select the update from a listing already taken: pin/skip precedence over
 * the whole listing, then scoping of the refs. The pure half of
 * {@link planUpdate}, for the consumer that probes for itself because it
 * classifies the probe's failure rather than letting it throw (the composite
 * fan-out, ADR 0033).
 */
export function selectUpdate(
  plugin: Plugin,
  statuses: readonly PackageStatus[],
  store: PolicyStore,
  scope: UpdateScope,
): UpdatePlan {
  const { manifest } = plugin;
  const { upgradable, pinnedBlocked, skipped, pinUnenforceable, uncheckable } = selectionOf(
    plugin,
    statuses,
    store,
  );
  // Unenforceable pins still upgrade (ADR 0023 stays permissive), after the
  // upgradable set, as the verb always ordered them.
  let selected = [...upgradable, ...pinUnenforceable];
  const names = scope.names ?? [];
  if (names.length > 0) {
    const wanted = new Set(names);
    selected = selected.filter((s) => wanted.has(s.ref.name));
  } else if (!scope.showAll && manifest.configKeys.length > 0) {
    // Tracked scoping by default, consistent with `install` and `list`. A
    // plugin with no applist keys (system, xcode) stays system-wide.
    const isTracked = tracksRef(plugin, trackedEntries(plugin, store, scope.subtype));
    selected = selected.filter((s) => isTracked(s.ref));
  }
  const refs = selected.map((s) => s.ref);
  const matched = new Set(refs.map((r) => r.name));
  return {
    refs,
    statuses: [...statuses],
    pinnedBlocked,
    pinUnenforceable,
    skipped,
    uncheckable,
    unmatched: names.filter((n) => !matched.has(n)),
  };
}

/**
 * Plan an update for this plugin and scope: one outdated listing through the
 * probe (ADR 0050), then {@link selectUpdate} over it. `openStore` runs after
 * the probe, as the verb always ordered them, so a missing backend fails
 * before the applist is read.
 * @throws whatever `check()` or `list()` threw: `ErrPluginUnavailable` for a
 * missing backend, or the plugin's own error, unchanged from the direct calls
 * this replaces (ADR 0052 rule 5).
 */
export async function planUpdate(
  plugin: Plugin,
  ctx: PluginContext,
  openStore: () => Promise<PolicyStore>,
  scope: UpdateScope,
): Promise<UpdatePlan> {
  const statuses = await probeOrThrow(plugin, ctx, { subtype: scope.subtype, onlyOutdated: true });
  return selectUpdate(plugin, statuses, await openStore(), scope);
}

/** How one {@link planInstall} call is scoped. */
export interface InstallScope {
  /**
   * The subtype whose applist key the tracked refs come from, and which each
   * ref then carries. Every declared key when omitted, with the plugin's
   * bare ref: the composite's scope.
   */
  readonly subtype?: string;
  /** Explicit names, taken as they are; the applist is never opened for them. */
  readonly names?: readonly string[];
}

/** What {@link planInstall} returns. */
export interface InstallPlan {
  /** The refs to install, in applist order, or the explicit names as refs. */
  readonly refs: PackageRef[];
  /**
   * The applist key read when nothing was tracked under the scope, so a
   * consumer can point at `track` for it. The scope's one key, or the first
   * of several. Absent when explicit names were given, when something was
   * tracked, and for a plugin that declares no keys.
   */
  readonly emptyKey?: ApplistKey;
}

/**
 * Plan an install for this plugin and scope: the explicit names as refs, or
 * the tracked names under the scope's key(s). `openStore` runs only when the
 * tracked read needs the applist, never for explicit names and never for a
 * plugin with no keys (ADR 0054). Availability is the caller's to establish
 * first (ADR 0052 rule 5): no backend is asked anything here.
 */
export async function planInstall(
  plugin: Plugin,
  openStore: () => Promise<TrackedStore>,
  scope: InstallScope,
): Promise<InstallPlan> {
  const { manifest } = plugin;
  const { subtype, names = [] } = scope;
  if (names.length > 0) {
    return { refs: names.map((name) => explicitRef(plugin, name, subtype)) };
  }
  const keys = trackedKeys(manifest, subtype);
  if (keys.length === 0) return { refs: [] };
  const store = await openStore();
  const refs: PackageRef[] = [];
  for (const key of keys) {
    for (const name of store.list(key)) {
      refs.push(
        subtype !== undefined
          ? packageRefForSubtype(manifest, name, subtype)
          : { kind: kindForConfigKey(manifest, key), name },
      );
    }
  }
  return refs.length > 0 ? { refs } : { refs, emptyKey: keys[0] };
}

/**
 * The ref of a name typed on the command line: the kind the plugin names for
 * it, when it names one (#213), else the subtype table's.
 */
export function explicitRef(plugin: Plugin, name: string, subtype: string | undefined): PackageRef {
  const ref = packageRefForSubtype(plugin.manifest, name, subtype);
  const kind = plugin.kindForName?.(name);
  return kind === undefined ? ref : { ...ref, kind };
}

/**
 * The plugin's own info command for `ref`, worked out and not yet run, for
 * `macup <plugin> info` and the Dashboard's Info sidebar (#497, ADR 0094). The
 * first of two steps, so the sidebar can show the command while
 * {@link runInfoCommand} runs it. A query: it runs in a dry run too.
 * @throws Error when the plugin has no info command, `ErrPluginUnavailable`
 * from `check()` when its backend is missing, and the plugin's own error when
 * it cannot name the package.
 */
export async function resolveInfoCommand(
  plugin: Plugin,
  ctx: PluginContext,
  ref: PackageRef,
): Promise<InfoCommand> {
  if (plugin.infoCommand === undefined) {
    throw new Error(`${plugin.manifest.displayName} has no info command`);
  }
  await plugin.check(ctx);
  return plugin.infoCommand(ctx, ref);
}

/** `command` as a person would type it: `brew info --cask iterm2`. */
export const infoCommandLine = (command: InfoCommand): string =>
  [command.cmd, ...command.args].join(' ');

/**
 * Run an info command {@link resolveInfoCommand} worked out, as a query, and
 * answer what it printed. The command line shown, the trailing blank lines
 * dropped and the failure text are one rule here, not a copy per plugin.
 * @throws ErrInfoFailed naming the command and the backend's own message when it exits non-zero.
 */
export async function runInfoCommand(
  ctx: PluginContext,
  command: InfoCommand,
): Promise<PackageInfo> {
  const { cmd, args, env } = command;
  const line = infoCommandLine(command);
  const result = await ctx.exec.run(cmd, args, {
    signal: ctx.signal,
    kind: 'query',
    ...(env === undefined ? {} : { env }),
  });
  if (result.exitCode !== 0) {
    const why = boundedFailureMessage(result);
    throw new ErrInfoFailed(`${line} exited ${result.exitCode}${why === '' ? '' : `: ${why}`}`);
  }
  const lines = result.stdout.replace(/\s+$/, '').split('\n');
  return { command: line, lines: lines.length === 1 && lines[0] === '' ? [] : lines };
}

/**
 * What the plugin's own info command prints about `ref`, for
 * `macup <plugin> info`: {@link resolveInfoCommand}, then
 * {@link runInfoCommand}.
 * @throws whatever either step threw.
 */
export async function packageInfo(
  plugin: Plugin,
  ctx: PluginContext,
  ref: PackageRef,
): Promise<PackageInfo> {
  return runInfoCommand(ctx, await resolveInfoCommand(plugin, ctx, ref));
}

/**
 * The backend verbs that act on the machine (`CONTEXT.md`: Install / Update),
 * and `uninstall`, which only the bundle back-out calls (ADR 0039).
 */
export type MutateVerb = 'install' | 'update' | 'uninstall';

/**
 * The mutate verbs a person runs directly, from the CLI or the dashboard.
 * `uninstall` is not one: no command exposes it (ADR 0039).
 */
export type UserMutateVerb = Exclude<MutateVerb, 'uninstall'>;

/** The signature `install()`, `update()` and `uninstall()` share. Only `uninstall()` reads `zap`. */
export type MutateFn = (
  ctx: PluginContext,
  refs: readonly PackageRef[],
  opts: UninstallOptions,
) => Promise<void>;

/** What a {@link MutateVerb} means wherever a caller would otherwise branch on it. */
export interface MutateVerbFacts {
  /** The progressive form a header, counter line or cancel notice reads in. */
  readonly label: string;
  /**
   * What the verb adds to the `list()` that plans and verifies it: update
   * reads only the outdated set, install the full listing, since a present
   * ref that is up to date drops out of an outdated one and would read as
   * freshly installed.
   */
  readonly listOptions: Readonly<ListOptions>;
  /** The plugin method that carries the verb out. */
  readonly method: MutateVerb;
  /**
   * Whether the plugin's health check may run after the batch. Not after an
   * uninstall: the back-out removes, and a `brew doctor` there checks nothing
   * the removal changed.
   */
  readonly healthCheck: boolean;
}

/**
 * One row per verb, so a caller looks the verb up rather than branching on
 * it (#202). It lives here, in the plugin layer, because {@link mutateFor}
 * reads it and the command layer imports from this one, never the reverse.
 */
export const MUTATE_VERBS: Readonly<Record<MutateVerb, MutateVerbFacts>> = {
  install: { label: 'Installing', listOptions: {}, method: 'install', healthCheck: true },
  update: {
    label: 'Updating',
    listOptions: { onlyOutdated: true },
    method: 'update',
    healthCheck: true,
  },
  uninstall: { label: 'Uninstalling', listOptions: {}, method: 'uninstall', healthCheck: false },
};

/** The verb's method on a plugin, or undefined where the plugin lacks it. */
export function mutateFor(verb: MutateVerb, plugin: Plugin): MutateFn | undefined {
  return plugin[MUTATE_VERBS[verb].method];
}

/**
 * One package's identity as a string, for indexing a listing or matching a
 * failure to its ref. A formula and a cask sharing a name are different
 * packages (ADR 0035), and `kind` is what separates them, so the key holds
 * both. A kind never contains '/', so the key is unambiguous whatever the
 * name holds.
 */
export function refKey(ref: PackageRef): string {
  return `${ref.kind}/${ref.name}`;
}

/**
 * The failure among `failures` that names `ref`, matched by {@link refKey} so
 * a formula's failure is never read as a same-named cask's. Absent when none
 * names it, or when there are no failures at all.
 */
export function failureForRef(
  failures: readonly MutateFailure[] | undefined,
  ref: PackageRef,
): MutateFailure | undefined {
  const key = refKey(ref);
  return failures?.find((f) => refKey(f.ref) === key);
}

/**
 * What one ref's thrown `install()` or `update()` contributes to the run's
 * failures. An `ErrMutateFailed` already names its refs with bounded
 * messages, so it is taken as-is; anything else is one failure for the ref
 * that was being attempted, bounded the same way `mutateRefs` bounds
 * subprocess output, so the report carries one truncation rule whichever
 * path the error took.
 */
export function failuresFor(ref: PackageRef, err: unknown): readonly MutateFailure[] {
  if (err instanceof ErrMutateFailed) return err.failures;
  return [{ ref, message: boundFailureText(errorMessage(err)) }];
}

/** What one ref's attempt produced. Never a verdict: the report classifies against the listing (ADR 0052 rule 2). */
export interface RefOutcome {
  readonly ref: PackageRef;
  /** Wall-clock milliseconds the verb took for this ref. */
  readonly durationMs: number;
  /** The bounded message the verb's throw carried for this ref; absent when the verb returned. */
  readonly failure?: string;
}

/** What {@link applyRefs} returns. */
export interface ApplyResult {
  /** One per ref attempted, in order. */
  readonly outcomes: readonly RefOutcome[];
  /**
   * Every failure the verbs' throws named, in order: the shape the report's
   * `RanPlugin.failures` takes. Normally one per ref that threw, though an
   * `ErrMutateFailed` may name others too.
   */
  readonly failures: readonly MutateFailure[];
}

/** A wrapper around one unit of the operation's work, which must await `run` exactly once. */
export type Around = (run: () => Promise<void>) => Promise<void>;

/**
 * How one {@link applyRefs} call runs. The operation prints nothing itself
 * (ADR 0054); the two decorators are where a consumer renders around the
 * work as it happens, a counter line per ref and a spinner for the health
 * check, because that output interleaves with the backend's own.
 */
export interface ApplyOptions extends UninstallOptions {
  /**
   * Called before each ref with its 1-based position, wrapping the attempt:
   * the consumer opens its counter line, awaits `run`, and closes it. A
   * throw from `run` reaches the wrapper first, so it can say "failed", and
   * is recorded here afterwards.
   */
  readonly onAttempt?: (
    ref: PackageRef,
    index: number,
    total: number,
    run: () => Promise<void>,
  ) => Promise<void>;
  /** Wraps the plugin's health check the same way, when one runs. */
  readonly onHealthCheck?: Around;
  /**
   * Run the plugin's health check after the batch when it declares one. On
   * by default; the composite turns it off, since `all` never ran its
   * constituents' checks and the e2e dry-run guard holds it to that.
   */
  readonly healthCheck?: boolean;
  /**
   * The run's one pre-authorization (`authorizeRun`, ADR 0040). Read only
   * when the plugin declares this verb in `elevates` and the run is not a
   * dry run: granted, every command the verb issues runs as `sudo -n`;
   * declined or absent, the verb is never called and every ref fails with
   * the reason, so the rest of the run carries on as a shortfall.
   */
  readonly elevation?: Elevation;
}

// The message this ref's attempt carries: the failure named for it, or the
// first named, or the throw itself bounded when an `ErrMutateFailed` named
// nothing at all. Always set when the verb threw, so a consumer can tell a
// throw from a return by it.
function failureMessage(ref: PackageRef, named: readonly MutateFailure[], err: unknown): string {
  const own = failureForRef(named, ref);
  return own?.message ?? named[0]?.message ?? boundFailureText(errorMessage(err));
}

/**
 * Apply a verb to these refs: one call per ref, every ref attempted whatever
 * happened to the one before it (ADR 0052), each failure recorded with its
 * bounded message, then the plugin's health check when it declares one. A
 * verb the plugin declares in `elevates` runs as root only under a granted
 * `opts.elevation`, and otherwise not at all (ADR 0040). The
 * outcomes are not verdicts: the consumer takes its `list()` snapshots and
 * the report classifies against them (ADR 0052 rule 2).
 * @throws Error when the manifest advertises the verb without the method,
 * which a capability must not; whatever a ref's verb threw once `ctx.signal`
 * has aborted, since that is what a cancelled subprocess threw and the run
 * must end there; and whatever the health check threw.
 */
export async function applyRefs(
  plugin: Plugin,
  ctx: PluginContext,
  verb: MutateVerb,
  refs: readonly PackageRef[],
  opts: ApplyOptions,
): Promise<ApplyResult> {
  const mutate = mutateFor(verb, plugin);
  if (!mutate) throw new Error(`Plugin ${plugin.manifest.id} has no ${verb}()`);
  const mutateOpts: UninstallOptions = {
    dryRun: opts.dryRun ?? false,
    ...(opts.zap === true ? { zap: true } : {}),
  };
  const around = opts.onAttempt ?? ((_ref, _index, _total, run) => run());

  const elevated = !opts.dryRun && elevates(plugin.manifest, verb);
  if (elevated && opts.elevation?.granted !== true) {
    const reason =
      opts.elevation?.granted === false ? opts.elevation.reason : 'no authorization was requested';
    const failures = refs.map((ref) => ({ ref, message: declinedMessage(reason) }));
    return {
      outcomes: failures.map(({ ref, message }) => ({ ref, durationMs: 0, failure: message })),
      failures,
    };
  }
  const verbCtx: PluginContext = elevated
    ? { ...ctx, exec: new ElevatedExecRunner(ctx.exec) }
    : ctx;

  const outcomes: RefOutcome[] = [];
  const failures: MutateFailure[] = [];
  for (const [i, ref] of refs.entries()) {
    const started = performance.now();
    try {
      await around(ref, i + 1, refs.length, () => mutate(verbCtx, [ref], mutateOpts));
      outcomes.push({ ref, durationMs: performance.now() - started });
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      const named = failuresFor(ref, err);
      failures.push(...named);
      outcomes.push({
        ref,
        durationMs: performance.now() - started,
        failure: failureMessage(ref, named, err),
      });
    }
  }

  // Nothing applied, nothing to check after.
  if (
    refs.length > 0 &&
    MUTATE_VERBS[verb].healthCheck &&
    opts.healthCheck !== false &&
    plugin.healthCheck
  ) {
    const check = () => plugin.healthCheck?.(ctx, mutateOpts) ?? Promise.resolve();
    await (opts.onHealthCheck ?? ((run) => run()))(check);
  }
  return { outcomes, failures };
}

/** A backend's listing after its batch, or the one-line reason it could not be taken. */
export type AfterListing = readonly PackageStatus[] | { readonly error: string };

/** How a {@link runBatch} caller lists the backend after the batch. */
export type AfterLister = (plugin: Plugin, ctx: PluginContext) => Promise<AfterListing>;

/**
 * How one {@link runBatch} call runs: the apply step's options, the listing
 * the batch started from, and how to take the one after it.
 */
export interface BatchOptions extends ApplyOptions {
  /** The listing before the batch: install reads it to tell `already-present` from `installed`. */
  readonly before: readonly PackageStatus[];
  /** The subtype the default lister scopes to. */
  readonly subtype?: string;
  /**
   * Lists the backend after the batch. By default the probe, with the verb's
   * `MUTATE_VERBS` list options and `subtype`. The Dashboard passes its own
   * backend check, so the listing that judges the batch is the one its table
   * shows next, and the bundle code a full listing.
   */
  readonly listAfter?: AfterLister;
  /** Wraps the listing after the batch, as {@link ApplyOptions.onHealthCheck} wraps the health check. */
  readonly onListAfter?: (list: () => Promise<AfterListing>) => Promise<AfterListing>;
}

/** What {@link runBatch} returns: the apply step's result, the run judged, and the listing after. */
export interface BatchResult extends ApplyResult {
  /** The backend's run, for the report. A batch never reports its backend unavailable: planning does. */
  readonly run: RanPlugin | DryRanPlugin | FailedPlugin;
  /** The listing taken after the batch; absent when none was taken or it failed. */
  readonly after?: readonly PackageStatus[];
}

// The probe with the verb's listing, the same one that planned the batch, so
// an unavailable backend surfaces the same way at both ends.
function probeAfter(verb: MutateVerb, subtype: string | undefined): AfterLister {
  return async (plugin, ctx) => {
    const outcome = await probe(plugin, ctx, { subtype, ...MUTATE_VERBS[verb].listOptions });
    if (outcome.kind === 'ok') return outcome.statuses;
    return { error: `verifying after the batch: ${probeOutcomeReason(outcome)}` };
  };
}

/**
 * One Backend batch: apply the verb to these refs ({@link applyRefs}), list
 * the backend once more, and return its run judged from that listing (ADR
 * 0052 rule 2). With no refs it applies and lists nothing, and `before`
 * stands for both ends. A dry run takes no listing, since nothing changed for
 * one to show (ADR 0056). A listing that cannot be taken fails the backend as
 * a whole, and each ref keeps the failure its own attempt recorded (ADR 0052
 * rule 4).
 * @throws whatever {@link applyRefs} throws, and whatever an injected
 * `listAfter` throws (the bundle code's `listAfter` throws once the run is
 * cancelled).
 */
export async function runBatch(
  plugin: Plugin,
  ctx: PluginContext,
  verb: MutateVerb,
  refs: readonly PackageRef[],
  opts: BatchOptions,
): Promise<BatchResult> {
  const pluginId = plugin.manifest.id;
  const { before } = opts;
  if (refs.length === 0) {
    const run: RanPlugin | DryRanPlugin = opts.dryRun
      ? dryRan(pluginId, [])
      : { kind: 'ran', pluginId, refs, before, after: before };
    return { outcomes: [], failures: [], run };
  }
  const applied = await applyRefs(plugin, ctx, verb, refs, opts);
  if (opts.dryRun) return { ...applied, run: dryRan(pluginId, refs, applied.failures) };

  const lister = opts.listAfter ?? probeAfter(verb, opts.subtype);
  const list = () => lister(plugin, ctx);
  const after = await (opts.onListAfter ?? ((run) => run()))(list);
  const failures = applied.failures.length > 0 ? { failures: applied.failures } : {};
  if ('error' in after) {
    return {
      ...applied,
      run: { kind: 'failed', pluginId, refs, reason: after.error, ...failures },
    };
  }
  return { ...applied, run: { kind: 'ran', pluginId, refs, before, after, ...failures }, after };
}

/**
 * The applist writes an operation makes: the mutation methods, `save()` and
 * `discard()` of `ConfigStore`, with the `list()` that `untrack` reads to
 * match names. Named as a slice so a verb depends on the store methods it
 * calls and no others.
 */
export type ApplistStore = Pick<
  ConfigStore,
  'add' | 'remove' | 'list' | 'pin' | 'unpin' | 'skip' | 'unskip' | 'save' | 'discard'
>;

/**
 * What an applist verb returns: the change it staged and the save's outcome.
 * A save failure is a result rather than a throw, unlike {@link listPackages},
 * because the consumer owes the user the verb's name in the "failed to save"
 * line and the exit code, neither of which an error boundary knows. A failed
 * save discards what the store held unsaved, the staged change with it, so a
 * later save does not write it (#530).
 */
export type ApplistWriteResult<T> =
  | {
      readonly saved: true;
      /** What the mutation staged, in the store's own terms. */
      readonly change: T;
      /** False when the mutation was a no-op: nothing was written and no backup taken. */
      readonly changed: boolean;
      /** The backup taken before the overwrite; absent on a no-op or a first-run write. */
      readonly backupPath?: string;
    }
  | {
      readonly saved: false;
      /** What `save()` threw. */
      readonly error: unknown;
    };

/**
 * The one applist key a write acts on: the subtype's key when a subtype is
 * named, the plugin's only key otherwise. The read side spans keys through
 * {@link trackedKeys}; a write has exactly one destination.
 * @throws Error when the plugin declares no `configKeys`, which a track-capable manifest must.
 */
export function trackedKey(manifest: PluginManifest, subtype?: string): ApplistKey {
  const key = configKeyForSubtype(manifest, subtype);
  if (!key) throw new Error(`Plugin ${manifest.id} has no configKeys`);
  return key;
}

// The mutate → save protocol every applist verb runs: stage the change, then
// persist it under the verb's backup label, with a failed save discarded and
// returned as data. The invariant tail lived in the command factory before
// (#143).
async function writeApplist<T>(
  store: ApplistStore,
  operation: string,
  stage: () => T,
): Promise<ApplistWriteResult<T>> {
  const change = stage();
  let save: SaveResult;
  try {
    save = await store.save(operation);
  } catch (error) {
    store.discard();
    return { saved: false, error };
  }
  return {
    saved: true,
    change,
    changed: save.changed,
    ...(save.backupPath !== undefined ? { backupPath: save.backupPath } : {}),
  };
}

/** What `track` staged: the key it wrote and the names split by whether they were new there. */
export interface TrackChange {
  readonly key: ApplistKey;
  readonly added: string[];
  readonly skipped: string[];
}

/**
 * Track names under one applist key: put them in the applist, never on the
 * machine. Names already there are reported as skipped, and a call that adds
 * nothing writes nothing.
 * @throws Error when the plugin declares no `configKeys`; see {@link trackedKey}.
 */
export function trackPackages(
  plugin: Plugin,
  store: ApplistStore,
  names: readonly string[],
  subtype?: string,
): Promise<ApplistWriteResult<TrackChange>> {
  const key = trackedKey(plugin.manifest, subtype);
  return writeApplist(store, 'track', () => ({ key, ...store.add(key, names) }));
}

/** What `untrack` staged: the key it wrote and the names split by whether they were there. */
export interface UntrackChange {
  readonly key: ApplistKey;
  readonly removed: string[];
  readonly missing: string[];
}

/**
 * Untrack names under one applist key: take them out of the applist, never
 * off the machine. Each name matches the entry with the same spelling, or
 * else the one entry with the same package identity (ADR 0074), and the
 * applist's own spelling is what `removed` reports. Names that match nothing
 * are reported as missing, and a call that removes nothing writes nothing.
 * @throws ErrAmbiguousPackage when a name matches two or more entries by
 * identity and none by spelling. Nothing is staged or written, whatever the
 * other names matched.
 * @throws Error when the plugin declares no `configKeys`; see {@link trackedKey}.
 */
export async function untrackPackages(
  plugin: Plugin,
  store: ApplistStore,
  names: readonly string[],
  subtype?: string,
): Promise<ApplistWriteResult<UntrackChange>> {
  const key = trackedKey(plugin.manifest, subtype);
  const spellings = resolveUntrack(plugin, store, names, subtype);
  return writeApplist(store, 'untrack', () => ({ key, ...store.remove(key, spellings) }));
}

/** The names of one backend and subtype, which one applist key holds. */
export interface ApplistGroup {
  readonly plugin: Plugin;
  readonly subtype?: string | undefined;
  readonly names: readonly string[];
}

/**
 * Track the names of several groups, one applist key each, with one save, so
 * a failed save leaves every key as it was (#441). Each change is the one
 * {@link trackPackages} would make for its group.
 * @throws Error when a plugin declares no `configKeys`, before anything is staged; see {@link trackedKey}.
 */
export function trackGroups(
  store: ApplistStore,
  groups: readonly ApplistGroup[],
): Promise<ApplistWriteResult<TrackChange[]>> {
  const keyed = groups.map((g) => ({
    key: trackedKey(g.plugin.manifest, g.subtype),
    names: g.names,
  }));
  return writeApplist(store, 'track', () =>
    keyed.map(({ key, names }) => ({ key, ...store.add(key, names) })),
  );
}

/**
 * Untrack the names of several groups, one applist key each, with one save,
 * so a failed save leaves every key as it was (#441). Every group resolves
 * before any is staged, so a refusal in one writes none (#408). Each change
 * is the one {@link untrackPackages} would make for its group.
 * @throws ErrAmbiguousPackage when a name in any group matches two or more
 * entries by identity and none by spelling. Nothing is staged or written.
 * @throws Error when a plugin declares no `configKeys`; see {@link trackedKey}.
 */
export async function untrackGroups(
  store: ApplistStore,
  groups: readonly ApplistGroup[],
): Promise<ApplistWriteResult<UntrackChange[]>> {
  const resolved = groups.map((g) => ({
    key: trackedKey(g.plugin.manifest, g.subtype),
    spellings: resolveUntrack(g.plugin, store, g.names, g.subtype),
  }));
  return writeApplist(store, 'untrack', () =>
    resolved.map(({ key, spellings }) => ({ key, ...store.remove(key, spellings) })),
  );
}

/**
 * The applist spellings {@link untrackPackages} would remove for these names,
 * read and nothing written. {@link untrackGroups} resolves every group with
 * it first, so a refusal in one stops the writes to all (#408).
 * @throws ErrAmbiguousPackage when a name matches two or more entries by identity and none by spelling.
 * @throws Error when the plugin declares no `configKeys`; see {@link trackedKey}.
 */
export function resolveUntrack(
  plugin: Plugin,
  store: ApplistStore,
  names: readonly string[],
  subtype?: string,
): string[] {
  const key = trackedKey(plugin.manifest, subtype);
  return trackedSpellings(store.list(key), names, identityRule(plugin.manifest), key);
}

// The applist spelling each requested name stands for. A name that matches
// nothing keeps its own spelling, so the store reports it missing.
function trackedSpellings(
  tracked: readonly string[],
  names: readonly string[],
  identity: (name: string) => string,
  key: ApplistKey,
): string[] {
  const ambiguous = new Map<string, string[]>();
  const spellings = names.map((name) => {
    const matches = trackedMatches(tracked, name, identity);
    if (matches.length > 1) ambiguous.set(name, matches);
    return matches.length === 1 ? (matches[0] as string) : name;
  });
  if (ambiguous.size > 0) throw new ErrAmbiguousPackage(key, ambiguous);
  // `foo` and `user/tap/foo` in one call name one entry, removed once.
  return [...new Set(spellings)];
}

/**
 * Where a pin or skip verb wrote (ADR 0035): the plugin's flat entry, binding
 * every subtype, when `subtype` is absent; one subtype's own entry when it is
 * named. The consumer decides which from its flags; the operation records it.
 */
export interface PolicyTarget {
  readonly pluginId: string;
  readonly subtype: string | undefined;
}

/** What `pin` staged: the ceiling and where it went. */
export interface PinChange extends PolicyTarget {
  readonly name: string;
  readonly maxVersion: string;
}

/** What `unpin` staged: the name whose ceiling was lifted, and where. */
export interface UnpinChange extends PolicyTarget {
  readonly name: string;
}

/** What `skip` and `unskip` staged: the names and the entry they were written to or taken from. */
export interface SkipChange extends PolicyTarget {
  readonly names: readonly string[];
}

/** Pin one package to a maximum version (ADR 0030), flat or per-subtype (ADR 0035). */
export function pinPackage(
  plugin: Plugin,
  store: ApplistStore,
  name: string,
  maxVersion: string,
  subtype?: string,
): Promise<ApplistWriteResult<PinChange>> {
  const pluginId = plugin.manifest.id;
  return writeApplist(store, 'pin', () => {
    store.pin(pluginId, name, maxVersion, subtype);
    return { pluginId, subtype, name, maxVersion };
  });
}

/** Lift one package's version ceiling from the flat or per-subtype entry. A name with no pin there writes nothing. */
export function unpinPackage(
  plugin: Plugin,
  store: ApplistStore,
  name: string,
  subtype?: string,
): Promise<ApplistWriteResult<UnpinChange>> {
  const pluginId = plugin.manifest.id;
  return writeApplist(store, 'unpin', () => {
    store.unpin(pluginId, name, subtype);
    return { pluginId, subtype, name };
  });
}

/**
 * Skip packages from future updates, flat or per-subtype (ADR 0035). Names
 * already skipped there are left as they are, so a repeat writes nothing.
 * @throws ErrInvalidConfig when the flat and per-subtype forms would mix, which the store refuses (ADR 0035 either/or).
 */
export function skipPackages(
  plugin: Plugin,
  store: ApplistStore,
  names: readonly string[],
  subtype?: string,
): Promise<ApplistWriteResult<SkipChange>> {
  const pluginId = plugin.manifest.id;
  return writeApplist(store, 'skip', () => {
    store.skip(pluginId, names, subtype);
    return { pluginId, subtype, names };
  });
}

/** Take packages off the flat or per-subtype skip list. A name not on it writes nothing. */
export function unskipPackages(
  plugin: Plugin,
  store: ApplistStore,
  names: readonly string[],
  subtype?: string,
): Promise<ApplistWriteResult<SkipChange>> {
  const pluginId = plugin.manifest.id;
  return writeApplist(store, 'unskip', () => {
    store.unskip(pluginId, names, subtype);
    return { pluginId, subtype, names };
  });
}

/**
 * A plugin's setting (ADR 0099): enabled, enabled but out of the Composite
 * through `skip.all` (ADR 0037), or disabled through `plugins.disabled`.
 */
export type PluginSetting = 'enabled' | 'not-in-all' | 'disabled';

/** The settings in the order the Settings window steps through them. */
export const PLUGIN_SETTINGS: readonly PluginSetting[] = ['enabled', 'not-in-all', 'disabled'];

/** What a plugin's setting reads and writes in the applist. */
export type PluginSettingStore = ApplistStore &
  Pick<ConfigStore, 'disabledPlugins' | 'disablePlugins' | 'enablePlugins' | 'selectionFor'>;

/** Plugin `id`'s setting as the applist holds it. Disabled wins over `skip.all`. */
export function pluginSetting(
  store: Pick<PluginSettingStore, 'disabledPlugins' | 'selectionFor'>,
  id: string,
): PluginSetting {
  if (store.disabledPlugins().includes(id)) return 'disabled';
  return skippedFromAll(store).has(id) ? 'not-in-all' : 'enabled';
}

/**
 * Give plugin `id` a setting, with one save, as the Settings window does (ADR
 * 0099). Disabling and enabling make the edit `macup plugins disable` and
 * `enable` make, through the store's `disablePlugins` and `enablePlugins`.
 * Enabled takes the id off `skip.all`, and out of `all` puts it there. A
 * disable leaves `skip.all` as it is. A refusal or a failed save is a result,
 * and discards the staged change, so the setting stays as it was.
 */
export async function writePluginSetting(
  store: PluginSettingStore,
  id: string,
  setting: PluginSetting,
): Promise<ApplistWriteResult<PluginSetting>> {
  try {
    return await writeApplist(store, setting === 'disabled' ? 'disable' : 'enable', () => {
      if (setting === 'disabled') store.disablePlugins([id]);
      else {
        store.enablePlugins([id]);
        if (setting === 'not-in-all') store.skip('all', [id]);
        else store.unskip('all', [id]);
      }
      return setting;
    });
  } catch (error) {
    store.discard();
    return { saved: false, error };
  }
}

/**
 * The preferences Settings edits beside the plugins (ADR 0099, #698): the
 * theme (`ui.theme`), the pill style (`ui.pills`) and `notify`.
 */
export interface Preferences {
  readonly theme: ThemeName;
  readonly pills: PillStyle;
  readonly notify: boolean;
}

/** One preference as the applist holds it: its value, and whether the key is set or the default stands. */
export interface PreferenceValue<V> {
  readonly value: V;
  readonly set: boolean;
}

/** Each preference as the applist holds it. */
export type PreferenceValues = {
  readonly [K in keyof Preferences]: PreferenceValue<Preferences[K]>;
};

/** What the preferences read and write in the applist. */
export type PreferenceStore = ApplistStore &
  Pick<ConfigStore, 'uiTheme' | 'uiPills' | 'setUiPills' | 'notify' | 'hasNotify' | 'setNotify'>;

/** Each preference in the applist, or its default where the key is absent. */
export function preferences(
  store: Pick<PreferenceStore, 'uiTheme' | 'uiPills' | 'notify' | 'hasNotify'>,
): PreferenceValues {
  const theme = store.uiTheme();
  const pills = store.uiPills();
  return {
    theme: { value: theme ?? DEFAULT_THEME, set: theme !== undefined },
    pills: { value: pills ?? DEFAULT_PILLS, set: pills !== undefined },
    notify: { value: store.notify(), set: store.hasNotify() },
  };
}

/** A change to the pill style or to `notify`, the preferences {@link writePreference} writes. */
export type PreferenceChange =
  | { readonly key: 'pills'; readonly value: PillStyle }
  | { readonly key: 'notify'; readonly value: boolean };

/**
 * Write the pill style or `notify` with one save, as Settings does (#698).
 * The theme has its own writer, `themeSaver`, which the theme-cycle key
 * shares. A failed save is a result, and discards the staged change, so the
 * value stays as it was.
 */
export function writePreference(
  store: PreferenceStore,
  change: PreferenceChange,
): Promise<ApplistWriteResult<PreferenceChange>> {
  return writeApplist(store, change.key, () => {
    if (change.key === 'pills') store.setUiPills(change.value);
    else store.setNotify(change.value);
    return change;
  });
}
