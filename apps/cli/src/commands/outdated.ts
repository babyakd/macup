/**
 * `macup outdated`: one pane covering every available backend.
 *
 * A backend that cannot answer is reported as such rather than omitted, so an
 * empty section and a broken probe never look the same (ADR 0036). That holds
 * for one the applist names and the PATH filter dropped (#401), too.
 *
 * A package `update` would hold back, skipped or pinned below its newest
 * version, does not count as outdated. The report lists it apart with its
 * reason, by the one rule `update` uses (`selectionOf`), and a backend
 * `skip.all` names is left out unprobed (#731, ADR 0030, ADR 0037).
 *
 * @module
 */

import { defineCommand } from 'citty';
import { nounCommandDef } from '../cli/surface';
import type { CliDeps } from '../cli/types';
import { ConfigStore } from '../config/store';
import { type PolicyLookup, selectionOf, skippedFromAll } from '../plugins/operations';
import { probe } from '../plugins/probe';
import { type DroppedBackend, droppedByPath } from '../plugins/registry';
import type { PackageChanges, PackageStatus, Plugin, PluginContext } from '../plugins/types';
import * as log from '../ui/log';
import { printDisabledNotice } from './disabled-notice';
import { notifyIfAsked, outdatedNotificationText } from './notify';
import { withSpinner } from './spinner';
import { openTracked } from './tracked';

/**
 * One outdated package in the report. Under `--changes` it also carries where
 * to read what changed, when the plugin knew (#12); otherwise it is the
 * plugin's `PackageStatus` unchanged, so no field is renamed.
 */
export interface OutdatedEntry extends PackageStatus {
  /** The page to read: a releases page, a homepage, or a repository. */
  changesUrl?: string;
  /** The backend's description of the update when it has no page, such as a `softwareupdate` title (ADR 0083). */
  changesTitle?: string;
}

/** Why `update` holds an outdated package back: a skip, or a pin under its newest version. */
export type HeldBackReason = 'skipped' | 'pinned';

/** One outdated package that `update` holds back. A pinned one carries its ceiling as `pinnedAt`. */
export interface HeldBackEntry extends PackageStatus {
  reason: HeldBackReason;
}

/** One backend's contribution to the cross-plugin report, including why it could not answer. */
export interface OutdatedPluginSummary {
  pluginId: string;
  displayName: string;
  /** False when the plugin's `check()` threw — we couldn't even ask — or `skip.all` names it. */
  available: boolean;
  /** True when `skip.all` leaves the backend out, so it was never asked (ADR 0037). */
  excluded?: boolean;
  /** Short reason string when `available` is false. */
  reason?: string;
  /**
   * True when `available` is false for an UNEXPECTED reason — the plugin's
   * check/list threw something other than `ErrPluginUnavailable`. A benign
   * missing backend (`ErrPluginUnavailable`) leaves this false; a real
   * failure to determine state sets it, so callers like `macup check` can
   * refuse to report a clean bill of health they couldn't actually verify.
   */
  checkFailed: boolean;
  /** Outdated packages `update` would upgrade (empty when up-to-date). */
  outdated: readonly OutdatedEntry[];
  /** Outdated packages `update` holds back, skips first, then pins. Never counted as outdated. */
  heldBack: readonly HeldBackEntry[];
  /**
   * Packages whose currency the backend couldn't determine (updateStatus
   * 'unknown', e.g. App Store apps mas can't see). Surfaced so `check` won't
   * report a clean bill of health it couldn't actually verify (ADR 0036).
   */
  uncheckable: readonly PackageStatus[];
}

/** The whole `macup outdated` result, shared by the text and JSON renderers. */
export interface OutdatedReport {
  /** Sum of `outdated.length` across all available plugins. */
  totalOutdated: number;
  /** Sum of `uncheckable.length` across all available plugins. */
  totalUncheckable: number;
  /** Sum of `heldBack.length` across all available plugins. */
  totalHeldBack: number;
  /** One row per plugin in registry order. */
  plugins: readonly OutdatedPluginSummary[];
}

/** Progress callbacks, so the spinner can name the backend currently being queried. */
export interface OutdatedProgress {
  readonly pluginId: string;
  readonly displayName: string;
  /** Total plugins being queried. */
  readonly total: number;
  /** 1-based count of plugins that have settled (success or failure) so far. */
  readonly completed: number;
}

/** @see the report builder these drive. */
export interface OutdatedReportDeps {
  readonly plugins: readonly Plugin[];
  /**
   * Factory rather than a single context: each plugin gets its own so an
   * abort on one (e.g. via the spinner) doesn't propagate to siblings.
   */
  readonly makeCtx: () => PluginContext;
  /**
   * Optional progress hook fired once per plugin as its check+list settles.
   * Used by the CLI to drive a spinner; tests can omit it.
   */
  readonly onProgress?: (event: OutdatedProgress) => void;
  /**
   * `--changes`: ask each plugin that has the optional `changes` lookup where
   * to read what changed for its outdated packages. Off, no lookup runs, so
   * the report costs no extra subprocess (#12).
   */
  readonly changes?: boolean;
  /**
   * Backends the applist names that the PATH filter dropped (#401). Each gets
   * an unavailable row after the registry's, a benign one, so `checkFailed`
   * stays false.
   */
  readonly dropped?: readonly DroppedBackend[];
  /**
   * The applist's pins and skips, `skip.all` included. Absent, nothing is
   * held back, as with no applist.
   */
  readonly policy?: PolicyLookup;
}

/** The reason an excluded backend's row gives, as `all update` says it. */
const EXCLUDED_REASON = 'excluded (skip.all)';

// A backend that gave no listing: never asked, or asked and unable to answer.
function unanswered(
  backend: Pick<OutdatedPluginSummary, 'pluginId' | 'displayName' | 'reason' | 'checkFailed'>,
): OutdatedPluginSummary {
  return { ...backend, available: false, outdated: [], heldBack: [], uncheckable: [] };
}

const NO_POLICY: PolicyLookup = {
  selectionFor: () => ({ pinned: new Map(), skipped: new Set() }),
};

// The probed listing split as `update` splits it: what it would upgrade, what
// it holds back and why, and what it cannot check. A skipped package is never
// uncheckable, since skip wins over everything (`CONTEXT.md`).
function splitListing(
  plugin: Plugin,
  statuses: readonly PackageStatus[],
  policy: PolicyLookup,
): Pick<OutdatedPluginSummary, 'heldBack' | 'uncheckable'> & { outdated: PackageStatus[] } {
  const { upgradable, pinUnenforceable, pinnedBlocked, skipped, uncheckable } = selectionOf(
    plugin,
    statuses,
    policy,
  );
  return {
    // Every row the backend reports outdated, installed or not: a pending
    // system update is listed `installed: false` (#401). An unenforceable pin
    // still upgrades, so it still counts (ADR 0034).
    outdated: [...upgradable, ...pinUnenforceable],
    heldBack: [
      ...skipped
        .filter((s) => s.updateStatus === 'outdated')
        .map((s): HeldBackEntry => ({ ...s, reason: 'skipped' })),
      ...pinnedBlocked.map((s): HeldBackEntry => ({ ...s, reason: 'pinned' })),
    ],
    uncheckable: uncheckable.filter((s) => s.installed),
  };
}

// Attach each plugin's answer to its rows. A lookup that throws leaves every
// row without a link and the report intact: links are an aid, and a registry
// that is down must not fail `outdated` (#12).
async function withChanges(
  plugin: Plugin,
  ctx: PluginContext,
  outdated: readonly PackageStatus[],
): Promise<OutdatedEntry[]> {
  if (!plugin.changes || outdated.length === 0) return [...outdated];
  let answers: ReadonlyArray<PackageChanges | undefined> = [];
  try {
    answers = await plugin.changes(
      ctx,
      outdated.map((s) => s.ref),
    );
  } catch (err) {
    ctx.log.debug(`${plugin.manifest.id} changes lookup failed: ${String(err)}`);
  }
  return outdated.map((s, i) => {
    const { url, title } = answers[i] ?? {};
    return {
      ...s,
      ...(url === undefined ? {} : { changesUrl: url }),
      ...(title === undefined ? {} : { changesTitle: title }),
    };
  });
}

/**
 * Run `list({})` against every plugin in parallel and split the result into
 * outdated and uncheckable, isolating per-plugin failures so one missing
 * binary doesn't kill the whole report. Listing fully (not `onlyOutdated`) is
 * what lets `check` see uncheckable packages, which `onlyOutdated` filters out.
 * `deps.plugins` is expected to be real backends only — the composite `all`
 * is a host surface, not a plugin (ADR 0033, ADR 0053), so it is never in
 * that list and this no longer needs to filter it out itself.
 */
export async function buildOutdatedReport(deps: OutdatedReportDeps): Promise<OutdatedReport> {
  const policy = deps.policy ?? NO_POLICY;
  const excluded = skippedFromAll(policy);
  const total = deps.plugins.filter((p) => !excluded.has(p.manifest.id)).length;
  let completed = 0;

  const summaries = await Promise.all(
    deps.plugins.map(async (plugin): Promise<OutdatedPluginSummary> => {
      const { id, displayName } = plugin.manifest;
      if (excluded.has(id)) {
        const row = { pluginId: id, displayName, reason: EXCLUDED_REASON, checkFailed: false };
        return { ...unanswered(row), excluded: true };
      }
      const ctx = deps.makeCtx();
      try {
        const outcome = await probe(plugin, ctx, {});
        if (outcome.kind === 'ok') {
          const split = splitListing(plugin, outcome.statuses, policy);
          return {
            pluginId: id,
            displayName,
            available: true,
            checkFailed: false,
            ...split,
            outdated: deps.changes
              ? await withChanges(plugin, ctx, split.outdated)
              : split.outdated,
          };
        }
        // 'unavailable' mirrors a benign ErrPluginUnavailable from check() or
        // list() (we couldn't ask); 'failed'/'timeout' are a genuine failure
        // to determine state. checkFailed distinguishes the two so `check`
        // never reports a clean bill of health it couldn't actually verify.
        return unanswered({
          pluginId: id,
          displayName,
          reason: outcome.kind === 'timeout' ? 'probe timed out' : outcome.message,
          checkFailed: outcome.kind !== 'unavailable',
        });
      } finally {
        completed += 1;
        deps.onProgress?.({
          pluginId: plugin.manifest.id,
          displayName: plugin.manifest.displayName,
          total,
          completed,
        });
      }
    }),
  );

  for (const d of deps.dropped ?? []) summaries.push(unanswered({ ...d, checkFailed: false }));

  const sum = (pick: (s: OutdatedPluginSummary) => readonly unknown[]) =>
    summaries.reduce((n, s) => n + pick(s).length, 0);
  return {
    plugins: summaries,
    totalOutdated: sum((s) => s.outdated),
    totalUncheckable: sum((s) => s.uncheckable),
    totalHeldBack: sum((s) => s.heldBack),
  };
}

/** Rendering choices for the outdated report: colour and terminal width. */
export interface FormatOptions {
  /** If true, wraps status glyphs and labels in ANSI. */
  color?: boolean;
  /**
   * How many package names to show per plugin before truncating to a
   * `+N` suffix. Truncation keeps the line scannable for plugins with
   * dozens of outdated entries (brew, mostly).
   */
  maxNames?: number;
  /**
   * `--changes`: follow each outdated plugin's line with one row per package,
   * its version step, a `major` mark, and its link when one is known (#12), or
   * its title when the backend has no link (ADR 0083).
   */
  changes?: boolean;
}

// The leading number of a version string: `10` for `10.2.0` and `v10.2`.
function majorOf(version: string | undefined): number | undefined {
  const match = version === undefined ? null : /^v?(\d+)/.exec(version);
  return match ? Number(match[1]) : undefined;
}

/**
 * Whether going from `from` to `to` raises the leading version number, the
 * step most likely to break something. A version with no leading number is
 * never marked, since nothing says it is a major step.
 */
export function isMajorStep(from: string | undefined, to: string | undefined): boolean {
  const a = majorOf(from);
  const b = majorOf(to);
  return a !== undefined && b !== undefined && b > a;
}

// The `--changes` rows under one plugin's line: name, step, mark, and the link
// or, with no link, the title, with the columns aligned within the plugin.
function changesRows(
  entries: readonly OutdatedEntry[],
  paint: ReturnType<typeof log.paint>,
): string[] {
  const { warning: yellow, muted: dim } = paint;
  const steps = entries.map((e) => `${e.installedVersion ?? '?'} → ${e.latestVersion ?? '?'}`);
  const majors = entries.map((e) => isMajorStep(e.installedVersion, e.latestVersion));
  const nameWidth = Math.max(...entries.map((e) => e.ref.name.length));
  const stepWidth = Math.max(...steps.map((s) => s.length));
  const anyMajor = majors.some(Boolean);
  return entries.map((e, i) => {
    const mark = anyMajor ? `  ${majors[i] ? yellow('major') : '     '}` : '';
    const note = e.changesUrl ?? e.changesTitle;
    const link = note === undefined ? '' : `  ${dim(note)}`;
    const row = `      ${e.ref.name.padEnd(nameWidth)}  ${(steps[i] as string).padEnd(stepWidth)}${mark}${link}`;
    return row.trimEnd();
  });
}

/**
 * Render a one-pane outdated summary. Layout:
 *
 *     ! brew      (8 outdated)  deno, gh, netlify-cli, pipenv +4
 *     ! npm       (3 outdated)  bun, eslint, prettier
 *     ✔ pnpm      up to date
 *     ? appstore  unavailable: mas not on PATH
 *     - system    excluded (skip.all)
 *
 *     Held back
 *       npm       typescript (pinned ≤ 5.3.9), nodemon (skipped)
 *
 *     11 packages outdated. Run `macup all update` to upgrade.
 *
 * The held-back block shows only when a package is held back.
 */
export function formatOutdatedReport(report: OutdatedReport, opts: FormatOptions = {}): string {
  const color = opts.color ?? false;
  const maxNames = opts.maxNames ?? 6;
  const paint = log.paint(color);
  const { good, accent, warning, muted } = paint;

  const idPad = Math.max(4, ...report.plugins.map((p) => p.pluginId.length));
  // Pad the "(N outdated)" column so the package-name lists start in one
  // column across rows.
  const countPad = Math.max(
    0,
    ...report.plugins.map((p) =>
      p.outdated.length > 0 ? `(${p.outdated.length} outdated)`.length : 0,
    ),
  );

  const lines: string[] = [];
  for (const p of report.plugins) {
    const id = p.pluginId.padEnd(idPad);
    if (p.excluded) {
      lines.push(`  ${muted(log.GLYPHS.excluded)} ${id}  ${muted(p.reason ?? EXCLUDED_REASON)}`);
      continue;
    }
    if (!p.available) {
      lines.push(
        `  ${muted(log.GLYPHS.question)} ${id}  ${muted(`unavailable: ${p.reason ?? 'unknown'}`)}`,
      );
      continue;
    }
    if (p.outdated.length === 0) {
      // Don't claim "up to date" when currency couldn't be verified (ADR 0036).
      if (p.uncheckable.length > 0) {
        lines.push(
          `  ${accent(log.GLYPHS.question)} ${id}  ${muted(`${p.uncheckable.length} uncheckable`)}`,
        );
      } else {
        lines.push(`  ${good(log.GLYPHS.success)} ${id}  ${muted('up to date')}`);
      }
      continue;
    }
    const names = p.outdated.slice(0, maxNames).map((s) => s.ref.name);
    const more = p.outdated.length > maxNames ? ` +${p.outdated.length - maxNames}` : '';
    const namesStr = `${names.join(', ')}${more}`;
    const count = `(${p.outdated.length} outdated)`.padEnd(countPad);
    lines.push(`  ${warning(log.GLYPHS.warning)} ${id}  ${accent(count)}  ${muted(namesStr)}`);
    if (opts.changes) lines.push(...changesRows(p.outdated, paint));
  }

  const held = report.plugins.filter((p) => p.heldBack.length > 0);
  if (held.length > 0) {
    lines.push('', `  ${accent('Held back')}`);
    for (const p of held) {
      const why = p.heldBack.map((e) =>
        e.reason === 'pinned'
          ? `${e.ref.name} (pinned ${log.GLYPHS.ceiling} ${e.pinnedAt})`
          : `${e.ref.name} (skipped)`,
      );
      lines.push(`    ${p.pluginId.padEnd(idPad)}  ${muted(why.join(', '))}`);
    }
  }

  lines.push('');
  if (report.totalOutdated === 0 && report.totalUncheckable === 0) {
    lines.push(`  ${good('Everything up to date.')}`);
  } else if (report.totalOutdated === 0) {
    const noun = report.totalUncheckable === 1 ? 'package' : 'packages';
    lines.push(
      `  ${accent(`${report.totalUncheckable} ${noun} uncheckable.`)} ${muted('Currency could not be determined.')}`,
    );
  } else {
    const noun = report.totalOutdated === 1 ? 'package' : 'packages';
    const unk = report.totalUncheckable > 0 ? `, ${report.totalUncheckable} uncheckable` : '';
    lines.push(
      `  ${accent(`${report.totalOutdated} ${noun} outdated${unk}.`)} ${muted('Run `macup all update` to upgrade.')}`,
    );
  }

  return lines.join('\n');
}

/**
 * Citty CommandDef factory for the cross-plugin `macup outdated` subcommand.
 * Lives here (not in cli/main.ts) so the dispatch + spinner orchestration sits
 * alongside the report builder/formatter it drives.
 */
export function buildOutdatedCommand(deps: CliDeps) {
  return defineCommand({
    ...nounCommandDef('outdated'),
    async run({ args }) {
      // The lenient read, for the PATH filter alone: it names nothing when
      // there is no applist.
      const applist = await new ConfigStore(deps.resolvePaths()).read();
      // The pins and skips `update` reads, bundle pins under the applist's.
      // This read is strict, as `update`'s is: a held-back package cannot be
      // told apart without a valid applist.
      const policy = await openTracked(deps, 'read')();
      const dropped = droppedByPath(
        deps.registry,
        { platform: deps.platform, onPath: (bin) => deps.exec.onPath(bin) },
        applist.tracked,
        undefined,
        deps.disabled,
      );
      printDisabledNotice(deps.disabled);
      const notify = (report: OutdatedReport) =>
        notifyIfAsked(
          deps.pluginContext,
          { flag: Boolean(args.notify), getStore: deps.getStore },
          () => outdatedNotificationText(report),
        );

      // One path whatever `--json` says (ADR 0086): the pill first, so it
      // stays visible above the spinner throughout aggregation; the print
      // seam puts it on stderr under --json, where bootstrap has also
      // suppressed the spinner.
      log.print(`\n  ${log.outdatedHeader('Outdated', undefined, deps.color)}`);

      // Same spinner seam as every other query wait (list/health): one
      // inline row that settles to its done line (ADR 0043).
      const report = await withSpinner(deps, 'Checking plugins…', async (update) =>
        buildOutdatedReport({
          plugins: deps.registry,
          makeCtx: () => deps.pluginContext,
          onProgress: (e) => {
            update(`Checking plugins… (${e.completed}/${e.total}) ${e.displayName}`);
          },
          changes: Boolean(args.changes),
          dropped,
          policy,
        }),
      );
      if (log.isJsonOutput()) log.printDocument(report);
      else
        log.print(
          formatOutdatedReport(report, { color: deps.color, changes: Boolean(args.changes) }),
        );
      await notify(report);
    },
  });
}
