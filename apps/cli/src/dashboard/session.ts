/**
 * The dashboard's verbs and the session's record of them (ADR 0064,
 * Behaviour). Install, update the marked packages, update all, track and
 * untrack each run through the operations module (ADR 0054), so the dashboard
 * selects, applies and writes exactly as the command line does. A verb tells
 * the table which package it is changing, and every line it has to say,
 * subprocess output included, goes to the run window: {@link DashboardSession.sink}
 * is the `StreamSink` the exec runner feeds while the dashboard is open.
 *
 * An install or update is an Install run / Update run (ADR 0087), planned
 * from the table's own listing, so it lists each backend once, and from the
 * refs of the marked rows, so a formula and a cask with one name stay apart.
 * The run window says each backend's withheld buckets (ADR 0034) and each package
 * held back for an open app (ADR 0077), then the run asks its one
 * authorization (ADR 0040), writes the Run record (ADR 0078), and runs a
 * Backend batch per backend.
 *
 * The session keeps what each verb did. On exit {@link DashboardSession.printReport}
 * prints the mutation report (ADR 0056) for the session to scrollback through
 * `ui/log.ts`, and prints nothing when nothing changed.
 *
 * The search and track overlay searches a backend through the session too,
 * with the same context the verbs run with, and tracks its picks with the
 * track verb.
 *
 * The bundles tab's verbs call the bundle operations (#346, #351): install
 * and back-out plan first through {@link DashboardSession.planBundle}, and the
 * plan's preview shows until Enter runs it; update runs at once. Each asks
 * its one authorization before the first command, as the CLI's bundle verbs
 * do, and each outcome goes to the run window and the exit report.
 *
 * The first-run wizard (#673, ADR 0096) asks each plugin's availability and
 * scans one plugin at a time through the session, and its finish is the
 * `setup` verb: the accepted lists in one save, then each starter bundle
 * installed as the bundles tab installs one. The Refresh menu's rescan
 * (#677) scans the Dashboard's plugins the same way, keeps only what the
 * round's set does not track yet, and its `rescan` verb is that save alone.
 *
 * The session reads the adopted set one round at a time (ADR 0093). The
 * table, the plans and the bundle previews read the round's set, and a verb
 * that writes `bundles:`, `state.yaml` or the applist's lists opens the next
 * round, so its result carries the tabs and tracked rows read from it.
 *
 * Imports nothing from OpenTUI, so it is tested under vitest (ADR 0066).
 *
 * @module
 */

import { stripVTControlCharacters } from 'node:util';
import { type BackoutPlan, applyBackout, planBackout } from '../bundles/backout';
import {
  type BundleInstallPlan,
  applyBundleInstall,
  placingPlugins,
  planBundleInstall,
} from '../bundles/install';
import { type BundleDeps, pluginsOf } from '../bundles/machine';
import { removalVerdict } from '../bundles/package';
import type { PackageRecord } from '../bundles/state';
import type { TrackedRound } from '../bundles/tracked-store';
import { applyBundleUpdate, planBundleUpdate, upgradingPlugins } from '../bundles/update';
import { withElevation } from '../commands/bundle-confirm';
import { bundleReportText, surplusSection, updateTable } from '../commands/bundle-render';
import type { SelfUpdateResult } from '../commands/self-update';
import type { RecordRun } from '../config/runs';
import type { ApplistKey } from '../config/schema';
import { ErrPluginUnavailable } from '../errors';
import type { UiSink } from '../exec/streaming';
import {
  type DetectedGroup,
  type DetectionPlan,
  detectInstalled,
  tracksPackages,
} from '../plugins/detect';
import { driftOf } from '../plugins/drift';
import { type Elevation, elevating } from '../plugins/elevation';
import { filterOutdated } from '../plugins/helpers';
import {
  type MutationMode,
  type PackageOutcome,
  type PackageOutcomeEntry,
  type PluginSummary,
  type UninstallOutcome,
  buildMutationReport,
  buildUninstallReport,
  outcomeWord,
  renderText,
  withheldLines,
} from '../plugins/mutation-report';
import {
  type AfterLister,
  type ApplistGroup,
  type ApplistWriteResult,
  type ApplyOptions,
  type BatchResult,
  MUTATE_VERBS,
  type MutateVerb,
  type PluginSetting,
  type PluginSettingStore,
  type PolicyStore,
  type PreferenceChange,
  type PreferenceStore,
  type PreferenceValues,
  type TrackChange,
  explicitRef,
  infoCommandLine,
  planInstall,
  pluginSetting,
  preferences,
  resolveInfoCommand,
  runBatch,
  runInfoCommand,
  selectionOf,
  skippedFromAll,
  trackGroups,
  untrackGroups,
  writePluginSetting,
  writePreference,
} from '../plugins/operations';
import type { DeferredPackage, PluginRun } from '../plugins/plugin-run';
import { errorMessage } from '../plugins/probe';
import {
  type PlanEnv,
  type RunPlan,
  type RunScope,
  applyRun,
  planInstallRun,
  planUpdateRun,
} from '../plugins/run';
import type {
  ElevatableOperation,
  ExecRunner,
  Logger,
  PackageInfo,
  PackageRef,
  PackageStatus,
  Plugin,
  PluginContext,
  SearchResult,
} from '../plugins/types';
import { pillsVariable, useRoundPills } from '../runtime';
import * as log from '../ui/log';
import { StreamSink } from '../ui/stream-sink';
import { DEFAULT_PILLS, type PillStyle } from '../ui/theme';
import { type BackendCheck, isProblem, problemText } from './checks';
import type { RescanOutcome } from './rescan';
import {
  type Row,
  type TableStore,
  type TrackedPackage,
  canTrack,
  rowKey,
  tableRows,
  trackedPackages,
} from './rows';
import { selfUpdateSaid } from './self-update';
import { ALL_TAB, type Tab, buildTabs } from './tabs';
import type { Availability, ScanOutcome } from './wizard';

/** How a line of a run reads. */
export type RunTone = 'step' | 'stream' | 'good' | 'warning' | 'bad';

/** One package's step of a run, which the Update window heads with a rule (#446). */
export interface RunStep {
  /** Its place in the run, from 1, and the run's steps. */
  readonly index: number;
  readonly total: number;
  /** What the verb does to it, as `Update` or `Install`. */
  readonly action: string;
  readonly name: string;
  /** The plugin that runs it, and the kind of package. */
  readonly backend: string;
  readonly kind: string;
  /** The row the step changes, so the window can show its versions. */
  readonly key: string;
}

/** One line a verb said, for the run window and the activity line. */
export interface RunLine {
  readonly tone: RunTone;
  /** Plain text: no ANSI, because the renderer styles it from {@link tone}. */
  readonly text: string;
  /** The step a `step` line starts, when it is one package's. */
  readonly step?: RunStep;
  /** The row a package's result line is about, so the Update window's queue can show how it went. */
  readonly key?: string;
}

/** A run's steps so far, and how many it has, so each step's place is the run's. */
interface StepCount {
  done: number;
  readonly total: number;
}

/** What a key asked the session to do. */
export type VerbRequest =
  | {
      /**
       * Install, update, reinstall, track, untrack or uninstall these rows. A
       * row the verb does not apply to is passed over: track takes the
       * untracked rows of a backend that can track, untrack the tracked rows,
       * and reinstall and uninstall the installed rows of a backend that can
       * uninstall (#534).
       */
      readonly verb: 'install' | 'update' | 'reinstall' | 'track' | 'untrack' | 'uninstall';
      readonly rows: readonly Row[];
    }
  | {
      /** Update the tracked packages on these backends that are outdated and that pins and skips allow. */
      readonly verb: 'update-all';
      readonly backends: readonly string[];
      /** The ALL tab also leaves out backends listed under skip.all (ADR 0037). */
      readonly composite?: boolean;
    }
  | {
      /** Track names under one backend's applist key. */
      readonly verb: 'track';
      readonly backend: string;
      readonly names: readonly string[];
      readonly subtype?: string;
    }
  | BundlePreview
  | {
      /** Update the bundle `ref` reaches: place what is absent, then upgrade (ADR 0063). */
      readonly verb: 'bundle-update';
      readonly ref: string;
    }
  | {
      /**
       * The first-run wizard's finish (#673, ADR 0096): track the accepted
       * lists in one save, which writes the applist even when there are
       * none, then install each bundle in turn.
       */
      readonly verb: 'setup';
      readonly groups: readonly DetectedGroup[];
      readonly bundles: readonly string[];
    }
  | {
      /**
       * The Refresh menu's rescan (#677): track the accepted lists in one
       * save, merged as `init` merges, as the wizard's finish does.
       */
      readonly verb: 'rescan';
      readonly groups: readonly DetectedGroup[];
    }
  | {
      /**
       * Update macup itself (ADR 0098), as `macup self-update` does: through
       * its install channel, or in place of a release binary (ADR 0069).
       */
      readonly verb: 'self-update';
    };

/** A bundle verb whose plan shows before it runs: what Enter on the preview runs. */
export type BundlePreview =
  | { readonly verb: 'bundle-install'; readonly plan: BundleInstallPlan }
  | { readonly verb: 'bundle-uninstall'; readonly plan: BackoutPlan };

/** What planning a bundle verb found: the preview to show, or why there is none. */
export type BundlePlanOutcome =
  | { readonly kind: 'ready'; readonly preview: BundlePreview }
  | { readonly kind: 'failed'; readonly reason: string };

/** What a search found: its results, or why it found none. */
export type SearchOutcome =
  | { readonly kind: 'found'; readonly results: readonly SearchResult[] }
  | { readonly kind: 'failed'; readonly reason: string };

/**
 * What the Info sidebar shows for a row (#497): what its backend's info
 * command printed, that the backend has no such command, or why it failed.
 */
export type InfoOutcome =
  | { readonly kind: 'shown'; readonly info: PackageInfo }
  | { readonly kind: 'none' }
  | { readonly kind: 'failed'; readonly reason: string };

/**
 * The package the Info sidebar shows (#497, #561): a table's row, an open
 * bundle's, or a search result, by what its info command needs.
 */
export type InfoSubject = Pick<Row, 'key' | 'backend' | 'name' | 'subtype'>;

/**
 * A row's info command worked out (#497, ADR 0094): the command line to show
 * while it runs, and the call that runs it. Or, as an outcome, that the
 * backend has no info command, or why the command could not be worked out.
 */
export type InfoResolution =
  | {
      readonly kind: 'resolved';
      /** The command as a person would type it: `brew info --cask iterm2`. */
      readonly command: string;
      /** Runs the command, once. Never rejects: a command that fails says why. */
      readonly run: () => Promise<InfoOutcome>;
    }
  | Exclude<InfoOutcome, { readonly kind: 'shown' }>;

/** What a verb left for the dashboard to draw. */
export interface VerbResult {
  /** A fresh check for each backend the verb changed, from the listing that judged it. */
  readonly checks: ReadonlyMap<string, BackendCheck>;
  /** The tabs and the tracked packages again, from the round the verb opened. */
  readonly applist?: { readonly tabs: Tab[]; readonly tracked: TrackedPackage[] };
  /** Whether a self-update put a newer macup on disk, so the top bar's button has no more to offer. */
  readonly selfUpdated?: boolean;
}

/** The applist a session reads and writes. */
export type SessionStore = TableStore & PolicyStore & PluginSettingStore & PreferenceStore;

/** The rounds a session reads the adopted set in (ADR 0093). */
export interface SessionRounds {
  /** The round `openDashboard` opened at startup, which printed the warnings. */
  readonly first: TrackedRound;
  /** Open the next round over the literal applist. Prints nothing, because the screen is up. */
  readonly next: () => Promise<TrackedRound>;
}

/** A plugin this OS supports, and whether its commands are on PATH (ADR 0099). */
export interface SupportedPlugin {
  readonly plugin: Plugin;
  readonly available: boolean;
}

/**
 * One plugin as the Settings window lists it (ADR 0099): its setting in the
 * applist, and whether it is Available, which the window shows beside it.
 */
export interface SettingsRow {
  readonly id: string;
  readonly setting: PluginSetting;
  readonly available: boolean;
}

/** What a change of setting left for the Dashboard to draw. */
export type SettingResult =
  | {
      readonly saved: true;
      /** The plugins the Dashboard shows now, one tab each, in registry order. */
      readonly plugins: readonly Plugin[];
      readonly applist: NonNullable<VerbResult['applist']>;
    }
  | { readonly saved: false; readonly error: string };

/** What a change of preference left for the Dashboard to draw (#698). */
export type PreferenceResult =
  | {
      readonly saved: true;
      /** Whether pills get rounded caps now, as the pill style and `MACUP_PILLS` decide. */
      readonly roundPills: boolean;
    }
  | { readonly saved: false; readonly error: string };

/** What a session runs its verbs with. */
export interface SessionDeps {
  /**
   * The backends, in registry order. Without {@link supported}, also every
   * plugin Settings lists, each Available.
   */
  readonly plugins: readonly Plugin[];
  /**
   * Every plugin this OS supports, in registry order, whether on PATH or not,
   * and disabled or not: the plugins Settings lists (ADR 0099). The session's
   * backends are the Available ones the applist does not disable.
   */
  readonly supported?: readonly SupportedPlugin[];
  /** The runner whose stream sink is {@link DashboardSession.sink}. */
  readonly exec: ExecRunner;
  readonly signal: AbortSignal;
  /** The literal applist, which `track` and `untrack` write. */
  readonly store: SessionStore;
  /**
   * Where the table and the plans read the adopted bundles over the literal
   * applist (#81). Absent, they read the literal store, and each bundle plan
   * opens its own set.
   */
  readonly rounds?: SessionRounds;
  /** Check one backend, as the table does. It is the listing after a verb. */
  readonly check: (plugin: Plugin) => Promise<BackendCheck>;
  /**
   * The verb's one pre-authorization over the backends about to act (ADR
   * 0040), asked before the first command. Resolves undefined when none of
   * them needs root for the verb. The dashboard suspends its renderer around
   * it, so sudo asks on the normal screen.
   */
  readonly authorize: (
    plugins: readonly Plugin[],
    verb: ElevatableOperation,
  ) => Promise<Elevation | undefined>;
  /** Where an update's Run record goes (ADR 0078). Absent, nothing is recorded. */
  readonly recordRun?: RecordRun;
  /** What the bundle operations read, but the plugin context, which the session gives them. */
  readonly bundles: Omit<BundleDeps, 'ctx'>;
  /**
   * Update macup itself, through the session's runner, so its output reaches
   * the Update window (ADR 0098). Absent, the `self-update` verb says it
   * cannot run.
   */
  readonly selfUpdate?: () => Promise<SelfUpdateResult>;
  /**
   * The environment, whose `MACUP_PILLS` outranks the applist's pill style
   * (ADR 0064). Absent, nothing outranks it.
   */
  readonly env?: NodeJS.ProcessEnv;
}

/** One applist write the session made, for the exit report. */
interface ApplistChange {
  readonly verb: 'track' | 'untrack';
  readonly key: ApplistKey;
  readonly names: readonly string[];
}

/** What each verb is doing while it runs, as the run window and the activity line say it. */
export const RUNNING: Readonly<Record<VerbRequest['verb'], string>> = {
  install: 'Installing',
  update: 'Updating',
  'update-all': 'Updating',
  reinstall: 'Reinstalling',
  track: 'Tracking',
  untrack: 'Untracking',
  uninstall: 'Uninstalling',
  'bundle-install': 'Installing',
  'bundle-update': 'Updating',
  'bundle-uninstall': 'Backing out',
  setup: 'Setting up',
  rescan: 'Tracking',
  'self-update': 'Updating macup',
};

/** How each package outcome reads in the run window, in the tone the report gives it. */
const OUTCOME_TONE: Readonly<Record<PackageOutcome, RunTone>> = {
  installed: 'good',
  updated: 'good',
  'already-present': 'stream',
  failed: 'bad',
  unavailable: 'bad',
  planned: 'step',
  deferred: 'warning',
  reverted: 'good',
  'not-reverted': 'warning',
  removed: 'good',
  kept: 'stream',
  disabled: 'stream',
};

/** What each batch verb does to a package, as a step's heading says it. */
const STEP_ACTION: Readonly<Record<MutateVerb, string>> = {
  install: 'Install',
  update: 'Update',
  uninstall: 'Uninstall',
};

/** Each plugin setting as the exit report says it: the applist key it writes. */
const SETTING_REPORT: Readonly<Record<PluginSetting, string>> = {
  enabled: 'enabled',
  'not-in-all': 'not in all (skip.all)',
  disabled: 'disabled (plugins.disabled)',
};

/** A preference change as the exit report says it: the applist key and its new value. */
const preferenceReport = (change: PreferenceChange): string =>
  change.key === 'pills'
    ? `Set ui.pills to ${change.value}`
    : `Set notify to ${change.value ? 'on' : 'off'}`;

/** One applist write, as the run window and the exit report say it. */
const writeText = ({ verb, key, names }: ApplistChange): string =>
  `${verb === 'track' ? 'Tracked in' : 'Untracked from'} ${key}: ${names.join(', ')}`;

/**
 * The dashboard's verbs for one session, and its record of what they did.
 * One verb runs at a time: the dashboard starts the next only after
 * {@link run} settles.
 */
export class DashboardSession {
  /** The `StreamSink` that feeds subprocess lines into the run window. */
  readonly sink: UiSink;
  private readonly listeners = new Set<(line: RunLine) => void>();
  private readonly runs: Record<MutationMode, PluginRun[]> = { install: [], update: [] };
  /** The packages an update held back for an open app, for the exit report. */
  private readonly deferred: DeferredPackage[] = [];
  private readonly writes: ApplistChange[] = [];
  /** Each setting Settings wrote, as the exit report says it (ADR 0099). */
  private readonly settingWrites: string[] = [];
  /** What each uninstall and reinstall removed, or failed to, for the exit report (#534). */
  private readonly removals: PackageOutcomeEntry<UninstallOutcome>[] = [];
  private readonly removalPlugins: PluginSummary[] = [];
  /** Each bundle verb's report, rendered for the exit report in the colour asked then. */
  private readonly bundleReports: ((color: boolean) => string)[] = [];
  /** What each self-update that changed macup said, for the exit report. */
  private readonly selfUpdates: string[] = [];
  private inFlight: Promise<unknown> = Promise.resolve();
  /** The info commands and the settings writes in flight, which run beside a verb rather than after it. */
  private readonly reading = new Set<Promise<unknown>>();
  private readonly ctx: PluginContext;
  /** The round open now. */
  private round: TrackedRound | undefined;

  constructor(private readonly deps: SessionDeps) {
    this.round = deps.rounds?.first;
    this.sink = new StreamSink({
      emitStream: (text) => this.say('stream', text),
      // A notice comes styled for the terminal. The run window styles its own.
      emitNotice: (text) => this.say('warning', stripVTControlCharacters(text).trim()),
    });
    // A plugin's own warnings go to the run window too: printed, they would draw
    // over the dashboard.
    const logger: Logger = {
      info: (m) => this.say('stream', m),
      warn: (m) => this.say('warning', m),
      error: (m) => this.say('bad', m),
      debug() {},
    };
    this.ctx = { exec: deps.exec, signal: deps.signal, log: logger };
  }

  /** Hear every line a verb says from now on. Returns the function that stops it. */
  listen(listener: (line: RunLine) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Run one verb. `checks` is what the table shows now, and an install or
   * update reads its before listing from it. `changing` hears the row key of
   * each package as the verb starts on it. Never rejects: a backend that fails
   * mid-verb is recorded, said in the run window, and keeps its last check.
   */
  run(
    request: VerbRequest,
    checks: ReadonlyMap<string, BackendCheck>,
    changing: (key: string) => void,
  ): Promise<VerbResult> {
    const work = this.dispatch(request, checks, changing).catch((err: unknown) => {
      this.say('bad', `${RUNNING[request.verb]} stopped. ${errorMessage(err)}`);
      return { checks: new Map() };
    });
    this.inFlight = work;
    return work;
  }

  /**
   * Search one backend's registry, scoped to `subtype` when it has one.
   * Never rejects: a backend that is missing or fails says why instead.
   */
  search(backend: string, query: string, subtype?: string): Promise<SearchOutcome> {
    const plugin = this.plugin(backend);
    const work = (async (): Promise<SearchOutcome> => {
      if (plugin?.search === undefined)
        return { kind: 'failed', reason: `Search is not available for ${backend}` };
      try {
        await plugin.check(this.ctx);
        return {
          kind: 'found',
          results: await plugin.search(this.ctx, query, subtype === undefined ? {} : { subtype }),
        };
      } catch (err) {
        const onPath = (cmd: string) => this.deps.exec.onPath(cmd);
        return { kind: 'failed', reason: problemText(plugin, err, onPath, 'search') };
      }
    })();
    this.inFlight = work;
    return work;
  }

  /**
   * Plan a bundle install or back-out of `ref` for its preview (ADR 0057):
   * resolve, read `state.yaml` and probe each target. Runs nothing that
   * changes the machine. It plans against the round's adopted set, so Enter
   * acts on the set the preview showed (ADR 0093). An install of a remote the
   * cache does not hold fetches it into the cache first, as `bundle install`
   * does (ADR 0082 decision 5), and the cache keeps it after Escape. Never
   * rejects: a reference that does not resolve, or a back-out of a bundle
   * that is not adopted, says why.
   */
  planBundle(verb: BundlePreview['verb'], ref: string): Promise<BundlePlanOutcome> {
    const deps = this.bundleDeps();
    const set = this.round?.set;
    const work = (async (): Promise<BundlePlanOutcome> => {
      try {
        const preview: BundlePreview =
          verb === 'bundle-install'
            ? { verb, plan: await planBundleInstall(ref, deps, {}, set) }
            : { verb, plan: await planBackout(ref, deps, {}, set) };
        return { kind: 'ready', preview };
      } catch (err) {
        return { kind: 'failed', reason: errorMessage(err) };
      }
    })();
    this.inFlight = work;
    return work;
  }

  /**
   * Whether the wizard's plugin `id` can run here (#673): its `check()`, the
   * probe's first step (ADR 0050). An unavailable plugin's reason says what
   * is missing and how to install it. Any other failure leaves it available,
   * and its scan says why. Never rejects.
   */
  availability(id: string): Promise<Availability> {
    const plugin = this.wizardPlugin(id);
    return this.read(
      (async (): Promise<Availability> => {
        if (plugin === undefined)
          return { kind: 'unavailable', reason: `macup has no ${id} plugin` };
        try {
          await plugin.check(this.ctx);
        } catch (err) {
          if (err instanceof ErrPluginUnavailable)
            return { kind: 'unavailable', reason: err.reason };
        }
        return { kind: 'available' };
      })(),
    );
  }

  /**
   * Scan plugin `id` for what is installed, as `macup init` does (ADR 0047,
   * ADR 0051), for the wizard (#673). Its lists are whole: a plugin with a
   * subtype that fails to answer is failed, so no part of its list is
   * offered. Changes nothing on the machine. Never rejects.
   */
  scan(id: string): Promise<ScanOutcome> {
    return this.detect(this.wizardPlugin(id), id, (plan) => {
      const problem = [...plan.unavailable, ...plan.failed][0];
      if (problem !== undefined) return { kind: 'failed', reason: problem.reason };
      return { kind: 'found', groups: plan.groups };
    });
  }

  /**
   * Scan the Dashboard's plugin `id` for what is installed and not tracked
   * yet, for the Refresh menu's rescan (#677): {@link scan}'s lists, each cut
   * to the names the round's set does not track, by the drift `init` reads
   * (ADR 0047), and a list left empty dropped. A plugin that cannot run here
   * is unavailable, which the rescan leaves out. Never rejects.
   */
  rescan(id: string): Promise<RescanOutcome> {
    return this.detect(this.plugin(id), id, (plan) => {
      if (plan.unavailable.length > 0) return { kind: 'unavailable' };
      const problem = plan.failed[0];
      if (problem !== undefined) return { kind: 'failed', reason: problem.reason };
      const additions = new Map(driftOf(plan, this.tracked).perKey.map((d) => [d.key, d]));
      const groups = plan.groups
        .map((g) => ({ ...g, names: additions.get(g.key)?.additions ?? [] }))
        .filter((g) => g.names.length > 0);
      return { kind: 'found', groups };
    });
  }

  // One plugin's detection, as `init` runs it, judged by `judge`. Changes
  // nothing on the machine, and a throw is the scan's failure.
  private detect<T extends RescanOutcome>(
    plugin: Plugin | undefined,
    id: string,
    judge: (plan: DetectionPlan) => T,
  ): Promise<T | Extract<ScanOutcome, { kind: 'failed' }>> {
    return this.read(
      (async () => {
        if (plugin === undefined)
          return { kind: 'failed', reason: `macup has no ${id} plugin` } as const;
        try {
          return judge(await detectInstalled([plugin], this.ctx));
        } catch (err) {
          return { kind: 'failed', reason: errorMessage(err) } as const;
        }
      })(),
    );
  }

  /**
   * The plugins the wizard offers (#673): every built-in that tracks
   * packages, unfiltered by PATH as the bundle verbs' set is, so a plugin
   * whose command is missing shows as unavailable rather than not at all. A
   * disabled plugin is left out (ADR 0099).
   */
  wizardPlugins(): readonly Plugin[] {
    const off = new Set(this.disabledPlugins());
    return pluginsOf(this.deps.bundles).filter(
      (p) => tracksPackages(p.manifest) && !off.has(p.manifest.id),
    );
  }

  /** The ids of the plugins the applist disables, which the wizard names (ADR 0099). */
  disabledPlugins(): readonly string[] {
    return this.deps.store.disabledPlugins();
  }

  /**
   * The backends the Dashboard shows, one tab each, in registry order: the
   * Available plugins the applist does not disable, as Settings leaves them.
   */
  plugins(): readonly Plugin[] {
    const off = new Set(this.disabledPlugins());
    return this.supported()
      .filter(({ plugin, available }) => available && !off.has(plugin.manifest.id))
      .map(({ plugin }) => plugin);
  }

  /** The rows Update all can change, for its count, confirmation and queue. */
  updateAllRows(
    tracked: readonly TrackedPackage[],
    checks: ReadonlyMap<string, BackendCheck>,
    tab: string,
  ): Row[] {
    const excluded = tab === ALL_TAB ? skippedFromAll(this.tracked) : undefined;
    const plugins = this.plugins().filter(({ manifest: { id } }) =>
      tab === ALL_TAB ? !excluded?.has(id) : tab === id,
    );
    const eligible = new Map<string, BackendCheck>();
    for (const plugin of plugins) {
      const id = plugin.manifest.id;
      const { upgradable, pinUnenforceable } = selectionOf(
        plugin,
        loadedStatuses(checks, id),
        this.tracked,
      );
      eligible.set(id, { state: 'loaded', statuses: [...upgradable, ...pinUnenforceable] });
    }
    return tableRows(plugins, tracked, eligible, tab).filter((row) => row.state === 'outdated');
  }

  /** Every plugin Settings lists, in registry order, each with its setting (ADR 0099). */
  settings(): readonly SettingsRow[] {
    return this.supported().map(({ plugin, available }) => ({
      id: plugin.manifest.id,
      setting: pluginSetting(this.deps.store, plugin.manifest.id),
      available,
    }));
  }

  /**
   * Give plugin `id` a setting, written to the applist at once (ADR 0099).
   * The Dashboard asks only while no verb runs. A write that fails leaves the
   * setting as it was, and says why. {@link settled} waits for the write.
   */
  setPlugin(id: string, setting: PluginSetting): Promise<SettingResult> {
    return this.read(
      writePluginSetting(this.deps.store, id, setting).then((result): SettingResult => {
        if (!result.saved) return { saved: false, error: errorMessage(result.error) };
        if (result.changed) this.settingWrites.push(`Set ${id} to ${SETTING_REPORT[setting]}`);
        return { saved: true, plugins: this.plugins(), applist: this.applistNow() };
      }),
    );
  }

  /** The theme, the pill style and `notify` as the applist holds them, or their defaults (#698). */
  preferences(): PreferenceValues {
    return preferences(this.deps.store);
  }

  /** The pill style `MACUP_PILLS` holds for this run, which outranks the applist's (ADR 0064). */
  pillsVariable(): PillStyle | undefined {
    return pillsVariable(this.deps.env ?? {});
  }

  /**
   * Write the pill style or `notify` to the applist at once (#698). The
   * Dashboard asks only while no verb runs. A write that fails leaves the
   * value as it was, and says why. {@link settled} waits for the write.
   */
  setPreference(change: PreferenceChange): Promise<PreferenceResult> {
    return this.read(
      writePreference(this.deps.store, change).then((result): PreferenceResult => {
        if (!result.saved) return { saved: false, error: errorMessage(result.error) };
        if (result.changed) this.settingWrites.push(preferenceReport(change));
        const pills = this.deps.store.uiPills() ?? DEFAULT_PILLS;
        return { saved: true, roundPills: useRoundPills(this.deps.env ?? {}, pills) };
      }),
    );
  }

  private supported(): readonly SupportedPlugin[] {
    return this.deps.supported ?? this.deps.plugins.map((plugin) => ({ plugin, available: true }));
  }

  private wizardPlugin(id: string): Plugin | undefined {
    return this.wizardPlugins().find((p) => p.manifest.id === id);
  }

  /**
   * Work out the info command of `subject`'s backend (#497), for the ref the
   * listing in `checks` drew it from, or the ref its name and subtype make
   * when no listing holds it, as for a search result (#561). The command
   * runs only when the resolution's `run` is called, so the Info sidebar
   * shows it first (ADR 0094). Runs beside a verb, since it changes nothing.
   * Never rejects: a backend with no info command, or one that cannot name
   * the package, says so.
   */
  resolveInfo(
    subject: InfoSubject,
    checks: ReadonlyMap<string, BackendCheck>,
  ): Promise<InfoResolution> {
    const plugin = this.plugin(subject.backend);
    if (plugin?.infoCommand === undefined) return Promise.resolve({ kind: 'none' });
    const listed = loadedStatuses(checks, subject.backend).find(
      (s) => rowKey(subject.backend, s.ref.kind, s.ref.name) === subject.key,
    )?.ref;
    const ref = listed ?? explicitRef(plugin, subject.name, subject.subtype);
    const failed = (err: unknown): Extract<InfoOutcome, { kind: 'failed' }> => {
      const onPath = (cmd: string) => this.deps.exec.onPath(cmd);
      return { kind: 'failed', reason: problemText(plugin, err, onPath, 'info') };
    };
    return this.read(
      resolveInfoCommand(plugin, this.ctx, ref).then(
        (command): InfoResolution => ({
          kind: 'resolved',
          command: infoCommandLine(command),
          run: () =>
            this.read(
              runInfoCommand(this.ctx, command).then(
                (info): InfoOutcome => ({ kind: 'shown', info }),
                failed,
              ),
            ),
        }),
        failed,
      ),
    );
  }

  /** `work`, kept in flight until it settles, so {@link settled} waits for it. */
  private read<T>(work: Promise<T>): Promise<T> {
    this.reading.add(work);
    void work.then(() => this.reading.delete(work));
    return work;
  }

  /**
   * Resolves once the verb or search in flight, if any, and every info
   * command and settings write have finished, a command run after its
   * resolution among them.
   */
  async settled(): Promise<void> {
    // A command's run starts as its resolution lands, so wait again until none is left.
    do await Promise.all([this.inFlight, ...this.reading]);
    while (this.reading.size > 0);
  }

  /**
   * Print the session's report to scrollback: the applist writes, then the
   * uninstall, install and update reports. Prints nothing when no verb acted
   * on a package and the applist was not written.
   */
  printReport(color: boolean, print: (text: string) => void = log.print): void {
    const p = log.paint(color);
    const blocks: string[] = [];
    const written = [...this.writes.map(writeText), ...this.settingWrites];
    if (written.length > 0) {
      blocks.push(written.map((text) => `  ${p.good(log.GLYPHS.success)} ${text}`).join('\n'));
    }
    if (this.removals.length > 0) {
      const report = buildUninstallReport(this.removalPlugins, this.removals);
      blocks.push(`${log.header('uninstall', undefined, color)}\n${renderText(report, { color })}`);
    }
    for (const mode of ['install', 'update'] as const) {
      const deferred = mode === 'update' ? this.deferred : [];
      if (this.runs[mode].length === 0 && deferred.length === 0) continue;
      const report = buildMutationReport(mode, this.runs[mode], { deferred });
      blocks.push(`${log.header(mode, undefined, color)}\n${renderText(report, { color })}`);
    }
    for (const render of this.bundleReports) blocks.push(render(color));
    if (this.selfUpdates.length > 0) {
      blocks.push(
        this.selfUpdates.map((text) => `  ${p.good(log.GLYPHS.success)} ${text}`).join('\n'),
      );
    }
    if (blocks.length > 0) print(blocks.join('\n\n'));
  }

  private say(tone: RunTone, text: string, step?: RunStep, key?: string): void {
    const line: RunLine = {
      tone,
      text,
      ...(step === undefined ? {} : { step }),
      ...(key === undefined ? {} : { key }),
    };
    for (const listener of this.listeners) listener(line);
  }

  private plugin(id: string): Plugin | undefined {
    return this.plugins().find((p) => p.manifest.id === id);
  }

  // What the table and the plans read: the applist with the round's adopted bundles over it.
  private get tracked(): TableStore & PolicyStore {
    return this.round?.view ?? this.deps.store;
  }

  // The backends these ids name, in registry order.
  private backends(ids: Iterable<string>): Plugin[] {
    const wanted = new Set(ids);
    return this.plugins().filter((p) => wanted.has(p.manifest.id));
  }

  // The rows of each backend and subtype, in table order.
  private groups(rows: readonly Row[]): ApplistGroup[] {
    const out = new Map<string, ApplistGroup & { names: string[] }>();
    for (const row of rows) {
      const plugin = this.plugin(row.backend);
      if (plugin === undefined) continue;
      const id = `${row.backend}\0${row.subtype ?? ''}`;
      const group = out.get(id) ?? { plugin, subtype: row.subtype, names: [] };
      group.names.push(row.name);
      out.set(id, group);
    }
    return [...out.values()];
  }

  private async dispatch(
    request: VerbRequest,
    checks: ReadonlyMap<string, BackendCheck>,
    changing: (key: string) => void,
  ): Promise<VerbResult> {
    const listing = (id: string) => loadedStatuses(checks, id);

    switch (request.verb) {
      case 'update': {
        // The marked rows' own refs, from the listing that drew them.
        const keys = new Set(request.rows.filter((r) => r.state === 'outdated').map((r) => r.key));
        const refs = new Map<string, PackageRef[]>();
        for (const { manifest } of this.plugins()) {
          const id = manifest.id;
          const marked = listing(id)
            .filter((s) => keys.has(rowKey(id, s.ref.kind, s.ref.name)))
            .map((s) => s.ref);
          if (marked.length > 0) refs.set(id, marked);
        }
        return this.update(this.backends(refs.keys()), { refs }, listing, changing);
      }
      case 'update-all':
        return this.update(
          this.backends(request.backends),
          request.composite ? { composite: true } : {},
          listing,
          changing,
        );
      case 'install': {
        const missing = request.rows.filter((r) => r.tracked && r.state === 'not-installed');
        const refs = new Map<string, PackageRef[]>();
        for (const { plugin, subtype, names } of this.groups(missing)) {
          const plan = await planInstall(plugin, async () => this.tracked, { names, subtype });
          const id = plugin.manifest.id;
          refs.set(id, [...(refs.get(id) ?? []), ...plan.refs]);
        }
        const backends = this.backends(refs.keys());
        const listings = new Map(backends.map((p) => [p.manifest.id, listing(p.manifest.id)]));
        const plan = await planInstallRun(
          backends,
          { refs, listings },
          { healthCheck: false },
          this.planEnv(),
        );
        return this.apply(plan, changing);
      }
      // A selection's groups save once together, so a failed save or an
      // ambiguous name in one group leaves every group as it was (#408, #441).
      case 'untrack': {
        const groups = this.groups(request.rows.filter((r) => r.tracked));
        return this.afterWrite(await this.write('untrack', groups));
      }
      case 'track': {
        if ('rows' in request) {
          const untracked = request.rows.filter((r) => !r.tracked);
          const groups = this.groups(untracked).filter((g) => canTrack(g.plugin));
          return this.afterWrite(await this.write('track', groups));
        }
        const plugin = this.plugin(request.backend);
        const wrote =
          plugin !== undefined &&
          (await this.write('track', [{ plugin, subtype: request.subtype, names: request.names }]));
        return this.afterWrite(wrote);
      }
      case 'uninstall':
      case 'reinstall':
        return this.remove(request.verb, request.rows, listing, changing);
      case 'bundle-install':
        return this.afterBundle(() => this.bundleInstall(request.plan));
      case 'bundle-uninstall':
        return this.afterBundle(() => this.bundleBackout(request.plan));
      case 'bundle-update':
        return this.afterBundle(() => this.bundleUpdate(request.ref));
      case 'setup':
        return this.setup(request.groups, request.bundles);
      case 'rescan':
        return this.setup(request.groups, []);
      case 'self-update':
        return this.selfUpdate();
    }
  }

  // macup's own update (ADR 0098). The runner streams the manager's output
  // to the Update window, and a failure throws, which `run` says as stopped.
  private async selfUpdate(): Promise<VerbResult> {
    const update = this.deps.selfUpdate;
    if (update === undefined) throw new Error('This copy of macup cannot update itself.');
    this.say('step', 'Update macup');
    const { updated, text } = selfUpdateSaid(await update());
    this.say(updated ? 'good' : 'stream', text);
    if (updated) this.selfUpdates.push(text);
    return { checks: new Map(), selfUpdated: updated };
  }

  // The wizard's finish (#673): the accepted lists in one save, merged into
  // the applist as `init` merges, then each bundle planned against the round
  // the write opened and installed. A failed save installs nothing, and a
  // bundle that fails to plan says why and leaves the others to run. The
  // rescan (#677) is the same save with no bundle.
  private async setup(
    found: readonly DetectedGroup[],
    bundles: readonly string[],
  ): Promise<VerbResult> {
    // The wizard scans its plugins and the rescan the Dashboard's (#677), so
    // a group's plugin is looked up in both.
    const plugins = [...this.wizardPlugins(), ...this.plugins()];
    const groups = found.flatMap((g): ApplistGroup[] => {
      const plugin = plugins.find((p) => p.manifest.id === g.pluginId);
      return plugin === undefined ? [] : [{ plugin, subtype: g.subtype, names: g.names }];
    });
    const result = await this.writeSetup(groups);
    if (!result.saved) {
      this.say('bad', `Could not save the applist: ${errorMessage(result.error)}`);
      return { checks: new Map() };
    }
    // One line a package, as an install says each, so the Update window's
    // summary counts packages.
    if (groups.length > 0) this.say('step', `Tracking what the scan found${log.GLYPHS.ellipsis}`);
    for (const staged of result.change) {
      if (staged.added.length === 0) continue;
      this.writes.push({ verb: 'track', key: staged.key, names: staged.added });
      for (const name of staged.added) this.say('good', `Tracked: ${name} in ${staged.key}`);
    }
    await this.nextRound();
    const touched = new Set(groups.map((g) => g.plugin.manifest.id));
    for (const ref of bundles) {
      try {
        const plan = await planBundleInstall(ref, this.bundleDeps(), {}, this.round?.set);
        for (const plugin of await this.bundleInstall(plan)) touched.add(plugin.manifest.id);
      } catch (err) {
        this.say('bad', `Failed: ${ref} did not install. ${errorMessage(err)}`);
      } finally {
        await this.nextRound();
      }
    }
    const fresh = new Map<string, BackendCheck>();
    for (const plugin of this.backends(touched)) {
      fresh.set(plugin.manifest.id, await this.deps.check(plugin));
    }
    return { checks: fresh, applist: this.applistNow() };
  }

  // The accepted lists in one save, or, with none, an empty applist when
  // there is no file yet, so the wizard does not open at the next run.
  private async writeSetup(
    groups: readonly ApplistGroup[],
  ): Promise<ApplistWriteResult<TrackChange[]>> {
    const { store } = this.deps;
    if (groups.length > 0) return trackGroups(store, groups);
    try {
      return {
        saved: true,
        change: [],
        changed: (await store.save('setup', { create: true })).changed,
      };
    } catch (error) {
      store.discard();
      return { saved: false, error };
    }
  }

  // The bundle operations' deps, with the session's context, so a plugin's
  // lines go to the run window.
  private bundleDeps(): BundleDeps {
    return { ...this.deps.bundles, disabled: this.disabledPlugins(), ctx: this.ctx };
  }

  // Install a previewed plan's absent packages under the one authorization
  // asked at the confirmation, before any command (ADR 0040).
  private async bundleInstall(plan: BundleInstallPlan): Promise<readonly Plugin[]> {
    const deps = this.bundleDeps();
    const elevation = await this.deps.authorize(placingPlugins(plan), 'install');
    const bundle = plan.portable ?? plan.name;
    this.say('step', `${RUNNING['bundle-install']} ${bundle}${log.GLYPHS.ellipsis}`);
    const { report, surplus } = await applyBundleInstall(plan, deps, withElevation(elevation));
    this.sayEntries(report.packages);
    this.saySurplus(bundle, surplus);
    this.keepBundleReport(`bundle install ${bundle}`, (color) =>
      [
        bundleReportText(report, pluginsOf(deps), color),
        ...surplusSection(bundle, surplus, pluginsOf(deps), color),
      ].join('\n'),
    );
    return plan.targets.map((t) => t.plugin);
  }

  // Back a previewed plan out. A plugin that needs root to remove, such as
  // the App Store's, is authorized before any command (ADR 0040).
  private async bundleBackout(plan: BackoutPlan): Promise<readonly Plugin[]> {
    const deps = this.bundleDeps();
    const elevation = await this.deps.authorize(plan.elevating, 'uninstall');
    this.say('step', `${RUNNING['bundle-uninstall']} ${plan.bundle}${log.GLYPHS.ellipsis}`);
    const report = await applyBackout(plan, deps, withElevation(elevation));
    this.sayEntries(report.packages);
    this.keepBundleReport(`bundle uninstall ${plan.bundle}`, (color) =>
      bundleReportText(report, pluginsOf(deps), color),
    );
    return plan.targets.flatMap((t) => (t.plugin === undefined ? [] : [t.plugin]));
  }

  // Plan and run a bundle update. Root is asked for the place phase's
  // install, else the upgrade's, as `bundle update` asks (ADR 0040). Its
  // upgrade phase is an Update run, so it defers open apps and writes the
  // Run record, and its withheld buckets are said with the outcomes.
  private async bundleUpdate(ref: string): Promise<readonly Plugin[]> {
    const deps = this.bundleDeps();
    const plan = await planBundleUpdate(ref, deps, {}, this.round?.set);
    const elevation =
      (await this.deps.authorize(placingPlugins(plan.place), 'install')) ??
      (await this.deps.authorize(upgradingPlugins(plan), 'update'));
    const bundle = plan.place.portable ?? plan.place.name;
    this.say('step', `${RUNNING['bundle-update']} ${bundle}${log.GLYPHS.ellipsis}`);
    const result = await applyBundleUpdate(plan, deps, {
      ...withElevation(elevation),
      ...(this.deps.recordRun ? { recordRun: this.deps.recordRun } : {}),
    });
    for (const withheld of result.withheld) {
      for (const line of withheldLines(withheld, `${withheld.pluginId}: `))
        this.say('warning', line);
    }
    this.sayEntries([...result.place.packages, ...result.upgrade.packages]);
    const surplus = result.surplus.map((s) => s.record);
    this.saySurplus(bundle, surplus);
    this.keepBundleReport(`bundle update ${bundle}`, (color) =>
      [
        updateTable(result, pluginsOf(deps), color),
        ...surplusSection(bundle, surplus, pluginsOf(deps), color),
      ].join('\n'),
    );
    return plan.place.targets.map((t) => t.plugin);
  }

  // What macup installed for the bundle that it no longer lists (ADR 0063).
  // The dashboard leaves it installed: `macup bundle update --prune` removes it.
  private saySurplus(bundle: string, surplus: readonly PackageRecord[]): void {
    if (surplus.length === 0) return;
    this.say('warning', `No longer in ${bundle}: ${surplus.map((r) => r.name).join(', ')}`);
  }

  private keepBundleReport(title: string, render: (color: boolean) => string): void {
    this.bundleReports.push((color) => `${log.header(title, undefined, color)}\n${render(color)}`);
  }

  // A bundle verb writes `bundles:` and `state.yaml`, so the next round
  // opens after it, even when it stopped part way (ADR 0093). Then each
  // backend it touched that the dashboard shows is checked again, so its tab
  // and the bundle's counts show the machine as it is now.
  private async afterBundle(verb: () => Promise<readonly Plugin[]>): Promise<VerbResult> {
    let touched: readonly Plugin[];
    try {
      touched = await verb();
    } finally {
      await this.nextRound();
    }
    const fresh = new Map<string, BackendCheck>();
    for (const { manifest } of touched) {
      const plugin = this.plugin(manifest.id);
      if (plugin !== undefined && !fresh.has(manifest.id)) {
        fresh.set(manifest.id, await this.deps.check(plugin));
      }
    }
    return { checks: fresh, applist: this.applistNow() };
  }

  // Open the next round, when the session reads in rounds.
  private async nextRound(): Promise<void> {
    if (this.deps.rounds !== undefined) this.round = await this.deps.rounds.next();
  }

  // The tabs and the tracked rows, from the round open now.
  private applistNow(): NonNullable<VerbResult['applist']> {
    const plugins = this.plugins();
    const store = this.tracked;
    return { tabs: buildTabs(plugins, store), tracked: trackedPackages(plugins, store) };
  }

  // What an install or update plans with: the session's context and the
  // tracked store. The table's listing stands in for each backend's probe.
  private planEnv(): PlanEnv {
    const store = this.tracked;
    return {
      ctx: () => this.ctx,
      openStore: async () => store,
      onFindOpenApps: (find) => {
        this.say('step', `Checking for open apps${log.GLYPHS.ellipsis}`);
        return find();
      },
    };
  }

  // Plan an Update run from the table's listing, the verb's outdated rows of
  // it, and say what it withholds and defers before it runs. The health
  // check stays off, as in `macup all update`.
  private async update(
    backends: readonly Plugin[],
    scope: RunScope,
    listing: (id: string) => readonly PackageStatus[],
    changing: (key: string) => void,
  ): Promise<VerbResult> {
    const listings = new Map(
      backends.map((p) => [p.manifest.id, filterOutdated(listing(p.manifest.id), true)]),
    );
    const plan = await planUpdateRun(
      backends,
      { ...scope, listings },
      { healthCheck: false },
      this.planEnv(),
    );
    for (const id of plan.excluded) this.say('warning', `Excluded by skip.all: ${id}`);
    for (const { plugin, withheld } of plan.backends) {
      for (const line of withheldLines(withheld, `${plugin.manifest.id}: `))
        this.say('warning', line);
    }
    this.deferred.push(...plan.deferred);
    this.sayEntries(buildMutationReport('update', [], { deferred: plan.deferred }).packages);
    return this.apply(plan, changing);
  }

  // Apply an Install run or Update run: one authorization, the Run record,
  // then each backend's batch, listed after through the dashboard's own
  // check, so the backend is listed once and the check is the one the table
  // shows next. Each backend's outcome is said and kept as its batch ends. A
  // run cut short by the quit keeps the backends that ended, and each one
  // that had not is failed with the reason.
  private async apply(plan: RunPlan, changing: (key: string) => void): Promise<VerbResult> {
    const { verb } = plan;
    const fresh = new Map<string, BackendCheck>();
    const ended = new Set<string>();
    let begun = false;
    // Steps count across the run, not per backend, so `3 / 11` is the
    // run's place and the Update window's progress reads it (#718 follow-up).
    const count: StepCount = { done: 0, total: plan.count };
    try {
      await applyRun(plan, {
        ctx: () => this.ctx,
        authorize: this.deps.authorize,
        ...(this.deps.recordRun ? { recordRun: this.deps.recordRun } : {}),
        listAfter: this.listAfter(fresh),
        progress: {
          begin: () => {
            begun = true;
          },
          onAttempt: (plugin, ref, index, total, attempt) =>
            this.attempt(plugin, verb, changing, count)(ref, index, total, attempt),
          onRun: (run) => {
            ended.add(run.pluginId);
            if (run.refs.length > 0) this.record(verb, run);
          },
        },
      });
    } catch (err) {
      if (!begun) throw err;
      for (const { plugin, refs } of plan.backends) {
        const pluginId = plugin.manifest.id;
        if (ended.has(pluginId) || refs.length === 0) continue;
        this.record(verb, { kind: 'failed', pluginId, refs, reason: errorMessage(err) });
      }
    }
    if (plan.count === 0) this.say('warning', 'Nothing to do');
    return { checks: fresh };
  }

  // Uninstall the rows' packages through each backend's `uninstall` (ADR
  // 0039, #534), and for a reinstall install the ones it removed again, from
  // the same refs. The applist is left as it was, so a later Install puts a
  // tracked package back. Root is asked for once, before the first command,
  // and only where a backend needs it. Each batch is listed after through
  // the dashboard's own check, the one the table shows next.
  private async remove(
    verb: 'uninstall' | 'reinstall',
    rows: readonly Row[],
    listing: (id: string) => readonly PackageStatus[],
    changing: (key: string) => void,
  ): Promise<VerbResult> {
    const keys = new Set(rows.map((r) => r.key));
    const targets = this.plugins().flatMap((plugin) => {
      const id = plugin.manifest.id;
      if (!canRemove(plugin)) return [];
      const refs = listing(id)
        .filter((s) => s.installed && keys.has(rowKey(id, s.ref.kind, s.ref.name)))
        .map((s) => s.ref);
      return refs.length === 0 ? [] : [{ plugin, refs }];
    });
    if (targets.length === 0) {
      this.say('warning', 'Nothing to do');
      return { checks: new Map() };
    }
    const plugins = targets.map((t) => t.plugin);
    const removing = await this.elevation(plugins, 'uninstall');
    const placing = verb === 'reinstall' ? await this.elevation(plugins, 'install') : undefined;
    const fresh = new Map<string, BackendCheck>();
    const listAfter = this.listAfter(fresh);
    for (const { plugin, refs } of targets) {
      const id = plugin.manifest.id;
      const removed = await runBatch(plugin, this.ctx, 'uninstall', refs, {
        before: listing(id),
        listAfter,
        onAttempt: this.attempt(plugin, 'uninstall', changing),
        ...(removing === undefined ? {} : { elevation: removing }),
      });
      const gone = this.recordRemoval(plugin, refs, removed);
      if (verb === 'uninstall' || gone.length === 0) continue;
      const placed = await runBatch(plugin, this.ctx, 'install', gone, {
        before: removed.after ?? [],
        listAfter,
        healthCheck: false,
        onAttempt: this.attempt(plugin, 'install', changing),
        ...(placing === undefined ? {} : { elevation: placing }),
      });
      this.record('install', placed.run);
    }
    return { checks: fresh };
  }

  // The verb's one authorization over the backends that need root for it, or
  // undefined when none does.
  private async elevation(
    plugins: readonly Plugin[],
    verb: ElevatableOperation,
  ): Promise<Elevation | undefined> {
    const needRoot = elevating(plugins, verb);
    return needRoot.length > 0 ? this.deps.authorize(needRoot, verb) : undefined;
  }

  // Lists a backend after its batch through the dashboard's own check, so the
  // backend is listed once and the check is the one the table shows next,
  // which `fresh` keeps.
  private listAfter(fresh: Map<string, BackendCheck>): AfterLister {
    return async (plugin) => {
      const checked = await this.deps.check(plugin);
      fresh.set(plugin.manifest.id, checked);
      return checked.state === 'loaded' ? checked.statuses : { error: reasonOf(checked) };
    };
  }

  // Each package's step of a batch, said in the run window as it starts, and the
  // row it changes, which the cursor follows. With `count`, the step's place
  // is the run's, else the batch's.
  private attempt(
    plugin: Plugin,
    verb: MutateVerb,
    changing: (key: string) => void,
    count?: StepCount,
  ): NonNullable<ApplyOptions['onAttempt']> {
    return async (ref, batchIndex, batchTotal, run) => {
      if (count !== undefined) count.done += 1;
      const index = count?.done ?? batchIndex;
      const total = count?.total ?? batchTotal;
      const key = rowKey(plugin.manifest.id, ref.kind, ref.name);
      changing(key);
      this.say(
        'step',
        `${index}/${total} ${MUTATE_VERBS[verb].label} ${ref.name}${log.GLYPHS.ellipsis}`,
        {
          index,
          total,
          action: STEP_ACTION[verb],
          name: ref.name,
          backend: plugin.manifest.id,
          kind: ref.kind,
          key,
        },
      );
      await run();
    };
  }

  // Judge each removal by the verdict the bundle back-out shares (#572).
  // The uninstall report has no `refused`, so a refused ref is failed with
  // the backend's message. Says each outcome, keeps it for the exit report,
  // and returns the refs that are gone.
  private recordRemoval(
    plugin: Plugin,
    refs: readonly PackageRef[],
    batch: BatchResult,
  ): PackageRef[] {
    const pluginId = plugin.manifest.id;
    const gone: PackageRef[] = [];
    const entries = refs.map((ref): PackageOutcomeEntry<UninstallOutcome> => {
      const verdict = removalVerdict(plugin, ref, batch);
      if (verdict.outcome !== 'removed') {
        return { pluginId, ref, outcome: 'failed', detail: verdict.detail };
      }
      gone.push(ref);
      return { pluginId, ref, outcome: 'removed' };
    });
    this.removalPlugins.push(
      batch.run.kind === 'failed'
        ? { pluginId, status: 'failed', reason: batch.run.reason }
        : { pluginId, status: 'ran' },
    );
    this.removals.push(...entries);
    this.sayEntries(entries);
    return gone;
  }

  // An applist verb changes nothing on the machine, so no backend is checked
  // again. When it wrote, the next round opens, because the adopted set
  // judges a back-out's keep reasons by the applist's lists, and the tabs and
  // the tracked rows are read from it.
  private async afterWrite(wrote: boolean): Promise<VerbResult> {
    if (!wrote) return { checks: new Map() };
    await this.nextRound();
    return { checks: new Map(), applist: this.applistNow() };
  }

  // Keep the run for the exit report, and say each package's outcome in the
  // run window in its display words, the backend's message on the line below.
  private record(mode: MutationMode, run: PluginRun): void {
    this.runs[mode].push(run);
    this.sayEntries(buildMutationReport(mode, [run]).packages);
  }

  // Each package's outcome in its display words, and the first line of its
  // detail below it: a backend's message, or why a back-out kept it.
  private sayEntries(entries: readonly PackageOutcomeEntry[]): void {
    for (const entry of entries) {
      this.say(
        OUTCOME_TONE[entry.outcome],
        `${log.capital(outcomeWord(entry.outcome))}: ${entry.ref.name}`,
        undefined,
        rowKey(entry.pluginId, entry.ref.kind, entry.ref.name),
      );
      const detail = entry.detail?.split('\n')[0];
      if (detail !== undefined && detail !== '') this.say('stream', detail);
    }
  }

  // One applist save over these groups, each group's change recorded when it
  // changed the applist. True when any did.
  private async write(
    verb: 'track' | 'untrack',
    groups: readonly ApplistGroup[],
  ): Promise<boolean> {
    if (groups.length === 0) return false;
    const { store } = this.deps;
    const result =
      verb === 'track' ? await trackGroups(store, groups) : await untrackGroups(store, groups);
    if (!result.saved) {
      this.say('bad', `Could not save the applist: ${errorMessage(result.error)}`);
      return false;
    }
    if (!result.changed) return false;
    let wrote = false;
    for (const staged of result.change) {
      const done = 'added' in staged ? staged.added : staged.removed;
      if (done.length === 0) continue;
      const change: ApplistChange = { verb, key: staged.key, names: done };
      this.writes.push(change);
      this.say('good', writeText(change));
      wrote = true;
    }
    return wrote;
  }
}

/** Whether the Dashboard can uninstall and reinstall `plugin`'s packages: it has `uninstall` (#534). */
export function canRemove(plugin: Plugin): boolean {
  return plugin.uninstall !== undefined;
}

/** What backend `id`'s check listed, or nothing while it loads or once it failed. */
function loadedStatuses(
  checks: ReadonlyMap<string, BackendCheck>,
  id: string,
): readonly PackageStatus[] {
  const check = checks.get(id);
  return check?.state === 'loaded' ? check.statuses : [];
}

// The exit report prints after the dashboard closes and says "failed" on its
// own, so it takes the backend's message, not the dashboard's line.
function reasonOf(check: BackendCheck): string {
  return isProblem(check)
    ? (check.detail ?? check.reason)
    : 'The check after the verb did not finish';
}
