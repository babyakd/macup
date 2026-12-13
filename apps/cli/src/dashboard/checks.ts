/**
 * One backend's check for the dashboard (ADR 0064, Behaviour): the list
 * operation over the backend (ADR 0054), classified the way the `all`
 * fan-out classifies it. A backend whose `check()` throws
 * `ErrPluginUnavailable` is unavailable, any other error is a failure, and
 * neither stops the checks of the other backends.
 *
 * A check that did not load carries its reason as the line a person reads,
 * with no repeated prefix (#328): what happened, then what to do where a
 * person must fix something. The reason names no key, because a key hint
 * shows only in the hint bar and the help (#445, #518). The activity line,
 * the ALL table and the blank panel all draw this one sentence.
 *
 * Each check has a time limit, in the dashboard alone (#303): 30 seconds, or
 * the longer limit a plugin declares as `checkTimeoutMs` in its manifest, as
 * brew does for `brew outdated` (ADR 0084). A check that runs out of time is
 * timed out, a state of its own apart from failed, because nothing went
 * wrong that a person must fix, and the next check tries it again.
 *
 * The check runs with a logger that writes nothing, because a plugin's warning
 * printed to the terminal would draw over the dashboard. What the dashboard
 * shows comes back as data.
 *
 * Imports nothing from OpenTUI, so it is tested under vitest (ADR 0066).
 *
 * @module
 */

import { ErrPluginUnavailable, ProbeTimeoutError } from '../errors';
import { type PolicyStore, listPackages, selectionOf } from '../plugins/operations';
import { errorMessage } from '../plugins/probe';
import type { Logger, PackageStatus, Plugin, PluginContext } from '../plugins/types';

/** A listed package and, for an update the planner holds back, the reason shown in the table. */
export type CheckedPackage = PackageStatus & { readonly held?: 'pinned' | 'skipped' };

/** Where one backend's check stands. */
export type BackendCheck =
  | { readonly state: 'checking' }
  | { readonly state: 'loaded'; readonly statuses: readonly CheckedPackage[] }
  | {
      readonly state: 'unavailable' | 'failed' | 'timed-out';
      /** The line the dashboard draws: what happened, then any fix. Names no key. */
      readonly reason: string;
      /** The backend's own message, as the exit report prints it. */
      readonly detail?: string;
    };

/** A check that answered without loading: unavailable, failed or timed out. */
export type CheckProblem = Extract<BackendCheck, { readonly reason: string }>;

/** Whether `check` answered without loading. */
export const isProblem = (check: BackendCheck): check is CheckProblem =>
  check.state !== 'checking' && check.state !== 'loaded';

/** A check that has not answered yet. */
export const CHECKING: BackendCheck = { state: 'checking' };

/** How long a backend's check may take before it is timed out, unless its manifest says otherwise (#303). */
export const CHECK_TIMEOUT_MS = 30_000;

/** How long `plugin`'s check may take, in milliseconds: its manifest's `checkTimeoutMs`, or the default. */
export const checkTimeoutMs = (plugin: Plugin): number =>
  plugin.manifest.checkTimeoutMs ?? CHECK_TIMEOUT_MS;

/** `ms` in whole seconds, as a person reads a time limit. */
const seconds = (ms: number): string => {
  const s = Math.max(1, Math.round(ms / 1000));
  return `${s} ${s === 1 ? 'second' : 'seconds'}`;
};

const SILENT: Logger = { info() {}, warn() {}, error() {}, debug() {} };

/**
 * What a backend's failed check, search or info command says: what happened,
 * then the backend's own message as it gave it, and no key to press. An
 * unavailable backend names the command it misses, read again from `onPath`,
 * and a backend with no applist key has nothing to remove.
 */
export function problemText(
  plugin: Plugin,
  err: unknown,
  onPath: (cmd: string) => boolean,
  doing: 'check' | 'search' | 'info' = 'check',
): string {
  const { id, requires, configKeys } = plugin.manifest;
  if (err instanceof ErrPluginUnavailable) {
    const missing = requires.find((bin) => !onPath(bin));
    const [what, fix] =
      missing === undefined
        ? [`The ${id} plugin is not available (${err.reason}).`, 'Fix that']
        : [`The ${missing} command is not installed.`, 'Install it'];
    const todo =
      configKeys.length === 0
        ? `${fix} to check ${id}.`
        : `${fix}, or remove ${id} from the applist.`;
    return `${what} ${todo}`;
  }
  return `The ${id} ${doing} failed. ${errorMessage(err)}`;
}

/**
 * Ask one backend everything it has installed, tracked or not, as
 * `list --all` does (ADR 0073), so the table can show the packages nobody
 * tracks yet (#331). The table marks the tracked rows from the tracked
 * packages it holds, which a track or untrack rewrites without checking the
 * backend again, so the check's own tracked names would be stale by then.
 * The check stops after `timeoutMs`, {@link checkTimeoutMs} unless given.
 * Never throws: every outcome is a {@link BackendCheck}.
 */
export async function checkBackend(
  plugin: Plugin,
  deps: Pick<PluginContext, 'exec' | 'signal'>,
  store: PolicyStore,
  timeoutMs: number = checkTimeoutMs(plugin),
): Promise<BackendCheck> {
  try {
    const { statuses } = await listPackages(
      plugin,
      { ...deps, log: SILENT },
      async () => store,
      { showAll: true },
      { timeoutMs },
    );
    const { skipped, pinnedBlocked } = selectionOf(plugin, statuses, store);
    const held = new Map<PackageStatus['ref'], 'pinned' | 'skipped'>();
    for (const { ref } of skipped) held.set(ref, 'skipped');
    for (const { ref } of pinnedBlocked) held.set(ref, 'pinned');
    return {
      state: 'loaded',
      statuses: statuses.map((status) => {
        const reason = held.get(status.ref);
        return reason && status.updateStatus === 'outdated' ? { ...status, held: reason } : status;
      }),
    };
  } catch (err) {
    if (err instanceof ProbeTimeoutError) {
      // No backend message to relay: the time limit is the whole story.
      const reason = `The ${plugin.manifest.id} check took longer than ${seconds(timeoutMs)}.`;
      return { state: 'timed-out', reason };
    }
    const state = err instanceof ErrPluginUnavailable ? 'unavailable' : 'failed';
    const reason = problemText(plugin, err, (cmd) => deps.exec.onPath(cmd));
    return { state, reason, detail: errorMessage(err) };
  }
}
