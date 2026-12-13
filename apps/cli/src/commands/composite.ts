/**
 * The composite `all` host surface (ADR 0033, ADR 0053, issue #140).
 *
 * `all` is not a plugin: it is the single "do it across every backend" view
 * the host builds over the real, registered plugins. This module owns:
 *
 *   - {@link COMPOSITE_MANIFEST} / {@link COMPOSITE_DECLARATION} — the
 *     composite's own self-declaration, read by help, completions, the docs
 *     reference, and `macup plugins` so `all` keeps appearing in those
 *     surfaces without living in `BUILTIN_PLUGINS` (`plugins/registry.ts`
 *     holds real backends only);
 *   - {@link listComposite} — the `list` fan-out with per-backend isolation
 *     through the probe, settling ADR 0033's open question in favor of a
 *     host loop rather than a plugin method;
 *   - {@link buildCompositeCommand} — the `all` subcommand tree (list,
 *     install, update), built directly from the constituent plugin list
 *     rather than through `commandsFromManifest` (which now only ever sees
 *     real backends).
 *
 * No code outside this module asks whether a plugin is `all` (`CLAUDE.md`).
 * install/update start the Install run / Update run over every constituent
 * (`plugins/run.ts`, ADR 0087), which owns the order and every run rule —
 * this module only adds the CLI wiring (the withheld lines, the confirmation
 * prompt, the quit offer, the combined end-of-run report) around it.
 *
 * @module
 */

import { type CommandDef, defineCommand } from 'citty';
import { type VerbName, commandDefOf, pluginSurface } from '../cli/surface';
import {
  type MutationMode,
  buildMutationReport,
  disabledLine,
  printMutationReport,
} from '../plugins/mutation-report';
import {
  MUTATE_VERBS,
  type RowMarker,
  type TrackedStore,
  markersOf,
  planInstall,
  withMarker,
} from '../plugins/operations';
import { probe } from '../plugins/probe';
import { applyRun, planInstallRun, planUpdateRun } from '../plugins/run';
import type {
  ListOptions,
  PackageStatus,
  Plugin,
  PluginContext,
  PluginManifest,
} from '../plugins/types';
import * as log from '../ui/log';
import { canPrompt, confirm, confirmed } from '../ui/prompt';
import {
  type CommandDeps,
  makeCtx,
  planEnv,
  printElevationNote,
  printWithheld,
  rejectFlagBeforeVerb,
  runAdapters,
} from './from-manifest';
import { mutationNotificationText, notifyIfAsked } from './notify';
import { offerQuit } from './open-apps';
import { renderList } from './render-list';
import { withSpinner } from './spinner';
import { openTracked } from './tracked';
import { readVerbArgs } from './verb-args';

/**
 * The composite's self-declaration. Not a plugin — held here rather than in
 * `BUILTIN_PLUGINS` — but the same shape every other manifest has, so the
 * handful of surfaces that render `all` alongside the real backends need no
 * special case of their own.
 */
export const COMPOSITE_MANIFEST: PluginManifest = {
  id: 'all',
  displayName: 'All plugins',
  supportedOS: ['darwin'],
  requires: [],
  configKeys: [],
  capabilities: {
    list: true,
    install: true,
    update: true,
    track: false,
    untrack: false,
    outdated: true,
  },
};

/**
 * A `Plugin`-shaped view of {@link COMPOSITE_MANIFEST}, for the read-only
 * surfaces (help, completions, the docs reference, `macup plugins`) whose
 * signatures are typed against `Plugin[]` but only ever read `.manifest`.
 * `check`/`list` are never called on this object in production — the host
 * owns `all`'s list/install/update via {@link buildCompositeCommand} — so
 * they throw rather than pretend to do the constituents' work.
 */
export const COMPOSITE_DECLARATION: Plugin = {
  manifest: COMPOSITE_MANIFEST,
  /** @throws always — this declaration is read-only; see {@link buildCompositeCommand}. */
  async check(): Promise<void> {
    throw new Error(
      "COMPOSITE_DECLARATION is read-only; the host owns `all`'s check (commands/composite.ts)",
    );
  },
  /** @throws always — this declaration is read-only; see {@link listComposite}. */
  async list(): Promise<PackageStatus[]> {
    throw new Error(
      "COMPOSITE_DECLARATION is read-only; the host owns `all`'s list (commands/composite.ts)",
    );
  },
};

/**
 * `plugins` with {@link COMPOSITE_DECLARATION} appended. The one shape the
 * four read-only surfaces (help, completions, the docs reference, `macup
 * plugins`) all want: their real-backend list, plus `all`, in the same
 * append-at-the-end order the composite always rendered in when it lived in
 * `BUILTIN_PLUGINS`.
 */
export function withComposite(plugins: readonly Plugin[]): Plugin[] {
  return [...plugins, COMPOSITE_DECLARATION];
}

/** What the `list` fan-out returns: every constituent's rows, and the ones a moved bundle marks. */
export interface CompositeListing {
  readonly statuses: PackageStatus[];
  /** The rows a moved bundle marks, by `refKey`. Empty when none is marked (ADR 0063). */
  readonly markers: ReadonlyMap<string, RowMarker>;
}

/**
 * The `list` fan-out: ask every constituent, isolating one backend's failure
 * from the rest. It is a host loop rather than a plugin method (ADR 0033).
 * `openStore` is the tracked opener the per-backend `list` reads its markers
 * through, so `all list` marks the rows a moved bundle added or removed
 * (#400). It runs once, after the first probe of a constituent that has
 * applist keys answers, and never without one.
 */
export async function listComposite(
  constituents: readonly Plugin[],
  ctx: PluginContext,
  opts: ListOptions,
  openStore?: () => Promise<TrackedStore>,
): Promise<CompositeListing> {
  const statuses: PackageStatus[] = [];
  const markers = new Map<string, RowMarker>();
  let store: Promise<TrackedStore> | undefined;
  for (const plugin of constituents) {
    const outcome = await probe(plugin, ctx, opts);
    if (outcome.kind === 'ok') {
      statuses.push(...outcome.statuses);
      if (openStore !== undefined && plugin.manifest.configKeys.length > 0) {
        store ??= openStore();
        for (const [key, marker] of markersOf(plugin, await store, outcome.statuses)) {
          markers.set(key, marker);
        }
      }
    } else {
      const message = outcome.kind === 'timeout' ? 'probe timed out' : outcome.message;
      ctx.log.warn(`[${plugin.manifest.id}] skipped: ${message}`);
    }
  }
  return { statuses, markers };
}

/** The flags the composite reads off `all install` / `all update`. */
interface CompositeFlags {
  readonly dryRun: boolean;
  /** `update` only: hold back a package whose app is open (ADR 0077). On unless `--no-defer`. */
  readonly defer: boolean;
  /** Ask nothing: skip the confirmation, and under `update --no-defer` quit no app. */
  readonly yes: boolean;
  /** `--notify`: send one notification when the run ends (#88). The applist's `notify: true` asks too. */
  readonly notify: boolean;
}

/**
 * `all install` / `all update`: the Install run / Update run over every
 * constituent (ADR 0087), which honors per-plugin skip and pin and the
 * `skip.all` backend exclusion (ADR 0037), attempts every ref of every
 * backend, isolates each failure (ADR 0033, ADR 0052), and holds back every
 * constituent's open apps from one lookup (ADR 0077). Its plan comes first,
 * with no mutation, so this says each backend's withheld buckets (ADR 0034),
 * prompts with a count, skips the prompt on a no-op, and under `--no-defer`
 * asks about the quit after the confirmation. Both verbs end in one combined
 * report, always printed, whose exit code a whole-backend error forces
 * non-zero and an unavailable backend never does (#164, #165). An excluded
 * backend is not a run at all, so it keeps its own info line rather than a
 * report status. No constituent's health check runs: `all` never ran them,
 * and the e2e dry-run guard reads every `[dry-run]` line as a mutating call.
 */
async function runCompositeMutation(
  constituents: readonly Plugin[],
  disabled: readonly Plugin[],
  missing: ReadonlyMap<Plugin, string>,
  deps: CommandDeps,
  mode: MutationMode,
  flags: CompositeFlags,
): Promise<void> {
  const { dryRun } = flags;
  const verb = MUTATE_VERBS[mode].label;
  // `all update` is the "update everything outdated" command, so it is not
  // scoped to the tracked applist, but skip and pin still bind (ADR 0033).
  // `all install` installs each constituent's whole tracked set.
  const plan = await (mode === 'update' ? planUpdateRun : planInstallRun)(
    constituents,
    { composite: true, showAll: mode === 'update', disabled, missing },
    { dryRun, defer: flags.defer, healthCheck: false },
    planEnv(deps),
  );
  for (const backend of plan.backends) {
    printWithheld(backend.withheld, `${backend.plugin.manifest.id}: `);
  }

  if (plan.count > 0) {
    if (canPrompt() && !flags.yes) {
      const ans = await confirm({
        message: `This ${mode}s ${plan.count} package(s) across all plugins. Continue?`,
        initialValue: true,
      });
      if (!confirmed(ans)) {
        log.print(log.warning(`${verb} cancelled.`));
        return;
      }
    }
    if (!flags.defer) {
      await offerQuit(plan.open, { ctx: makeCtx(deps), ask: deps.ask, yes: flags.yes, dryRun });
    }
  }
  const result = await applyRun(
    plan,
    runAdapters(deps, {
      begin: () => {
        log.print('');
        log.print(log.header(`${verb} ${COMPOSITE_MANIFEST.displayName}`));
        log.print('');
      },
      onListAfter: (plugin, list) =>
        withSpinner(deps, `Verifying ${plugin.manifest.displayName} packages…`, list),
    }),
  );

  printElevationNote(result.wouldElevate, mode);
  for (const id of result.excluded) log.print(log.info(`${id}: excluded (skip.all)`));
  const report = buildMutationReport(mode, result.runs, { dryRun, deferred: result.deferred });
  printMutationReport(report);
  await notifyIfAsked(makeCtx(deps), { flag: flags.notify, getStore: deps.getStore, dryRun }, () =>
    mutationNotificationText(report),
  );
}

/**
 * Build the `all` subcommand tree from the constituent plugin list: `list`
 * fans out through {@link listComposite}, `install`/`update` through the
 * host-owned {@link runCompositeMutation}. A `disabled` plugin is never asked:
 * each verb says one line for it, and a run reports its tracked packages as
 * `disabled` (ADR 0099). The verbs and their args are what
 * the surface (`cli/surface.ts`, #148) declares for {@link COMPOSITE_MANIFEST}:
 * list, install, and update, with no subtype args and none of track, untrack,
 * pin, unpin, skip, or unskip, since the manifest declares no `track` and no
 * `configKeys`. This module owns only the `run` bodies, which fan out rather
 * than call one backend.
 * @throws Error when the composite manifest stops admitting one of its three verbs, which would leave `all` without the surface it advertises.
 */
export function buildCompositeCommand(
  constituents: readonly Plugin[],
  deps: CommandDeps,
  disabled: readonly Plugin[] = [],
  missing: ReadonlyMap<Plugin, string> = new Map(),
): CommandDef {
  const { manifest } = COMPOSITE_DECLARATION;
  const surface = pluginSurface(manifest);
  const define = (name: VerbName) => {
    const verb = surface.verbs.find((v) => v.name === name);
    if (!verb) throw new Error(`composite manifest does not admit \`${name}\``);
    return {
      ...commandDefOf(verb),
      // The composite takes no package names and has no subtypes, so what
      // readVerbArgs reads is dropped: the call is for its check, which makes
      // a flag the verb does not declare a usage error, as on a plugin's verb
      // (#404).
      /** @throws ErrUsage on a flag the verb does not declare (see `readVerbArgs`). */
      setup: ({ args, rawArgs }: { args: Record<string, unknown>; rawArgs: string[] }) => {
        readVerbArgs(COMPOSITE_DECLARATION, verb, { args, rawArgs });
      },
    };
  };

  const list = defineCommand({
    ...define('list'),
    async run({ args }) {
      const onlyOutdated = Boolean(args['only-outdated']);

      // Same query-warning capture as the generic list command
      // (from-manifest.ts): a failed constituent's warning becomes the
      // JSON payload's `error` field instead of an empty list (#51).
      const queryWarnings: string[] = [];
      const listCtx: PluginContext = {
        ...makeCtx(deps),
        log: {
          ...deps.log,
          warn: (m: string) => {
            queryWarnings.push(m);
            deps.log.warn(m);
          },
        },
      };

      const { statuses, markers } = await withSpinner(
        deps,
        `Fetching ${manifest.displayName} packages…`,
        () => listComposite(constituents, listCtx, { onlyOutdated }, openTracked(deps, 'read')),
      );

      // A disabled plugin is not listed, so its tracked packages are counted
      // from the applist alone. The line goes to stderr under --json.
      const tracked = openTracked(deps, 'read');
      for (const plugin of disabled) {
        const { refs } = await planInstall(plugin, tracked, {});
        log.print(log.info(disabledLine(plugin.manifest.id, refs.length)));
      }

      if (log.isJsonOutput()) {
        // A row a moved bundle marks gains `marker`, as `list` gives it (ADR 0063).
        const packages = statuses.map((s) => withMarker(s, markers));
        const payload =
          queryWarnings.length > 0 ? { error: queryWarnings.join('; '), packages } : packages;
        log.printDocument(payload);
      } else {
        log.print(renderList(manifest.displayName, statuses, onlyOutdated, { markers }));
      }
    },
  });

  const install = defineCommand({
    ...define('install'),
    async run({ args }) {
      await runCompositeMutation(constituents, disabled, missing, deps, 'install', {
        dryRun: Boolean(args['dry-run']),
        defer: true,
        yes: Boolean(args.yes),
        notify: Boolean(args.notify),
      });
    },
  });

  const update = defineCommand({
    ...define('update'),
    async run({ args }) {
      await runCompositeMutation(constituents, disabled, missing, deps, 'update', {
        dryRun: Boolean(args['dry-run']),
        defer: args.defer !== false,
        yes: Boolean(args.yes),
        notify: Boolean(args.notify),
      });
    },
  });

  return defineCommand({
    meta: { name: manifest.id, description: manifest.displayName },
    /** @throws ErrUsage on a flag before the verb (see {@link rejectFlagBeforeVerb}). */
    setup: ({ rawArgs }) => rejectFlagBeforeVerb(manifest.id, rawArgs),
    subCommands: { list, install, update },
  });
}
