/**
 * `macup check` — health-check for shell prompts, cron, and CI gates.
 *
 * Exit 0 only when everything is verified up to date; 1 when anything is
 * outdated OR a plugin couldn't be checked at all. A benign missing
 * backend (`ErrPluginUnavailable`) is ignored — you can't be outdated on a
 * tool you don't have — but a plugin whose check/list actually FAILED is
 * surfaced and fails the exit, so a CI gate never reports a clean bill of
 * health it couldn't verify. Reuses the outdated aggregation
 * (buildOutdatedReport) so check and outdated agree on "outdated": a
 * package `update` holds back, skipped or pinned, does not fail the exit,
 * and neither does a backend `skip.all` names (#731). The shell notice
 * (`macup init <shell>`) prints only on exit 1, so it follows suit.
 * Output is a single plain line on stdout (no header, spinner, or ANSI) so
 * `$(...)` consumers — the `macup init` snippets — capture it verbatim.
 * `--quiet` suppresses even that line.
 *
 * @module
 */

import { defineCommand } from 'citty';
import { nounCommandDef } from '../cli/surface';
import type { CliDeps } from '../cli/types';
import { print } from '../ui/log';
import { type OutdatedReport, buildOutdatedReport } from './outdated';
import { openTracked } from './tracked';

/** True when any plugin's check/list failed for a non-benign reason. */
export function hasCheckFailure(report: OutdatedReport): boolean {
  return report.plugins.some((p) => p.checkFailed);
}

/**
 * One-line summary. Reports outdated counts (`3 brew, 1 npm outdated`) and
 * any plugins that couldn't be checked (`npm check failed`), combined when
 * both occur. `everything up to date` only when there's nothing of either.
 */
export function formatCheckSummary(report: OutdatedReport): string {
  const outdated = report.plugins
    .filter((p) => p.outdated.length > 0)
    .map((p) => `${p.outdated.length} ${p.pluginId}`);
  const uncheckable = report.plugins
    .filter((p) => p.uncheckable.length > 0)
    .map((p) => `${p.uncheckable.length} ${p.pluginId}`);
  const failed = report.plugins.filter((p) => p.checkFailed).map((p) => p.pluginId);

  const segments: string[] = [];
  if (outdated.length > 0) segments.push(`${outdated.join(', ')} outdated`);
  if (uncheckable.length > 0) segments.push(`${uncheckable.join(', ')} uncheckable`);
  if (failed.length > 0) segments.push(`${failed.join(', ')} check failed`);
  return segments.length > 0 ? segments.join('; ') : 'everything up to date';
}

/** `macup check`: exit 0 when everything is current, 1 when anything is behind. Built for shell prompts and cron, so its output is one line. */
export function buildCheckCommand(deps: CliDeps) {
  return defineCommand({
    ...nounCommandDef('check'),
    async run({ args }) {
      const report = await buildOutdatedReport({
        plugins: deps.registry,
        makeCtx: () => deps.pluginContext,
        policy: await openTracked(deps, 'read')(),
      });
      if (report.totalOutdated > 0 || report.totalUncheckable > 0 || hasCheckFailure(report))
        process.exitCode = 1;
      if (!args.quiet) print(formatCheckSummary(report));
    },
  });
}
