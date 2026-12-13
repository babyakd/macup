/**
 * The Install run / Update run (`CONTEXT.md`, ADR 0087): one install or
 * update across one or more backends, taken as a whole. Every surface that
 * installs or updates starts this run and renders what comes back, so a run
 * rule holds on every surface and is tested at one seam
 * (`test/integration/plugins/run.test.ts`).
 *
 * The run has two phases, and the caller's prompts go between them:
 *
 *   1. Plan ({@link planUpdateRun}, {@link planInstallRun}) returns the run as
 *      data: per backend the refs and the listing before, the withheld
 *      buckets (ADR 0034), the `skip.all` exclusions (ADR 0037), the open
 *      apps and the packages held back for them (ADR 0077), the count, and
 *      the Run record batches (ADR 0078). Every backend is probed, and a
 *      backend that cannot be listed is a plan entry, never a throw (ADR 0052).
 *   2. Apply ({@link applyRun}) runs the one order: one authorization (ADR
 *      0040), then the Run record over the refs that will run, then a Backend
 *      batch per backend (`runBatch`), each attempted whatever happened to the
 *      one before it (ADR 0033).
 *
 * The command layer prints, confirms and offers the quit between the two
 * (ADR 0054). Dry run is one policy flag the run owns (ADR 0056): plan still
 * probes and finds open apps, and apply skips the authorization, the record
 * and the listing after each batch. The adapters never see the flag.
 *
 * @module
 */

import { type RecordRun, type UpdateBatch, recordUpdateRun } from '../config/runs';
import type { ApplistKey } from '../config/schema';
import { type Elevation, elevating } from './elevation';
import { type OpenApp, findOpenApps } from './open-apps';
import {
  type AfterLister,
  type AfterListing,
  type InstallPlan,
  MUTATE_VERBS,
  type PolicyStore,
  type UserMutateVerb,
  mutateFor,
  planInstall,
  refKey,
  runBatch,
  selectUpdate,
  skippedFromAll,
} from './operations';
import { DISABLED_REASON, type DeferredPackage, type PluginRun } from './plugin-run';
import { type ProbeOptions, type ProbeOutcome, probe, probeOutcomeReason } from './probe';
import type { PackageRef, PackageStatus, Plugin, PluginContext } from './types';

/** What a run acts on, beyond the backends it is handed. */
export interface RunScope {
  /** One subtype's listing, tracked read and refs; every subtype when unset. */
  readonly subtype?: string;
  /** Explicit names: only these, and tracked scoping does not apply. */
  readonly names?: readonly string[];
  /**
   * Explicit refs per backend id: only these, matched by kind and name, so a
   * formula and a cask sharing a name stay apart (ADR 0035). Tracked scoping
   * does not apply. A backend with no entry is scoped as if none was given.
   */
  readonly refs?: ReadonlyMap<string, readonly PackageRef[]>;
  /** Everything outdated, with no tracked scoping (`--all`, and `all update`). */
  readonly showAll?: boolean;
  /**
   * A listing already taken, per backend id, which plan uses in place of
   * probing that backend: the Dashboard's table listing. It must be the
   * verb's listing (`MUTATE_VERBS`).
   */
  readonly listings?: ReadonlyMap<string, readonly PackageStatus[]>;
  /** The run is the Composite's, so `skip.all` drops whole backends (ADR 0037). */
  readonly composite?: boolean;
  /**
   * The disabled plugins (ADR 0099). Each one with the verb is a plan entry
   * that never runs, its tracked refs read from the applist alone, so its
   * packages report as `disabled` and nothing probes it.
   */
  readonly disabled?: readonly Plugin[];
  /** Plugins filtered out of the registry and their missing commands. */
  readonly missing?: ReadonlyMap<Plugin, string>;
}

/** How a run behaves, whatever it acts on. */
export interface RunPolicy {
  /** Plan and report, mutate nothing (ADR 0056). */
  readonly dryRun?: boolean;
  /** Update only: hold back a package whose app is open (ADR 0077). On by default. */
  readonly defer?: boolean;
  /** Run each backend's health check after its batch. On by default; the Composite turns it off. */
  readonly healthCheck?: boolean;
}

/** What plan needs from its caller to reach the backends and the applist. */
export interface PlanEnv {
  /** A fresh plugin context per backend call. */
  readonly ctx: () => PluginContext;
  /** The applist, with the adopted bundles over it. Opened at most once. */
  readonly openStore: () => Promise<PolicyStore>;
  /** Wraps one backend's planning, its probe and applist read, where the caller frames the wait. */
  readonly onPlan?: (plugin: Plugin, run: () => Promise<BackendPlan>) => Promise<BackendPlan>;
  /** Wraps the one open-app lookup, when there is one to make. */
  readonly onFindOpenApps?: (run: () => Promise<OpenApp[]>) => Promise<OpenApp[]>;
}

/** An update's outdated packages that its policy keeps from running, by reason (ADR 0034). */
export interface Withheld {
  /** Outdated, but a pin holds them at or below the current version. */
  readonly pinnedBlocked: readonly PackageStatus[];
  /** Pinned, but latest-vs-pin could not be ordered, so they update anyway and are said. */
  readonly pinUnenforceable: readonly PackageStatus[];
  /** Taken out of consideration by the user. */
  readonly skipped: readonly PackageStatus[];
}

const NOTHING_WITHHELD: Withheld = { pinnedBlocked: [], pinUnenforceable: [], skipped: [] };

/**
 * One backend's part of a run. `planned`: it will run `refs`, the listing
 * `before` taken at plan time. `unavailable` or `failed`: its planning probe
 * did not answer, so it never runs, with `reason` and the probe's own `error`.
 * `disabled`: the applist turns it off, so it was never probed and never runs
 * (ADR 0099).
 */
export interface BackendPlan {
  readonly plugin: Plugin;
  readonly status: 'planned' | 'unavailable' | 'failed' | 'disabled';
  /**
   * The refs it will run, after any were held back for an open app. On a
   * backend that never runs, the refs it would have run where selecting them
   * needs no backend (install, from the applist); empty for an update.
   */
  readonly refs: readonly PackageRef[];
  /** The planning listing, the batch's listing before. Empty where none was taken. */
  readonly before: readonly PackageStatus[];
  /** The withheld buckets, over the whole listing. Empty for an install. */
  readonly withheld: Withheld;
  /** The explicit names with no ref to update, in the order given. Empty for an install. */
  readonly unmatched: readonly string[];
  /** Install: the applist key read when nothing was tracked, so a caller can point at `track`. */
  readonly emptyKey?: ApplistKey;
  /** Why it never runs. */
  readonly reason?: string;
  /** What its probe threw, so a single-backend caller can rethrow it (ADR 0052 rule 5). */
  readonly error?: unknown;
}

/** A run as data: what {@link planUpdateRun} and {@link planInstallRun} return, and {@link applyRun} takes. */
export interface RunPlan {
  readonly verb: UserMutateVerb;
  readonly policy: Required<RunPolicy>;
  /** The subtype each batch's listing after is scoped to. */
  readonly subtype?: string;
  /** Every backend that has the verb and is not excluded, in the order given. */
  readonly backends: readonly BackendPlan[];
  /** The backend ids `skip.all` dropped, in the order given. */
  readonly excluded: readonly string[];
  /** The packages whose app is open, held back or not. */
  readonly open: readonly OpenApp[];
  /** The packages held back for an open app, none of them in any backend's `refs`. */
  readonly deferred: readonly DeferredPackage[];
  /** How many refs will run, across every backend. */
  readonly count: number;
  /** What the Run record holds if every backend runs. Empty for an install. */
  readonly records: readonly UpdateBatch[];
}

/**
 * Plan an Update run: per backend, the outdated listing (probed, or the one
 * `scope.listings` holds), pin and skip over it, and the scoped refs; then
 * the open apps across every backend, from one lookup, held back unless
 * `policy.defer` is false.
 * @throws whatever the store raised, or a call threw once the run's signal
 * has aborted. A backend that cannot be listed is a plan entry, not a throw.
 */
export function planUpdateRun(
  backends: readonly Plugin[],
  scope: RunScope,
  policy: RunPolicy,
  env: PlanEnv,
): Promise<RunPlan> {
  return planRun('update', backends, scope, policy, env);
}

/**
 * Plan an Install run: per backend, `check()`, then the explicit names or
 * refs, or the tracked set, then the full listing before (ADR 0052 rule 2).
 * A dry run, or a backend with nothing to install, takes no listing, since no
 * report reads it. `check()` alone still tells unavailable from failed (ADR
 * 0050), and runs before the applist is read, so a missing backend fails
 * first.
 * @throws whatever the store raised.
 */
export function planInstallRun(
  backends: readonly Plugin[],
  scope: RunScope,
  policy: RunPolicy,
  env: PlanEnv,
): Promise<RunPlan> {
  return planRun('install', backends, scope, policy, env);
}

async function planRun(
  verb: UserMutateVerb,
  backends: readonly Plugin[],
  scope: RunScope,
  policy: RunPolicy,
  env: PlanEnv,
): Promise<RunPlan> {
  const full: Required<RunPolicy> = {
    dryRun: policy.dryRun ?? false,
    defer: policy.defer ?? true,
    healthCheck: policy.healthCheck ?? true,
  };
  let store: Promise<PolicyStore> | undefined;
  const openStore = () => {
    store ??= env.openStore();
    return store;
  };
  const skipAll = scope.composite ? skippedFromAll(await openStore()) : new Set();

  const excluded: string[] = [];
  const planned: BackendPlan[] = [];
  for (const plugin of backends) {
    const id = plugin.manifest.id;
    if (skipAll.has(id)) {
      excluded.push(id);
      continue;
    }
    // A backend without the verb is not part of the run.
    if (!mutateFor(verb, plugin)) continue;
    const plan = () =>
      verb === 'update'
        ? planUpdateFor(plugin, scope, env, openStore)
        : planInstallFor(plugin, scope, full, env, openStore);
    planned.push(await (env.onPlan ? env.onPlan(plugin, plan) : plan()));
  }
  for (const plugin of scope.disabled ?? []) {
    if (mutateFor(verb, plugin)) planned.push(await disabledPlan(plugin, scope, openStore));
  }

  for (const [plugin, reason] of scope.missing ?? []) {
    if (skipAll.has(plugin.manifest.id) || !mutateFor(verb, plugin)) continue;
    // Without a listing, even update can only name the tracked packages.
    const { refs } = await planInstall(plugin, openStore, {});
    if (refs.length === 0) continue;
    planned.push({
      plugin,
      status: 'unavailable',
      reason,
      refs,
      before: [],
      withheld: NOTHING_WITHHELD,
      unmatched: [],
    });
  }

  const open = verb === 'update' ? await openAppsOf(planned, env) : [];
  const deferred: readonly DeferredPackage[] = full.defer ? open : [];
  const held = new Set(deferred.map((d) => heldKey(d.pluginId, d.ref)));
  const plans = planned.map((p) => ({
    ...p,
    refs: p.refs.filter((r) => !held.has(heldKey(p.plugin.manifest.id, r))),
  }));
  const running = plans.filter((p) => p.status === 'planned');
  return {
    verb,
    policy: full,
    ...(scope.subtype !== undefined ? { subtype: scope.subtype } : {}),
    backends: plans,
    excluded,
    open,
    deferred,
    count: running.reduce((n, p) => n + p.refs.length, 0),
    records:
      verb === 'update'
        ? running.map((p) => ({ pluginId: p.plugin.manifest.id, refs: p.refs, before: p.before }))
        : [],
  };
}

// One package across every backend of the run: a ref key is unique only
// within its backend.
function heldKey(pluginId: string, ref: PackageRef): string {
  return `${pluginId}/${refKey(ref)}`;
}

// The probe with the verb's listing.
function probeFor(
  plugin: Plugin,
  verb: UserMutateVerb,
  scope: RunScope,
  env: PlanEnv,
  opts: ProbeOptions = {},
): Promise<ProbeOutcome> {
  const listOpts = { subtype: scope.subtype, ...MUTATE_VERBS[verb].listOptions };
  return probe(plugin, env.ctx(), listOpts, opts);
}

// A disabled backend never runs and is never probed: its packages are the
// ones the applist tracks for it, or the names given (ADR 0099).
async function disabledPlan(
  plugin: Plugin,
  scope: RunScope,
  openStore: () => Promise<PolicyStore>,
): Promise<BackendPlan> {
  const wanted = scope.refs?.get(plugin.manifest.id);
  const refs = wanted
    ? [...wanted]
    : (await planInstall(plugin, openStore, { subtype: scope.subtype, names: scope.names })).refs;
  return {
    plugin,
    status: 'disabled',
    refs,
    before: [],
    withheld: NOTHING_WITHHELD,
    unmatched: [],
    reason: DISABLED_REASON,
  };
}

// A backend whose planning probe did not answer never runs.
function notRun(
  plugin: Plugin,
  outcome: Exclude<ProbeOutcome, { kind: 'ok' }>,
  refs: readonly PackageRef[],
): BackendPlan {
  return {
    plugin,
    status: outcome.kind === 'unavailable' ? 'unavailable' : 'failed',
    refs,
    before: [],
    withheld: NOTHING_WITHHELD,
    unmatched: [],
    reason: probeOutcomeReason(outcome),
    ...(outcome.kind === 'timeout' ? {} : { error: outcome.error }),
  };
}

async function planUpdateFor(
  plugin: Plugin,
  scope: RunScope,
  env: PlanEnv,
  openStore: () => Promise<PolicyStore>,
): Promise<BackendPlan> {
  const id = plugin.manifest.id;
  let statuses = scope.listings?.get(id);
  if (statuses === undefined) {
    const outcome = await probeFor(plugin, 'update', scope, env);
    if (outcome.kind !== 'ok') return notRun(plugin, outcome, []);
    statuses = outcome.statuses;
  }
  // The store after the probe, so a missing backend never reads the applist.
  const wanted = scope.refs?.get(id);
  const selection = selectUpdate(plugin, statuses, await openStore(), {
    subtype: scope.subtype,
    names: scope.names,
    showAll: scope.showAll === true || wanted !== undefined,
  });
  const keys = wanted && new Set(wanted.map(refKey));
  return {
    plugin,
    status: 'planned',
    refs: keys ? selection.refs.filter((r) => keys.has(refKey(r))) : selection.refs,
    before: selection.statuses,
    withheld: {
      pinnedBlocked: selection.pinnedBlocked,
      pinUnenforceable: selection.pinUnenforceable,
      skipped: selection.skipped,
    },
    unmatched: selection.unmatched,
  };
}

async function planInstallFor(
  plugin: Plugin,
  scope: RunScope,
  policy: Required<RunPolicy>,
  env: PlanEnv,
  openStore: () => Promise<PolicyStore>,
): Promise<BackendPlan> {
  const id = plugin.manifest.id;
  const wanted = scope.refs?.get(id);
  // Install selects from the applist, not the backend: list() enumerates only
  // what is installed, so filtering it for what is not would come back empty.
  const select = (): Promise<InstallPlan> =>
    wanted
      ? Promise.resolve({ refs: [...wanted] })
      : planInstall(plugin, openStore, { subtype: scope.subtype, names: scope.names });
  const planned = (selection: InstallPlan, before: readonly PackageStatus[]): BackendPlan => ({
    plugin,
    status: 'planned',
    refs: selection.refs,
    before,
    withheld: NOTHING_WITHHELD,
    unmatched: [],
    ...(selection.emptyKey !== undefined ? { emptyKey: selection.emptyKey } : {}),
  });
  const listing = scope.listings?.get(id);
  if (listing !== undefined) return planned(await select(), listing);

  // check() before the applist is read, so a missing backend fails first
  // (ADR 0052 rule 5). One that never runs still names what it would have
  // installed where naming it reads nothing new: explicit names or refs, or
  // the applist the Composite already opened for skip.all.
  const checked = await probeFor(plugin, 'install', scope, env, { skipList: true });
  if (checked.kind !== 'ok') {
    const named = wanted !== undefined || (scope.names?.length ?? 0) > 0 || scope.composite;
    return notRun(plugin, checked, named ? (await select()).refs : []);
  }
  const selection = await select();
  if (policy.dryRun || selection.refs.length === 0) return planned(selection, []);
  const listed = await probeFor(plugin, 'install', scope, env, { skipCheck: true });
  return listed.kind === 'ok'
    ? planned(selection, listed.statuses)
    : notRun(plugin, listed, selection.refs);
}

// One lookup for the whole run, and none when no backend can name an app.
async function openAppsOf(plans: readonly BackendPlan[], env: PlanEnv): Promise<OpenApp[]> {
  const targets = plans
    .filter((p) => p.status === 'planned')
    .map((p) => ({ plugin: p.plugin, refs: p.refs }));
  if (!targets.some((t) => t.plugin.appBundles && t.refs.length > 0)) return [];
  const run = () => findOpenApps(targets, env.ctx());
  return env.onFindOpenApps ? env.onFindOpenApps(run) : run();
}

/**
 * The run's one pre-authorization for these plugins, the ones that will act
 * and declare the verb in `elevates` (ADR 0040). Never called on a dry run.
 */
export type Authorize = (
  plugins: readonly Plugin[],
  verb: UserMutateVerb,
) => Promise<Elevation | undefined>;

/**
 * Where a surface renders the run as it happens. Each wraps one unit of a
 * backend's work and must await it exactly once. None is told whether the run
 * is dry: the health check wrapper is not called on a dry run, whose check
 * prints its command and runs nothing.
 */
export interface RunProgress {
  /** Called once, after the authorization and the record, before the first batch, when anything will run. */
  readonly begin?: () => void;
  readonly onAttempt?: (
    plugin: Plugin,
    ref: PackageRef,
    index: number,
    total: number,
    run: () => Promise<void>,
  ) => Promise<void>;
  readonly onHealthCheck?: (plugin: Plugin, run: () => Promise<void>) => Promise<void>;
  readonly onListAfter?: (
    plugin: Plugin,
    run: () => Promise<AfterListing>,
  ) => Promise<AfterListing>;
  /**
   * Hears each backend's run as its batch ends, before the next batch starts,
   * so a surface can say a backend's outcomes while the run goes on, and
   * knows which backends had finished when a cancelled run throws.
   */
  readonly onRun?: (run: PluginRun) => void;
}

/** What {@link applyRun} needs from its caller. */
export interface RunAdapters {
  /** A fresh plugin context per batch. */
  readonly ctx: () => PluginContext;
  readonly authorize: Authorize;
  /** Where the Run record goes. Absent, nothing is recorded. */
  readonly recordRun?: RecordRun;
  /**
   * Lists a backend after its batch, in place of the probe with the verb's
   * listing: the Dashboard's own backend check, so the listing that judges
   * the batch is the one its table shows next.
   */
  readonly listAfter?: AfterLister;
  readonly progress?: RunProgress;
}

/** One backend's withheld buckets, for the surface that renders them after the run. */
export interface BackendWithheld extends Withheld {
  readonly pluginId: string;
}

/** What {@link applyRun} returns: one `PluginRun` per backend, and what never ran and why. */
export interface RunResult {
  /** One per backend in the plan, in order. */
  readonly runs: readonly PluginRun[];
  readonly deferred: readonly DeferredPackage[];
  /** Per planned backend, in order. */
  readonly withheld: readonly BackendWithheld[];
  readonly excluded: readonly string[];
  /** On a dry run, the acting backends that would have run as root. Empty on a wet run. */
  readonly wouldElevate: readonly Plugin[];
}

/**
 * Apply a plan, in the one order every run keeps: one authorization for the
 * acting backends that need root, then the Run record over the refs whose
 * backend needs no root or got it, then a Backend batch per backend, each
 * listed again right after its own batch. A declined authorization is a
 * shortfall for those backends alone (ADR 0040). A backend that never ran
 * reports as planned: unavailable, or failed with every ref it would have
 * run (ADR 0052). A dry run asks for nothing, records nothing and lists
 * nothing after a batch (ADR 0056).
 * @throws whatever a batch threw once the run's signal has aborted, so Ctrl-C
 * ends the run there.
 */
export async function applyRun(plan: RunPlan, adapters: RunAdapters): Promise<RunResult> {
  const { verb, policy } = plan;
  const { dryRun } = policy;
  const progress = adapters.progress ?? {};
  const acting = plan.backends
    .filter((p) => p.status === 'planned' && p.refs.length > 0)
    .map((p) => p.plugin);
  const needRoot = elevating(acting, verb);

  let elevation: Elevation | undefined;
  if (!dryRun) {
    if (needRoot.length > 0) elevation = await adapters.authorize(needRoot, verb);
    const declined = elevation?.granted === true ? [] : needRoot.map((p) => p.manifest.id);
    const batches = plan.records.filter((b) => !declined.includes(b.pluginId));
    await recordUpdateRun(adapters.recordRun, batches, false);
  }
  if (plan.count > 0) progress.begin?.();

  const runs: PluginRun[] = [];
  for (const backend of plan.backends) {
    const run = await runBackend(plan, backend, elevation, adapters, progress);
    progress.onRun?.(run);
    runs.push(run);
  }
  return {
    runs,
    deferred: plan.deferred,
    withheld: plan.backends
      .filter((p) => p.status === 'planned')
      .map((p) => ({ pluginId: p.plugin.manifest.id, ...p.withheld })),
    excluded: plan.excluded,
    wouldElevate: dryRun ? needRoot : [],
  };
}

async function runBackend(
  plan: RunPlan,
  backend: BackendPlan,
  elevation: Elevation | undefined,
  adapters: RunAdapters,
  progress: RunProgress,
): Promise<PluginRun> {
  const { plugin, refs, before } = backend;
  const pluginId = plugin.manifest.id;
  const reason = backend.reason ?? backend.status;
  if (backend.status === 'unavailable') return { kind: 'unavailable', pluginId, refs, reason };
  if (backend.status === 'failed') return { kind: 'failed', pluginId, refs, reason };
  if (backend.status === 'disabled') {
    return { kind: 'disabled', pluginId, refs, reason: DISABLED_REASON };
  }
  const { dryRun, healthCheck } = plan.policy;
  const { onAttempt, onHealthCheck, onListAfter } = progress;
  const { run } = await runBatch(plugin, adapters.ctx(), plan.verb, refs, {
    before,
    dryRun,
    healthCheck,
    ...(plan.subtype !== undefined ? { subtype: plan.subtype } : {}),
    ...(elevation ? { elevation } : {}),
    ...(adapters.listAfter ? { listAfter: adapters.listAfter } : {}),
    ...(onAttempt
      ? { onAttempt: (ref, i, n, attempt) => onAttempt(plugin, ref, i, n, attempt) }
      : {}),
    ...(onHealthCheck && !dryRun ? { onHealthCheck: (check) => onHealthCheck(plugin, check) } : {}),
    ...(onListAfter ? { onListAfter: (list) => onListAfter(plugin, list) } : {}),
  });
  return run;
}
