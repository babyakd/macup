/**
 * The end-of-run report for an install or update: which package ended up
 * where, the exit code that follows, and the text and JSON renders.
 *
 * Classification is host-side reconciliation against `list()` snapshots, the
 * rule ADR 0038 (rule 3) set for `bundle install` and #158 carries to ordinary
 * install and update, so it is the same whichever plugin ran. Install compares
 * a before and an after snapshot, because an after-only snapshot cannot tell
 * `installed` from `already-present`. Update reads only the after snapshot: an
 * already-current package never reaches `update()`, so there is no
 * already-present case. Where a snapshot has evidence it is the verdict; where
 * it has none, the backend's own exit decides: a clean batch is trusted and a
 * ref caught in a thrown batch is failed, with the per-ref message from
 * `ErrMutateFailed` attached as detail.
 *
 * A dry run (ADR 0056) builds the same report with no snapshot to read: every
 * ref it would have attempted is `planned`, and one whose call threw anyway
 * is `failed` with that detail.
 *
 * An update holds back a package whose app is open before the batch (ADR
 * 0073), so the caller hands those in apart from the runs, and each is
 * `deferred` with the reason, dry run or not.
 *
 * `undo --run` (ADR 0078) reports through the same shape and renderers in
 * its own mode. It classifies its packages itself, since a rollback is
 * judged against the version the run record holds rather than against
 * currency, and hands the entries to {@link buildUndoReport}.
 *
 * The bundle back-out (ADR 0039, ADR 0082 decision 2) reports in a mode of
 * its own, `uninstall`, the same way: `bundles/backout.ts` classifies and
 * hands its entries to {@link buildUninstallReport}. A bundle install
 * classifies by package identity (ADR 0074) and hands its entries to
 * {@link buildInstallReport}, and its rows carry the bundle's `pin` column
 * (ADR 0057), which an ordinary report leaves unset.
 *
 * Pure: no ExecRunner, no plugin calls. The caller takes the snapshots and
 * hands them in, which is what lets the unit tests drive every outcome
 * combination from canned data.
 *
 * @module
 */

import { useColor } from '../runtime';
import * as log from '../ui/log';
import type { Role } from '../ui/theme';
import { type UserMutateVerb, failureForRef, refKey } from './operations';
import {
  DISABLED_REASON,
  type DeferredPackage,
  type DisabledPlugin,
  type DryRanPlugin,
  type FailedPlugin,
  type PluginRun,
  type RanPlugin,
  type UnavailablePlugin,
} from './plugin-run';
import type { Withheld } from './run';
import type { PackageRef, PackageStatus } from './types';

/** Which verb the report describes: the report's `mode` field is the verb that ran (`plugins/operations.ts`). */
export type MutationMode = UserMutateVerb;

/** Install outcome, as `CONTEXT.md` defines it. */
export type InstallOutcome =
  | 'installed'
  | 'already-present'
  | 'failed'
  | 'unavailable'
  | 'planned'
  | 'disabled';

/** Update outcome, as `CONTEXT.md` defines it. */
export type UpdateOutcome =
  | 'updated'
  | 'failed'
  | 'unavailable'
  | 'planned'
  | 'deferred'
  | 'disabled';

/**
 * Undo outcome, as `CONTEXT.md` defines it: what `undo --run` did with one
 * package from the run record (ADR 0078).
 */
export type UndoOutcome = 'reverted' | 'not-reverted' | 'failed' | 'unavailable' | 'planned';

/**
 * Back-out outcome, as `CONTEXT.md` defines it: what `bundle uninstall` did
 * with one package the bundle resolves to (ADR 0082 decision 2).
 */
export type UninstallOutcome =
  | 'removed'
  | 'kept'
  | 'failed'
  | 'unavailable'
  | 'planned'
  | 'disabled';

/** Every outcome any report can carry. */
export type PackageOutcome = InstallOutcome | UpdateOutcome | UndoOutcome | UninstallOutcome;

/** One package's verdict, with the backend's own words when it failed. */
export interface PackageOutcomeEntry<O extends PackageOutcome = PackageOutcome> {
  readonly pluginId: string;
  readonly ref: PackageRef;
  readonly outcome: O;
  /**
   * Why: on a `failed` entry, the bounded per-ref message the run recorded
   * (from `ErrMutateFailed`, or a bare Error the command loop bounded); on a
   * `deferred` entry, {@link DEFERRED_REASON}. On a back-out entry, why it
   * was kept or why it is residue. Absent on every other outcome.
   */
  readonly detail?: string;
  /** A bundle report's pin column: the version ceiling the bundle sets (ADR 0057). Unset elsewhere. */
  readonly pin?: string;
}

/**
 * One plugin's line in the report: ran, unavailable and why, or failed and
 * why. Kept apart from the package entries so a plugin whose refs could not
 * even be selected is still reported rather than omitted (ADR 0038 rule 4).
 */
export interface PluginSummary {
  readonly pluginId: string;
  readonly status: 'ran' | 'unavailable' | 'failed' | 'disabled';
  readonly reason?: string;
}

/** An install report: only install outcomes can appear in it. */
export interface InstallReport {
  readonly mode: 'install';
  /** True when the run mutated nothing (ADR 0056); present on every report. */
  readonly dryRun: boolean;
  readonly plugins: readonly PluginSummary[];
  readonly packages: readonly PackageOutcomeEntry<InstallOutcome>[];
  readonly summary: Readonly<Record<InstallOutcome, number>>;
}

/** An update report: only update outcomes can appear in it. */
export interface UpdateReport {
  readonly mode: 'update';
  /** True when the run mutated nothing (ADR 0056); present on every report. */
  readonly dryRun: boolean;
  readonly plugins: readonly PluginSummary[];
  readonly packages: readonly PackageOutcomeEntry<UpdateOutcome>[];
  readonly summary: Readonly<Record<UpdateOutcome, number>>;
}

/** An `undo --run` report: only undo outcomes can appear in it (ADR 0078). */
export interface UndoReport {
  readonly mode: 'undo';
  /** True when the run mutated nothing (ADR 0056); present on every report. */
  readonly dryRun: boolean;
  readonly plugins: readonly PluginSummary[];
  readonly packages: readonly PackageOutcomeEntry<UndoOutcome>[];
  readonly summary: Readonly<Record<UndoOutcome, number>>;
}

/** A bundle back-out report: only back-out outcomes can appear in it (ADR 0082 decision 2). */
export interface UninstallReport {
  readonly mode: 'uninstall';
  /** True when the run mutated nothing (ADR 0056); present on every report. */
  readonly dryRun: boolean;
  readonly plugins: readonly PluginSummary[];
  readonly packages: readonly PackageOutcomeEntry<UninstallOutcome>[];
  readonly summary: Readonly<Record<UninstallOutcome, number>>;
}

/** The whole report, shared by the exit-code predicate and both renderers so they cannot diverge. */
export type MutationReport = InstallReport | UpdateReport | UndoReport | UninstallReport;

function indexSnapshot(snapshot: readonly PackageStatus[]): ReadonlyMap<string, PackageStatus> {
  return new Map(snapshot.map((s) => [refKey(s.ref), s]));
}

// brew's `list()` enumerates only what is installed, so a ref absent from the
// snapshot is as good as `installed: false`.
function isInstalledIn(index: ReadonlyMap<string, PackageStatus>, ref: PackageRef): boolean {
  return index.get(refKey(ref))?.installed === true;
}

// The backend's message only explains a failure; it is kept off the entry
// entirely when absent so the JSON render carries no `detail: undefined` noise.
function entry<O extends PackageOutcome>(
  run: RanPlugin | DryRanPlugin,
  ref: PackageRef,
  outcome: O,
): PackageOutcomeEntry<O> {
  const failure = outcome === 'failed' ? failureForRef(run.failures, ref) : undefined;
  return failure
    ? { pluginId: run.pluginId, ref, outcome, detail: failure.message }
    : { pluginId: run.pluginId, ref, outcome };
}

// A package on disk after the batch is installed whatever the exit code said.
// One on disk in neither snapshot gets ADR 0038 rule 3: a self-updater's
// `list()` never shows an applied update as installed (`softwareupdate` drops
// it from the pending list), so absence is not evidence, and the backend's
// own exit decides: trusted when clean, failed when it named the ref.
function classifyInstall(run: RanPlugin): PackageOutcomeEntry<InstallOutcome>[] {
  const before = indexSnapshot(run.before);
  const after = indexSnapshot(run.after);
  return run.refs.map((ref) => {
    const outcome: InstallOutcome = isInstalledIn(before, ref)
      ? 'already-present'
      : isInstalledIn(after, ref) || failureForRef(run.failures, ref) === undefined
        ? 'installed'
        : 'failed';
    return entry(run, ref, outcome);
  });
}

// Every ref here was outdated going in, so the after snapshot answers one
// question: is it still behind? Still `outdated` is a failure. `current`, or
// gone from the listing (a system update that applied no longer appears in
// `softwareupdate --list`), is updated. `unknown` is the one status with no
// answer (ADR 0036), so there the backend's exit decides, as for install.
function classifyUpdate(run: RanPlugin): PackageOutcomeEntry<UpdateOutcome>[] {
  const after = indexSnapshot(run.after);
  return run.refs.map((ref) => {
    const status = after.get(refKey(ref))?.updateStatus;
    const failed =
      status === 'outdated' ||
      (status === 'unknown' && failureForRef(run.failures, ref) !== undefined);
    return entry(run, ref, failed ? 'failed' : 'updated');
  });
}

// Nothing changed, so there is nothing to reconcile: a ref is what the run
// would have done, unless its call threw anyway.
function classifyDry(run: DryRanPlugin): PackageOutcomeEntry<'planned' | 'failed'>[] {
  return run.refs.map((ref) =>
    entry(run, ref, failureForRef(run.failures, ref) ? 'failed' : 'planned'),
  );
}

function unavailableEntries(run: UnavailablePlugin): PackageOutcomeEntry<'unavailable'>[] {
  return run.refs.map((ref) => ({ pluginId: run.pluginId, ref, outcome: 'unavailable' }));
}

function disabledEntries(run: DisabledPlugin): PackageOutcomeEntry<'disabled'>[] {
  return run.refs.map((ref) => ({ pluginId: run.pluginId, ref, outcome: 'disabled' }));
}

/**
 * The one human line a run says for a disabled plugin in place of a row per
 * package (ADR 0099).
 */
export function disabledLine(pluginId: string, packages: number): string {
  const noun = packages === 1 ? 'package' : 'packages';
  return `skipping ${packages} ${noun} in ${pluginId}: ${DISABLED_REASON}`;
}

// The backend's own words for a ref where it said any; the plugin's one
// reason for the rest, since the failure as a whole is all that is known.
function failedEntries(run: FailedPlugin): PackageOutcomeEntry<'failed'>[] {
  return run.refs.map((ref) => ({
    pluginId: run.pluginId,
    ref,
    outcome: 'failed',
    detail: failureForRef(run.failures, ref)?.message ?? run.reason,
  }));
}

function summarizePlugin(run: PluginRun): PluginSummary {
  return run.kind === 'ran' || run.kind === 'dry-ran'
    ? { pluginId: run.pluginId, status: 'ran' }
    : { pluginId: run.pluginId, status: run.kind, reason: run.reason };
}

// Both modes share the dry and the two never-ran cases; only the ran
// classifier differs.
function entriesFor<O extends InstallOutcome | UpdateOutcome>(
  run: PluginRun,
  classify: (r: RanPlugin) => PackageOutcomeEntry<O>[],
): PackageOutcomeEntry<O | 'failed' | 'unavailable' | 'planned' | 'disabled'>[] {
  switch (run.kind) {
    case 'ran':
      return classify(run);
    case 'dry-ran':
      return classifyDry(run);
    case 'unavailable':
      return unavailableEntries(run);
    case 'failed':
      return failedEntries(run);
    case 'disabled':
      return disabledEntries(run);
  }
}

/** The reason every `deferred` entry carries, in the text and the JSON alike. */
export const DEFERRED_REASON = 'app is open';

/**
 * A backend's withheld buckets (ADR 0034) as the lines a surface says before
 * the run, one per bucket that holds anything. Unenforceable pins still
 * upgrade (ADR 0023 stays permissive), but the run says so first instead of
 * applying them silently. Each line starts with `prefix`, the backend's
 * `<id>: ` on a surface that says several backends.
 */
export function withheldLines(withheld: Withheld, prefix = ''): string[] {
  const pinned = (rows: readonly PackageStatus[]) =>
    rows.map((s) => `${s.ref.name}@${s.pinnedAt}`).join(', ');
  const lines: string[] = [];
  if (withheld.pinnedBlocked.length > 0) {
    lines.push(`Pinned (skipping): ${pinned(withheld.pinnedBlocked)}`);
  }
  if (withheld.pinUnenforceable.length > 0) {
    lines.push(`Pin not enforceable (upgrading anyway): ${pinned(withheld.pinUnenforceable)}`);
  }
  if (withheld.skipped.length > 0) {
    lines.push(`Skipped: ${withheld.skipped.map((s) => s.ref.name).join(', ')}`);
  }
  return lines.map((line) => `${prefix}${line}`);
}

/** How {@link buildMutationReport} describes the run beyond its plugins. */
export interface BuildOptions {
  /** The run mutated nothing (ADR 0056). Sets the report's `dryRun`; false by default. */
  readonly dryRun?: boolean;
  /**
   * The packages an update held back because their app is open, none of
   * them in any run's refs. Each is `deferred`, after the runs' entries.
   * Update only: an install defers nothing, so an install report ignores it.
   */
  readonly deferred?: readonly DeferredPackage[];
}

function count<O extends PackageOutcome>(
  packages: readonly PackageOutcomeEntry<O>[],
  zero: Record<O, number>,
): Readonly<Record<O, number>> {
  const summary = { ...zero };
  for (const p of packages) summary[p.outcome] += 1;
  return summary;
}

/**
 * Classify every requested package of the run from the snapshots and assemble
 * the report. Install splits `already-present` (installed before the batch)
 * from `installed` (installed only after, or in neither snapshot after a
 * clean batch) and calls a ref the backend named `failed`. Update calls a
 * package still `outdated` afterwards `failed` and the rest `updated`. A
 * plugin that never ran contributes an `unavailable` entry per ref it would
 * have acted on, and its own line in `plugins` either way. A dry run hands in
 * {@link DryRanPlugin}s, whose refs are `planned`, and sets `dryRun`.
 */
export function buildMutationReport(
  mode: MutationMode,
  runs: readonly PluginRun[],
  opts: BuildOptions = {},
): MutationReport {
  const dryRun = opts.dryRun ?? false;
  const plugins = runs.map(summarizePlugin);
  if (mode === 'install') {
    const packages = runs.flatMap((r) => entriesFor(r, classifyInstall));
    const zero = {
      installed: 0,
      'already-present': 0,
      failed: 0,
      unavailable: 0,
      planned: 0,
      disabled: 0,
    };
    return { mode, dryRun, plugins, packages, summary: count(packages, zero) };
  }
  const deferred = (opts.deferred ?? []).map(
    ({ pluginId, ref }): PackageOutcomeEntry<'deferred'> => ({
      pluginId,
      ref,
      outcome: 'deferred',
      detail: DEFERRED_REASON,
    }),
  );
  const packages = [...runs.flatMap((r) => entriesFor(r, classifyUpdate)), ...deferred];
  const zero = { updated: 0, failed: 0, unavailable: 0, planned: 0, deferred: 0, disabled: 0 };
  return { mode, dryRun, plugins, packages, summary: count(packages, zero) };
}

/**
 * The report for `undo --run`, from entries the caller classified: one per
 * package in the run record, and one summary per plugin it names.
 */
export function buildUndoReport(
  plugins: readonly PluginSummary[],
  packages: readonly PackageOutcomeEntry<UndoOutcome>[],
  opts: Pick<BuildOptions, 'dryRun'> = {},
): UndoReport {
  const zero = { reverted: 0, 'not-reverted': 0, failed: 0, unavailable: 0, planned: 0 };
  return {
    mode: 'undo',
    dryRun: opts.dryRun ?? false,
    plugins,
    packages,
    summary: count(packages, zero),
  };
}

/**
 * An install report from entries the caller classified: the bundle install,
 * which matches its snapshots by package identity (ADR 0074) rather than by
 * the text of the name.
 */
export function buildInstallReport(
  plugins: readonly PluginSummary[],
  packages: readonly PackageOutcomeEntry<InstallOutcome>[],
  opts: Pick<BuildOptions, 'dryRun'> = {},
): InstallReport {
  const zero = {
    installed: 0,
    'already-present': 0,
    failed: 0,
    unavailable: 0,
    planned: 0,
    disabled: 0,
  };
  return {
    mode: 'install',
    dryRun: opts.dryRun ?? false,
    plugins,
    packages,
    summary: count(packages, zero),
  };
}

/** The report for a bundle back-out, from entries the caller classified (ADR 0082 decision 2). */
export function buildUninstallReport(
  plugins: readonly PluginSummary[],
  packages: readonly PackageOutcomeEntry<UninstallOutcome>[],
  opts: Pick<BuildOptions, 'dryRun'> = {},
): UninstallReport {
  const zero = { removed: 0, kept: 0, failed: 0, unavailable: 0, planned: 0, disabled: 0 };
  return {
    mode: 'uninstall',
    dryRun: opts.dryRun ?? false,
    plugins,
    packages,
    summary: count(packages, zero),
  };
}

function failedPlugins(report: MutationReport): number {
  return report.plugins.filter((p) => p.status === 'failed').length;
}

/**
 * The exit code ADR 0052 rule 4 sets, which owns the rule: non-zero when a
 * package `failed` or a backend `failed` as a whole, at whichever step it
 * failed. `unavailable`, `planned` and `deferred` alone never force it, dry
 * run or not (ADR 0056, ADR 0077). A bundle's named targets are held to the stricter rule, in
 * ADR 0038, not here. An undo report is held to the stricter rule ADR 0078
 * sets: any package not put back, or unavailable, is non-zero too. A back-out
 * report is non-zero when a package `failed`, is `unavailable` or stays under
 * a `disabled` plugin (ADR 0099), and a `kept` package never forces it,
 * because a keep is the rule working (ADR 0039, ADR 0082 decision 2).
 * Elsewhere `disabled` never forces it: it is the person's own choice.
 */
export function exitCodeFor(report: MutationReport): 0 | 1 {
  if (report.mode === 'uninstall') {
    const { summary } = report;
    const stays = summary.failed + summary.unavailable + summary.disabled;
    return stays > 0 || failedPlugins(report) > 0 ? 1 : 0;
  }
  if (report.mode === 'undo') {
    // An undo is asked to put every package back, so one left where the run
    // put it, for whatever reason, is a shortfall (ADR 0078).
    const { summary } = report;
    const left = summary['not-reverted'] + summary.failed + summary.unavailable;
    return left > 0 || failedPlugins(report) > 0 ? 1 : 0;
  }
  return report.summary.failed > 0 || failedPlugins(report) > 0 ? 1 : 0;
}

/** Rendering choices for the text report. */
export interface RenderOptions {
  /** Wrap glyphs and outcome words in ANSI. Off by default so a piped report stays plain. */
  color?: boolean;
  /**
   * Whether a plugin's rows show the ref's kind as a suffix, `raycast (cask)`:
   * true for a plugin with subtypes, where a formula and a cask can share a
   * name (ADR 0035, ADR 0057). No suffix when absent.
   */
  kindSuffix?: (pluginId: string) => boolean;
}

// Summary order: what this run achieved, or would have, first, then what it
// did not. Only a dry run has `planned`, and it has nothing achieved.
const OUTCOME_ORDER: Readonly<Record<MutationReport['mode'], readonly PackageOutcome[]>> = {
  install: ['planned', 'installed', 'already-present', 'failed', 'unavailable', 'disabled'],
  update: ['planned', 'updated', 'deferred', 'failed', 'unavailable', 'disabled'],
  undo: ['planned', 'reverted', 'not-reverted', 'failed', 'unavailable'],
  uninstall: ['planned', 'removed', 'kept', 'failed', 'unavailable', 'disabled'],
};

interface OutcomeStyle {
  /** The prose form: the JSON keeps `already-present`, the user reads "already installed". */
  readonly word: string;
  readonly glyph: string;
  readonly tone: Role;
}

const STYLE: Readonly<Record<PackageOutcome, OutcomeStyle>> = {
  installed: { word: 'installed', glyph: log.GLYPHS.success, tone: 'good' },
  updated: { word: 'updated', glyph: log.GLYPHS.success, tone: 'good' },
  'already-present': { word: 'already installed', glyph: log.GLYPHS.bullet, tone: 'muted' },
  failed: { word: 'failed', glyph: log.GLYPHS.error, tone: 'bad' },
  unavailable: { word: 'unavailable', glyph: log.GLYPHS.question, tone: 'muted' },
  planned: { word: 'planned', glyph: log.GLYPHS.info, tone: 'info' },
  deferred: { word: 'deferred', glyph: log.GLYPHS.warning, tone: 'warning' },
  reverted: { word: 'reverted', glyph: log.GLYPHS.success, tone: 'good' },
  'not-reverted': { word: 'not reverted', glyph: log.GLYPHS.warning, tone: 'warning' },
  removed: { word: 'removed', glyph: log.GLYPHS.success, tone: 'good' },
  kept: { word: 'kept', glyph: log.GLYPHS.bullet, tone: 'muted' },
  disabled: { word: 'disabled', glyph: log.GLYPHS.bullet, tone: 'muted' },
};

/**
 * What {@link renderTable} draws: rows, plugin lines and a totals line,
 * whichever reports the rows came from. `bundle update` joins its place and
 * upgrade reports into one (ADR 0082 decision 12).
 */
export interface ReportTable {
  readonly dryRun: boolean;
  readonly plugins: readonly PluginSummary[];
  readonly packages: readonly PackageOutcomeEntry[];
  /** The order the totals line names the outcomes in. */
  readonly order: readonly PackageOutcome[];
  /** The verb an empty table names: `Nothing to <verb>.` */
  readonly verb: string;
}

// A bundle row's dimmed column: the pin as a ceiling (ADR 0057).
function pinCell(p: PackageOutcomeEntry): string {
  return p.pin === undefined ? '' : `${log.GLYPHS.ceiling} ${p.pin}`;
}

/**
 * One line of the human report, as {@link reportRows} gives it. `detail` marks
 * a line under a package's row, a backend's message or a kept package's
 * reason, so a reader that styles those lines need not find them by their
 * indent.
 */
export interface ReportRow {
  /** The line as {@link renderTable} prints it. */
  readonly text: string;
  /** Whether the line is the message under the row above it. */
  readonly detail: boolean;
}

/**
 * The rows, plugin lines and totals of {@link renderText}, over any set of
 * entries. When a row has a pin, the rows get the dimmed pin column after
 * their outcome. Rows with none, as in every ordinary report, render as they
 * always have.
 */
export function renderTable(table: ReportTable, opts: RenderOptions = {}): string {
  return reportRows(table, opts)
    .map((row) => row.text)
    .join('\n');
}

/** {@link renderTable}'s lines, each marked whether it is a detail line. */
export function reportRows(table: ReportTable, opts: RenderOptions = {}): ReportRow[] {
  const painter = log.paint(opts.color ?? false);
  const { muted } = painter;
  const paint = (outcome: PackageOutcome, text: string) => painter[STYLE[outcome].tone](text);
  const label = (p: PackageOutcomeEntry) =>
    opts.kindSuffix?.(p.pluginId) === true ? `${p.ref.name} (${p.ref.kind})` : p.ref.name;

  const idPad = Math.max(
    0,
    ...table.plugins.map((p) => p.pluginId.length),
    ...table.packages.map((p) => p.pluginId.length),
  );
  const namePad = Math.max(0, ...table.packages.map((p) => label(p).length));
  const cells = table.packages.map(pinCell);
  const wordPad = Math.max(0, ...table.packages.map((p) => STYLE[p.outcome].word.length));
  const pinPad = Math.max(0, ...cells.map((pin) => pin.length));

  const rows: ReportRow[] = [];
  // One row per printed line: a plugin's reason may span lines, and a reader
  // that draws rows must not get a newline inside one.
  const line = (text: string): void => {
    for (const part of text.split('\n')) rows.push({ text: part, detail: false });
  };
  for (const [i, p] of table.packages.entries()) {
    // A disabled plugin's packages read as its one line below (ADR 0099).
    if (p.outcome === 'disabled') continue;
    const style = STYLE[p.outcome];
    const id = p.pluginId.padEnd(idPad);
    const name = label(p).padEnd(namePad);
    let row = `  ${paint(p.outcome, style.glyph)} ${id}  ${name}  ${paint(p.outcome, style.word)}`;
    if (pinPad > 0) {
      const pin = cells[i] ?? '';
      const gap = ' '.repeat(wordPad - style.word.length);
      if (pin !== '') row += `${gap}${muted(`  ${pin}`)}`;
    }
    if (p.outcome === 'unavailable') {
      const plugin = table.plugins.find((entry) => entry.pluginId === p.pluginId);
      if (plugin?.status === 'unavailable') row += `: ${plugin.reason}`;
    }
    line(row);
    if (p.detail) {
      for (const text of p.detail.split('\n')) {
        rows.push({ text: `    ${muted(`${log.GLYPHS.arrow} ${text}`)}`, detail: true });
      }
    }
  }
  // A plugin-level line reads in the same tone as a package with that
  // outcome, so a failed backend is as loud as a failed package.
  for (const plugin of table.plugins) {
    if (plugin.status === 'ran') continue;
    const style = STYLE[plugin.status];
    if (plugin.status === 'disabled') {
      // Every package of the plugin, whatever its outcome: `undo --run` gives
      // them `not-reverted`, and the line must still count them.
      const n = table.packages.filter((p) => p.pluginId === plugin.pluginId).length;
      line(`  ${paint('disabled', style.glyph)} ${muted(disabledLine(plugin.pluginId, n))}`);
      continue;
    }
    const id = plugin.pluginId.padEnd(idPad);
    line(
      `  ${paint(plugin.status, style.glyph)} ${id}  ${paint(plugin.status, `${style.word}: ${plugin.reason ?? 'unknown'}`)}`,
    );
  }

  if (rows.length > 0) line('');
  const backendsFailed = table.plugins.filter((p) => p.status === 'failed').length;
  if (table.packages.length === 0 && backendsFailed === 0) {
    const { verb } = table;
    line(`  ${muted(table.dryRun ? `Dry run: nothing to ${verb}.` : `Nothing to ${verb}.`)}`);
    return rows;
  }
  const counts = new Map<PackageOutcome, number>();
  for (const p of table.packages) counts.set(p.outcome, (counts.get(p.outcome) ?? 0) + 1);
  const parts = table.order
    .filter((o) => (counts.get(o) ?? 0) > 0)
    .map((o) => paint(o, `${counts.get(o)} ${STYLE[o].word}`));
  if (backendsFailed > 0) {
    parts.push(
      paint('failed', `${backendsFailed} ${backendsFailed === 1 ? 'plugin' : 'plugins'} failed`),
    );
  }
  line(`  ${table.dryRun ? 'Dry run: ' : ''}${parts.join(', ')}`);
  return rows;
}

/**
 * How an outcome reads to a person, in lower case for the middle of a line:
 * `already-present` reads "already installed". `--json` keeps the enum value.
 */
export function outcomeWord(outcome: PackageOutcome): string {
  return STYLE[outcome].word;
}

/**
 * The human report. One line per package, the backend's message dimmed under
 * a failure, one line per plugin that never ran (unavailable, or failed as a
 * whole), then the totals, with failed backends counted after the packages:
 *
 *     ✔ brew  jq       installed
 *     • brew  ripgrep  already installed
 *     ✖ brew  fd       failed
 *       → Error: fd: no bottle available
 *     ? pnpm  turbo    unavailable
 *     ? pnpm  unavailable: pnpm not on PATH
 *     ✖ npm   failed: npm registry down
 *
 *     1 installed, 1 already installed, 1 failed, 1 unavailable, 1 plugin failed
 *
 * A dry run's totals line opens with `Dry run:`, so its table of `planned`
 * rows cannot be read as a wet one. A bundle report's rows carry the pin and
 * parent columns (ADR 0057).
 */
export function renderText(report: MutationReport, opts: RenderOptions = {}): string {
  return renderTable(reportTable(report), opts);
}

/** {@link renderText}'s lines, each marked whether it is a detail line. */
export function renderRows(report: MutationReport, opts: RenderOptions = {}): ReportRow[] {
  return reportRows(reportTable(report), opts);
}

function reportTable(report: MutationReport): ReportTable {
  return {
    dryRun: report.dryRun,
    plugins: report.plugins,
    packages: report.packages,
    order: OUTCOME_ORDER[report.mode],
    verb: report.mode,
  };
}

/**
 * The end of every install and update run, single-plugin and `all` alike:
 * the report as the JSON document under `--json`, plain and uniform across
 * environments so a script can parse it back, otherwise a blank line and the
 * text report, then the exit code. A clean report writes no code, so a
 * non-zero one an earlier step set stands.
 */
export function printMutationReport(report: MutationReport): void {
  if (log.isJsonOutput()) {
    log.printDocument(report);
  } else {
    log.print('');
    log.print(renderText(report, { color: useColor() }));
  }
  if (exitCodeFor(report) === 1) process.exitCode = 1;
}
