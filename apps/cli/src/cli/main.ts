/**
 * macup's whole startup path as one callable function (#150).
 *
 * Order, and why:
 *   1. argv preprocessing (strip the global flags, then the alias rewrites;
 *      see prepareArgv for why that order is the only one that works)
 *   2. bootstrap (assemble exec runner + stream sink + registry + deps)
 *   3. wire SIGINT → deps.abort()
 *   4. intercept --version / --help (citty's defaults are unstyled).
 *      Done before the registry availability probe so `macup --help`
 *      on a fresh machine doesn't print missing-binary warnings.
 *   5. build the command nouns and the per-plugin subcommands into one tree
 *   6. defineCommand({ subCommands, run }) and dispatch it
 *
 * {@link main} resolves to the exit code and never exits the process, so a
 * test drives it in-process with a FixtureExecRunner and a fixture registry,
 * and `src/cli.ts` is only the adapter that hands the code to the process.
 *
 * Real work lives elsewhere:
 *   - src/cli/argv.ts          — argv preprocessing
 *   - src/cli/bootstrap.ts     — runtime wiring (exec/sink/registry/store/log)
 *   - src/cli/dispatch.ts      — citty's runMain, returning the exit code
 *   - src/cli/help.ts          — printVersionSplash, showCustomHelp
 *   - src/cli/types.ts         — the CliDeps shape
 *   - src/commands/nouns.ts    — every command noun's factory, keyed by name
 *   - src/commands/<name>.ts   — each noun's run body + per-plugin subcommand factory
 *   - src/cli/launch-dashboard.ts — bare `macup` and `macup setup` at a terminal
 *   - src/dashboard/open.tsx   — the Dashboard itself (dynamic import)
 *
 * @module
 */

import type { CommandDef } from 'citty';
import { defineCommand } from 'citty';
import { buildCompositeCommand } from '../commands/composite';
import { commandsFromManifest } from '../commands/from-manifest';
import { nounCommands } from '../commands/nouns';
import { ErrPluginDisabled, ErrUsage, MacupError } from '../errors';
import { BUILTIN_PLUGINS } from '../plugins/registry';
import type { Plugin } from '../plugins/types';
import * as logui from '../ui/log';
import { getVersion } from '../version';
import {
  type PreparedArgv,
  findUnknownTopLevelFlags,
  hasJsonFlag,
  prepareArgv,
  salvageRunFlags,
} from './argv';
import { type BootstrapInput, bootstrap, writeRunRecord } from './bootstrap';
import { dispatch } from './dispatch';
import { reportMacupError, withErrorBoundary } from './error-boundary';
import { printVersionSplash, showCustomHelp } from './help';
import { launchDashboard } from './launch-dashboard';
import { GLOBAL_FLAGS } from './surface';
import type { CliDeps } from './types';

/**
 * What {@link main} takes from the outside world: everything bootstrap takes
 * except what argv decides. Every field is optional, and an omitted one is
 * the live process's, so the binary passes `{}`.
 */
export type MainDeps = Omit<BootstrapInput, 'debug' | 'verbose' | 'applist' | 'log' | 'argv'>;

/**
 * Run macup for one argv and resolve to the process exit code.
 *
 * Never calls `process.exit()` and leaves `process.exitCode` as it found it,
 * so it can run more than once in one process. The SIGINT handler it installs
 * still exits with 130, as the binary always has, and is removed on return.
 * @param argv a full process argv, `[node, script, ...args]`; copied, not mutated.
 * @param deps overrides for the live environment, registry, and exec runner.
 * @returns the exit code the process should end with
 * @throws Error when something that is not a MacupError escapes argv preprocessing.
 */
export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  const priorExitCode = process.exitCode;
  process.exitCode = undefined;
  let onSigint: (() => void) | undefined;
  try {
    return await start([...argv], deps, (handler) => {
      onSigint = handler;
      process.on('SIGINT', handler);
    });
  } finally {
    if (onSigint) process.off('SIGINT', onSigint);
    process.exitCode = priorExitCode;
    // The adapter exits as soon as this resolves, and exit() drops whatever a
    // pipe has not taken yet (macOS pipes are asynchronous), so a long
    // `outdated --json | jq` would arrive cut at 64 KiB. Both streams drain
    // first.
    await Promise.all([drained(process.stdout), drained(process.stderr)]);
  }
}

function drained(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => stream.write('', () => resolve()));
}

async function start(
  args: string[],
  input: MainDeps,
  onSigint: (handler: () => void) => void,
): Promise<number> {
  // Deprecated `add`/`remove` are gated on the track-capable ids, so
  // `macup all add` (no track verb) isn't rewritten into a notice pointing at
  // a verb it lacks (ADR 0031).
  const trackablePluginIds = new Set(
    BUILTIN_PLUGINS.filter((p) => p.manifest.capabilities.track).map((p) => p.manifest.id),
  );
  // As typed, for the log's run record: preprocessing strips the global flags
  // from `args` in place.
  const argvAsTyped = args.slice(2);
  let prepared: PreparedArgv;
  try {
    prepared = prepareArgv(args, trackablePluginIds);
  } catch (err) {
    // The only error preprocessing raises is a flag with no value, and it
    // happens before the error boundary below exists. The run still leaves
    // its record, as a usage error after bootstrap does (#395).
    if (err instanceof MacupError) {
      writeRunRecord({ ...input, ...salvageRunFlags(argvAsTyped), argv: argvAsTyped });
      return reportMacupError(err);
    }
    throw err;
  }
  // Bootstrap settles the theme (#248), and an unknown --theme is the one error
  // it raises. Like a missing flag value above, it lands before the boundary.
  let deps: CliDeps;
  try {
    deps = bootstrap({
      ...input,
      ...prepared.flags,
      applist: prepared.applist,
      log: prepared.log,
      argv: argvAsTyped,
      theme: prepared.theme,
      json: hasJsonFlag(args),
    });
  } catch (err) {
    if (err instanceof MacupError) return reportMacupError(err);
    throw err;
  }
  // The notice goes to stderr so the aliases dispatch but stay out of
  // `--help` and completions. After bootstrap, so it is drawn in the run's theme.
  if (prepared.deprecatedVerbNotice) console.warn(logui.warning(prepared.deprecatedVerbNotice));

  // SIGINT: trip the deps-level abort so in-flight subprocesses cancel,
  // then exit. Registered here (vs at module import) so importing any of
  // our modules in tests doesn't install a process-global handler.
  onSigint(() => {
    deps.abort();
    process.exit(130);
  });

  // Help/version are short-circuits — they don't need the registry probe
  // or per-plugin command construction. Resolve them first so a fresh
  // machine running `macup --help` doesn't get a stderr blast about
  // missing `mas`/`brew` before the help screen prints.
  if (args.includes('--version') || args.includes('-v')) {
    printVersionSplash(deps);
    return 0;
  }
  if (args.includes('--help') || args.includes('-h') || args.includes('help')) {
    const stripped = args.slice(2).filter((a) => a !== '--help' && a !== '-h' && a !== 'help');
    if (stripped.length === 0) {
      // Awaited: the pager owns the terminal until the reader quits.
      await showCustomHelp(deps);
      return 0;
    }
    // Subcommand help (`macup brew --help`) flows through to citty below.
  }

  // Startup: warn for plugins that can't load (missing binaries on the
  // supported OS). Skipped silently for plugins whose `supportedOS` doesn't
  // include this platform — those just don't appear in `deps.registry`.
  // A disabled plugin is off, not missing, so its binary is not warned about
  // (ADR 0099).
  const missing = new Map<Plugin, string>();
  const disabled = new Set((deps.disabled ?? []).map((p) => p.manifest.id));
  for (const plugin of BUILTIN_PLUGINS) {
    const { id, requires, supportedOS } = plugin.manifest;
    if (!supportedOS.includes(process.platform as NodeJS.Platform)) continue;
    if (disabled.has(id)) continue;
    const absent = requires.filter((bin) => !deps.exec.onPath(bin));
    if (absent.length && !deps.registry.some((p) => p.manifest.id === id)) {
      missing.set(plugin, `${absent.join(', ')} not found on PATH`);
    }
    for (const bin of absent) {
      console.warn(logui.warning(`Plugin "${id}" unavailable: \`${bin}\` not found on PATH.`));
    }
  }

  const root = buildCommandTree(deps, missing);
  // The boundary reaches the ROOT too, not just the subcommand tree: the
  // dashboard opens from the root's own run() and calls deps.getStore(), so a
  // fatal condition there (a named applist that isn't on disk, #17) would
  // otherwise escape to the dispatcher and print a stack trace over the
  // message we wrote for the user. Re-wrapping the already-wrapped
  // subcommands is a no-op.
  return dispatch(withErrorBoundary(root), args.slice(2));
}

function buildCommandTree(deps: CliDeps, missing: ReadonlyMap<Plugin, string>): CommandDef {
  const pluginSubCommands: Record<string, ReturnType<typeof commandsFromManifest>> = {};
  for (const plugin of deps.registry) {
    pluginSubCommands[plugin.manifest.id] = commandsFromManifest(plugin, {
      exec: deps.exec,
      log: deps.log,
      getStore: deps.getStore,
      ...(deps.trackedView === undefined ? {} : { trackedView: deps.trackedView }),
      suppressBar: deps.suppressBar,
      signal: deps.signal,
      pluginContext: deps.pluginContext,
      recordRun: deps.recordRun,
    });
  }
  // A disabled plugin keeps its name, and every verb under it is refused
  // before anything runs (ADR 0099).
  for (const plugin of deps.disabled ?? []) {
    pluginSubCommands[plugin.manifest.id] = disabledCommand(plugin);
  }
  // The composite `all` is a host surface, not a plugin (ADR 0033, ADR 0053,
  // issue #140): `deps.registry` holds only the real backends, so it doubles as
  // the constituent list the host fans `all` out over.
  pluginSubCommands.all = buildCompositeCommand(
    deps.registry,
    {
      exec: deps.exec,
      log: deps.log,
      getStore: deps.getStore,
      ...(deps.trackedView === undefined ? {} : { trackedView: deps.trackedView }),
      suppressBar: deps.suppressBar,
      signal: deps.signal,
      pluginContext: deps.pluginContext,
      recordRun: deps.recordRun,
    },
    deps.disabled,
    missing,
  );

  // Only the tree citty dispatches gets the boundary. The dashboard runs the
  // same verbs through the operations module and reports failures inline so
  // the session survives: routing it through a boundary that exits the
  // process would turn one failed action into a lost session.
  //
  // The command nouns name a thing macup DOES, so they are subcommands:
  // `macup restore`, not `macup --restore` (ADR 0029). Each one's description
  // and args are its surface entry's (ADR 0059).
  const topLevelSubCommands: Record<string, CommandDef> = Object.fromEntries(
    Object.entries({ ...pluginSubCommands, ...nounCommands(deps) }).map(([name, cmd]) => [
      name,
      withErrorBoundary(cmd),
    ]),
  );

  return defineCommand({
    meta: {
      name: 'macup',
      version: getVersion(),
      description:
        'macup — macOS package update tool with plugin architecture, pins, skip, a full-screen dashboard, and shell completions.',
    },
    subCommands: topLevelSubCommands,
    /**
     * Handles a bare `macup` with no subcommand: rejects an unknown top-level
     * flag, opens the dashboard at a terminal, or prints a one-line hint.
     *
     * @throws {ErrUsage} When argv carries a top-level flag macup does not know.
     * @throws {MacupError} When the dashboard would open outside the compiled binary.
     */
    async run({ rawArgs }) {
      // citty calls the parent run() even after a subcommand dispatches.
      // If the first raw arg matches a known subcommand, the subcommand
      // already handled it — bail to avoid double output.
      const first = rawArgs[0];
      if (first && first in topLevelSubCommands) return;

      // No flag matched: reject unknown top-level flags (A-1) before falling
      // through to the dashboard, so `macup --bogus` errors instead of exiting 0.
      rejectUnknownTopLevelFlag(rawArgs, Object.keys(topLevelSubCommands));

      // A pipe or CI has nobody to drive a full-screen view, so it gets a
      // one-line hint and exit 0, the same line the wizard printed (ADR 0064).
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        logui.print(`macup — ${deps.registry.length} plugin(s). Run with --help or a command.`);
        return;
      }

      await launchDashboard(deps);
    },
  });
}

/**
 * The command a disabled plugin's name dispatches to: whatever verb follows,
 * read or write, it is refused with a non-zero exit and runs no subprocess
 * (ADR 0099).
 */
export function disabledCommand(plugin: Plugin): CommandDef {
  const { id, displayName } = plugin.manifest;
  return defineCommand({
    meta: { name: id, description: `${displayName} (disabled)` },
    /** @throws {ErrPluginDisabled} always: the plugin is disabled. */
    run() {
      throw new ErrPluginDisabled(id);
    },
  });
}

// Known top-level flags, for rejecting unknown ones (A-1). citty is
// permissive about unrecognised --flags on the root command, so we detect
// them ourselves before falling through to the dashboard. --help/--version are
// intercepted in start(); the rest are stripped from argv before citty. Every
// command noun is a subcommand (ADR 0029), so the surface's global flags
// are the whole top-level flag surface. The stripped flags stay listed so a
// change that stops stripping one doesn't silently make it "unknown".
const KNOWN_TOP_LEVEL_FLAGS = new Set<string>(
  GLOBAL_FLAGS.flatMap((f) => [`--${f.name}`, ...(f.alias ? [`-${f.alias}`] : [])]),
);

/**
 * Reject the first top-level flag in `rawArgs` that macup does not know. The
 * root command's run() calls it before falling through to the dashboard, and
 * it is exported so a test can see the thrown error's class, which the error
 * boundary reads and `main()` hides (#614).
 * @param rawArgs the root command's raw args, after the global flags are stripped.
 * @param subCommands the names of the top-level subcommands, for the hint that
 *   an old flag spelling is now a command.
 * @throws {ErrUsage} When `rawArgs` carries a top-level flag macup does not know.
 */
export function rejectUnknownTopLevelFlag(
  rawArgs: readonly string[],
  subCommands: readonly string[],
): void {
  const flag = findUnknownTopLevelFlags(rawArgs, KNOWN_TOP_LEVEL_FLAGS)[0];
  if (flag === undefined) return;
  // `--restore` was the spelling before these became commands (ADR 0029).
  // Anyone with it in muscle memory or an old alias gets the one-word
  // answer, not a bare rejection.
  const asCommand = flag.replace(/^--/, '');
  const didYouMean = subCommands.includes(asCommand)
    ? `\n${logui.trace(`\`${flag}\` is now a command: try \`macup ${asCommand}\`.`)}`
    : '';
  // The root run sits inside the error boundary, which prints the message
  // after `error:` and takes the exit code from the error.
  throw new ErrUsage(`unknown option ${flag}${didYouMean}`);
}
