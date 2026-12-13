/**
 * Shared plumbing for plugin implementations. These are the loop, the filter,
 * and the JSON parse that every package-manager plugin needs. They used to be
 * copied into each plugin (the mutate loop six times, the onlyOutdated filter
 * seven times, the JSON parser twice verbatim), which is where the dropped
 * ctx.signal and the divergent error strings crept in. Owning them once keeps
 * the plugins to just the per-manager knowledge: which argv to run.
 *
 * @module
 */

import { ErrMutateFailed, type MutateFailure } from '../errors';
import type { ExecResult, MutateOptions, PackageRef, PackageStatus, PluginContext } from './types';

// Cap on a per-ref failure message, in ErrMutateFailed and in the run report.
// Backend stderr can run to thousands of characters (a brew build log, say);
// this keeps the thrown error's message readable while still naming every
// failed ref, per the "bounded/truncated, never raw unbounded output" contract.
const MAX_FAILURE_MESSAGE_LENGTH = 200;

/**
 * The per-ref failure text inside an {@link ErrMutateFailed}: stderr, falling
 * back to stdout, cut to the cap above. Exported so the plugins that keep a
 * hand-rolled loop (mas, system, xcode — #160) bound their failures the same
 * way `mutateRefs` does, with one cap rather than a copy in each. Takes the
 * exec result rather than two positional strings so no call site can swap them.
 */
export function boundedFailureMessage(result: Pick<ExecResult, 'stdout' | 'stderr'>): string {
  return boundFailureText(result.stderr.trim() || result.stdout.trim());
}

/**
 * The cap itself, over any failure text. The single-plugin command loop
 * (#162) applies it to the message of a bare Error a plugin threw, so the
 * report carries one truncation rule whether the text came from a subprocess
 * or from an exception.
 */
export function boundFailureText(raw: string): string {
  const text = raw.trim();
  if (text.length <= MAX_FAILURE_MESSAGE_LENGTH) return text;
  return `${text.slice(0, MAX_FAILURE_MESSAGE_LENGTH)}… (+${text.length - MAX_FAILURE_MESSAGE_LENGTH} chars)`;
}

/**
 * Tolerant JSON parse for tool output that may be empty or noisy. Returns
 * undefined instead of throwing, so a plugin can fall back rather than abort —
 * npm and pnpm `outdated` exit non-zero and still emit useful JSON.
 */
export function safeParseJson<T>(text: string): T | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return undefined;
  }
}

/**
 * Apply the `ListOptions.onlyOutdated` contract in one place. Plugins build the
 * full status list and hand it here rather than each re-implementing the tail
 * filter (they did, seven times, one of them subtly differently).
 */
export function filterOutdated(
  statuses: readonly PackageStatus[],
  onlyOutdated: boolean,
): PackageStatus[] {
  return onlyOutdated ? statuses.filter((s) => s.updateStatus === 'outdated') : [...statuses];
}

/** One command as the helpers run it: the program, then its arguments. */
export type Argv = readonly [cmd: string, args: readonly string[]];

/**
 * The plugin's own rules for running each ref's command, beyond its argv.
 * `MutateOptions` is what the caller asked for, and this is what the backend
 * needs, so the two stay apart.
 */
export interface MutateRun {
  /** Extra environment every command takes, as `ExecRunOptions.env` does. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Names a failure the backend refused by its own rule, which marks that
   * ref's failure `refused` (ADR 0082). An uninstall passes it.
   */
  readonly refused?: (result: ExecResult) => boolean;
}

/**
 * Run a mutating command once per package ref. The loop that used to live in
 * every plugin's `runAll` lives here: honour `dryRun`, pass the cancellation
 * signal, tag output as a `user-action` so it streams to the gutter, and
 * attempt every ref in the batch rather than aborting at the first failure —
 * one ref's non-zero exit no longer strands the rest of the batch. A plugin
 * supplies only the argv for a ref via `command`, and, through `run`, the
 * environment every command takes and, for an uninstall, which failures the
 * backend refused by its own rule.
 * @throws {@link ErrMutateFailed} once, after every ref has been attempted,
 * when one or more failed — never a bare `Error` (#122).
 */
export async function mutateRefs(
  ctx: PluginContext,
  refs: readonly PackageRef[],
  opts: MutateOptions,
  command: (ref: PackageRef) => Argv,
  run: MutateRun = {},
): Promise<void> {
  const { env, refused } = run;
  const runOpts = { signal: ctx.signal, kind: 'user-action' as const, ...(env && { env }) };
  const failures: MutateFailure[] = [];
  for (const ref of refs) {
    const argv = command(ref);
    if (opts.dryRun) {
      ctx.log.info(dryRunLine(argv));
      continue;
    }
    const [cmd, args] = argv;
    const r = await ctx.exec.run(cmd, args, runOpts);
    if (r.exitCode !== 0) {
      const message = boundedFailureMessage(r);
      failures.push(refused?.(r) ? { ref, message, refused: true } : { ref, message });
    }
  }
  if (failures.length > 0) {
    throw new ErrMutateFailed(failures);
  }
}

/**
 * Run one command, or under `dryRun` print it and run nothing: the gate
 * `mutateRefs` applies per ref, for an operation that is a single command with
 * no ref loop. The health checks (`brew doctor` and its siblings) are the
 * callers (#152). Kept here so the gate is one rule rather than a copy per
 * plugin, which is where a dropped `ctx.signal` crept in last time.
 */
export async function runUnlessDryRun(
  ctx: PluginContext,
  opts: MutateOptions,
  argv: Argv,
): Promise<void> {
  if (opts.dryRun) {
    ctx.log.info(dryRunLine(argv));
    return;
  }
  const [cmd, args] = argv;
  await ctx.exec.run(cmd, args, { signal: ctx.signal });
}

/** The spelling of "would have run this" that `mutateRefs` and `runUnlessDryRun` share. */
function dryRunLine([cmd, args]: Argv): string {
  return `[dry-run] ${cmd} ${args.join(' ')}`;
}
