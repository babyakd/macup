/**
 * The `brew` backend: Homebrew formulas and casks, one plugin with two
 * subtypes. The subtype table below is the single place each one's kind, applist
 * key and CLI flag are declared.
 *
 * @module
 */

import { runJson } from '../src/exec/json';
import { changesFrom } from '../src/plugins/changes';
import { defaultCheck } from '../src/plugins/defaults';
import { filterOutdated, mutateRefs, runUnlessDryRun } from '../src/plugins/helpers';
import type {
  InfoCommand,
  LeavesOptions,
  ListOptions,
  MutateOptions,
  PackageChanges,
  PackageRef,
  PackageStatus,
  Plugin,
  PluginContext,
  SearchOptions,
  SearchResult,
  UninstallOptions,
} from '../src/plugins/types';

interface OutdatedFormula {
  name: string;
  installed_versions: string[];
  current_version: string;
}

interface OutdatedCask {
  name: string;
  installed_versions: string;
  current_version: string;
}

interface OutdatedResponse {
  formulae?: OutdatedFormula[];
  casks?: OutdatedCask[];
}

function parseVersionsList(stdout: string): Array<{ name: string; version?: string }> {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/\s+/);
      const name = parts[0] ?? '';
      const version = parts[1];
      return { name, version };
    })
    .filter((e) => e.name.length > 0);
}

async function fetchFormulas(ctx: PluginContext, onlyOutdated: boolean): Promise<PackageStatus[]> {
  const installed = parseVersionsList(
    (await ctx.exec.run('brew', ['list', '--versions'], { signal: ctx.signal })).stdout,
  );
  const outdatedRaw = await runJson<OutdatedResponse>(
    ctx.exec,
    'brew',
    ['outdated', '--json=v2', '--formula'],
    { signal: ctx.signal },
  );
  const outdatedMap = new Map<string, string>();
  for (const o of outdatedRaw.formulae ?? []) outdatedMap.set(o.name, o.current_version);

  const result: PackageStatus[] = installed.map((e) => {
    const latest = outdatedMap.get(e.name);
    const status: PackageStatus = {
      ref: { kind: 'formula', name: e.name, subtype: 'formulas' },
      installed: true,
      installedVersion: e.version,
      updateStatus: latest !== undefined ? 'outdated' : 'current',
    };
    if (latest !== undefined) {
      status.latestVersion = latest;
    }
    return status;
  });
  return filterOutdated(result, onlyOutdated);
}

async function fetchCasks(ctx: PluginContext, onlyOutdated: boolean): Promise<PackageStatus[]> {
  // `brew list --cask --versions` aborts entirely on the first bad cask
  // (e.g. a stale entry whose Caskfile points at a missing artifact), so a
  // single broken cask hides every other one. If the versioned form fails,
  // fall back to the names-only `brew list --cask` and report installs
  // without versions — outdated state still comes from the JSON below.
  const versioned = await ctx.exec.run('brew', ['list', '--cask', '--versions'], {
    signal: ctx.signal,
  });
  const installed =
    versioned.exitCode === 0
      ? parseVersionsList(versioned.stdout)
      : parseVersionsList(
          (await ctx.exec.run('brew', ['list', '--cask'], { signal: ctx.signal })).stdout,
        );
  const outdatedRaw = await runJson<OutdatedResponse>(
    ctx.exec,
    'brew',
    ['outdated', '--json=v2', '--cask'],
    { signal: ctx.signal },
  );
  const outdatedMap = new Map<string, string>();
  for (const o of outdatedRaw.casks ?? []) {
    if (o.name) outdatedMap.set(o.name, o.current_version);
  }

  const result: PackageStatus[] = installed.map((e) => {
    const latest = outdatedMap.get(e.name);
    const status: PackageStatus = {
      ref: { kind: 'cask', name: e.name, subtype: 'casks' },
      installed: true,
      installedVersion: e.version,
      updateStatus: latest !== undefined ? 'outdated' : 'current',
    };
    if (latest !== undefined) {
      status.latestVersion = latest;
    }
    return status;
  });
  return filterOutdated(result, onlyOutdated);
}

// The fields of `brew info --json=v2` the changes lookup reads (#12).
interface InfoFormula {
  name: string;
  homepage?: string;
  urls?: { stable?: { url?: string } };
}

interface InfoCask {
  token: string;
  homepage?: string;
  url?: string;
  /** One object per artifact stanza; an `app` stanza names the bundle (#254). */
  artifacts?: ReadonlyArray<Record<string, unknown>>;
}

interface InfoResponse {
  formulae?: InfoFormula[];
  casks?: InfoCask[];
}

function infoFor(ctx: PluginContext, kind: string, names: readonly string[]) {
  return runJson<InfoResponse>(ctx.exec, 'brew', ['info', '--json=v2', `--${kind}`, ...names], {
    signal: ctx.signal,
    kind: 'query',
  });
}

// One `brew info` call per kind, so a name that is both a formula and a cask
// resolves to the one that is outdated. A name brew does not know fails the
// whole call, so a failed batch is asked again one name at a time: the
// unknown name loses its link and the rest keep theirs (#12).
async function fetchChanges(
  ctx: PluginContext,
  refs: readonly PackageRef[],
): Promise<Array<PackageChanges | undefined>> {
  const byKey = new Map<string, PackageChanges | undefined>();
  for (const kind of ['formula', 'cask'] as const) {
    const names = refs.filter((r) => r.kind === kind).map((r) => r.name);
    if (names.length === 0) continue;
    const infos = await infoFor(ctx, kind, names).then(
      (info) => [info],
      () =>
        Promise.all(
          names.map((name) =>
            infoFor(ctx, kind, [name]).catch((err: unknown): InfoResponse => {
              ctx.log.debug(`brew info ${name} failed: ${String(err)}`);
              return {};
            }),
          ),
        ),
    );
    for (const info of infos) {
      for (const f of info.formulae ?? []) {
        byKey.set(`formula:${f.name}`, changesFrom([f.homepage], [f.urls?.stable?.url]));
      }
      for (const c of info.casks ?? []) {
        byKey.set(`cask:${c.token}`, changesFrom([c.homepage], [c.url]));
      }
    }
  }
  return refs.map((ref) => byKey.get(`${ref.kind}:${ref.name}`));
}

// Where a cask's first `app` artifact lands: the installed `target` brew
// reports beside the stanza, else the stanza's own renamed target, else the
// app's file name, under /Applications for a relative name (#254).
function appBundleOf(cask: InfoCask): string | undefined {
  for (const artifact of cask.artifacts ?? []) {
    const { app, target } = artifact;
    if (!Array.isArray(app)) continue;
    if (typeof target === 'string') return target;
    const [source, options] = app as [unknown, unknown];
    const renamed = (options as { target?: unknown } | undefined)?.target;
    const name = typeof renamed === 'string' ? renamed : source;
    if (typeof name !== 'string') continue;
    return name.startsWith('/') ? name : `/Applications/${name.split('/').pop()}`;
  }
  return undefined;
}

// One `brew info` call for the casks among `refs`. A formula installs no app.
async function fetchAppBundles(
  ctx: PluginContext,
  refs: readonly PackageRef[],
): Promise<Array<string | undefined>> {
  const casks = refs.filter((r) => r.kind === 'cask').map((r) => r.name);
  if (casks.length === 0) return refs.map(() => undefined);
  const info = await infoFor(ctx, 'cask', casks);
  const byToken = new Map((info.casks ?? []).map((c) => [c.token, appBundleOf(c)]));
  return refs.map((r) => (r.kind === 'cask' ? byToken.get(r.name) : undefined));
}

// One bare name per line, as `brew leaves` and `brew list --cask` print.
function parseNames(stdout: string): string[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

// `brew leaves`: installed formulas that no other installed formula or cask
// depends on. Formula-only: casks answer through `fetchCaskLeaves`. A
// non-zero exit is a returned result, not a throw, so it is turned into one
// here: otherwise a broken tap would scaffold no formulas and report nothing.
async function fetchFormulaLeaves(ctx: PluginContext): Promise<PackageRef[]> {
  const result = await ctx.exec.run('brew', ['leaves'], { signal: ctx.signal });
  if (result.exitCode !== 0) {
    throw new Error(
      `brew leaves exited ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return parseNames(result.stdout).map((name) => ({ kind: 'formula', name, subtype: 'formulas' }));
}

// Homebrew has no leaf notion for casks, so every installed cask is one. The
// names-only listing is enough here, and unlike `--versions` it does not
// abort on the first bad cask (see `fetchCasks`).
async function fetchCaskLeaves(ctx: PluginContext): Promise<PackageRef[]> {
  const result = await ctx.exec.run('brew', ['list', '--cask'], { signal: ctx.signal });
  if (result.exitCode !== 0) {
    throw new Error(
      `brew list --cask exited ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return parseNames(result.stdout).map((name) => ({ kind: 'cask', name, subtype: 'casks' }));
}

// `user/tap/foo` names the formula or cask that brew lists as `foo` (#170):
// a fully qualified name is the tap's two segments and then the package.
function packageIdentity(name: string): string {
  const parts = name.split('/');
  return parts.length === 3 && parts.every((p) => p.length > 0) ? (parts[2] as string) : name;
}

// brew needs --cask for cask refs; formulas take the bare name.
function brewArgs(action: string, ref: PackageRef): readonly [string, readonly string[]] {
  return ['brew', ref.kind === 'cask' ? [action, '--cask', ref.name] : [action, ref.name]];
}

// `brew uninstall` names the kind on both sides, so a formula and a cask that
// share a name never stand in for each other. `--zap` is the opt-in for a
// cask's support files and means nothing to a formula (ADR 0039, #104).
function uninstallArgs(ref: PackageRef, zap: boolean): readonly [string, readonly string[]] {
  if (ref.kind !== 'cask') return ['brew', ['uninstall', '--formula', ref.name]];
  return [
    'brew',
    zap ? ['uninstall', '--cask', '--zap', ref.name] : ['uninstall', '--cask', ref.name],
  ];
}

// Homebrew 7 runs `brew autoremove` by itself after every `brew uninstall`,
// which removes formulae no confirmation listed. This switches it off, on the
// uninstall alone, so macup removes only what it asked about (ADR 0039, #729).
const UNINSTALL_ENV: Readonly<Record<string, string>> = { HOMEBREW_NO_AUTOREMOVE: '1' };

// Homebrew refuses to remove a formula another installed formula depends on,
// and says so in these words. That refusal is its own refcount over a graph
// macup cannot see, so the back-out respects it (ADR 0039, ADR 0082).
const REFUSAL_RE = /Refusing to uninstall/;

// The subtype table (issue #138): each entry's id, PackageKind, applist key,
// and CLI shortcut flag, declared once here. `configKeys` below is derived
// from it rather than hand-duplicated, and the host reads this table for
// everything else — the command factory's flags, the composite's kind
// lookup, completions, and docs.
const SUBTYPES = [
  {
    id: 'formulas',
    displayName: 'Formulas',
    kind: 'formula',
    configKey: 'brew.formulas',
    flag: 'formula',
  },
  { id: 'casks', displayName: 'Casks', kind: 'cask', configKey: 'brew.casks', flag: 'cask' },
] as const;

const brew: Plugin = {
  manifest: {
    id: 'brew',
    displayName: 'Homebrew',
    subtypes: SUBTYPES,
    supportedOS: ['darwin'],
    requires: ['brew'],
    configKeys: SUBTYPES.map((s) => s.configKey),
    capabilities: {
      list: true,
      install: true,
      update: true,
      track: true,
      untrack: true,
      outdated: true,
      info: true,
    },
    // `brew outdated` asks the network for every formula and cask (#303).
    checkTimeoutMs: 90_000,
    packageIdentity,
  },

  check: defaultCheck('brew', ['brew']),

  async list(ctx: PluginContext, opts: ListOptions): Promise<PackageStatus[]> {
    const onlyOutdated = opts.onlyOutdated ?? false;
    const subtype = opts.subtype as 'formulas' | 'casks' | undefined;

    if (subtype === 'formulas') return fetchFormulas(ctx, onlyOutdated);
    if (subtype === 'casks') return fetchCasks(ctx, onlyOutdated);

    const [formulas, casks] = await Promise.all([
      fetchFormulas(ctx, onlyOutdated),
      fetchCasks(ctx, onlyOutdated),
    ]);
    return [...formulas, ...casks];
  },

  async install(
    ctx: PluginContext,
    refs: readonly PackageRef[],
    opts: MutateOptions,
  ): Promise<void> {
    await mutateRefs(ctx, refs, opts, (ref) => brewArgs('install', ref));
  },

  async update(
    ctx: PluginContext,
    refs: readonly PackageRef[],
    opts: MutateOptions,
  ): Promise<void> {
    await mutateRefs(ctx, refs, opts, (ref) => brewArgs('upgrade', ref));
  },

  /** @throws ErrMutateFailed naming every ref whose removal failed, a refusal marked `refused`. */
  async uninstall(
    ctx: PluginContext,
    refs: readonly PackageRef[],
    opts: UninstallOptions,
  ): Promise<void> {
    await mutateRefs(ctx, refs, opts, (ref) => uninstallArgs(ref, opts.zap === true), {
      env: UNINSTALL_ENV,
      refused: (r) => REFUSAL_RE.test(`${r.stderr}\n${r.stdout}`),
    });
  },

  /**
   * `brew info` for a formula, and `brew info --cask` for a cask, so a cask
   * that shares a formula's name shows its own page. It fails when run for a
   * name Homebrew lacks.
   */
  async infoCommand(_ctx: PluginContext, ref: PackageRef): Promise<InfoCommand> {
    const [cmd, args] = brewArgs('info', ref);
    return { cmd, args };
  },

  async search(ctx: PluginContext, query: string, opts?: SearchOptions): Promise<SearchResult[]> {
    // Scope to a subtype so the output is a flat name list. Unscoped
    // `brew search` interleaves `==> Formulae` / `==> Casks` headers; the
    // filter below drops those defensively in case the flag is ignored.
    const args = ['search'];
    if (opts?.subtype === 'casks') args.push('--cask');
    else if (opts?.subtype === 'formulas') args.push('--formula');
    args.push(query);
    const { stdout } = await ctx.exec.run('brew', args, { signal: ctx.signal, kind: 'query' });
    const seen = new Set<string>();
    const results: SearchResult[] = [];
    for (const raw of stdout.split('\n')) {
      const name = raw.trim();
      if (!name || name.startsWith('==>') || seen.has(name)) continue;
      seen.add(name);
      results.push({ name });
    }
    return results;
  },

  async changes(
    ctx: PluginContext,
    refs: readonly PackageRef[],
  ): Promise<Array<PackageChanges | undefined>> {
    return fetchChanges(ctx, refs);
  },

  async appBundles(
    ctx: PluginContext,
    refs: readonly PackageRef[],
  ): Promise<Array<string | undefined>> {
    return fetchAppBundles(ctx, refs);
  },

  async leaves(ctx: PluginContext, opts?: LeavesOptions): Promise<PackageRef[]> {
    const subtype = opts?.subtype as 'formulas' | 'casks' | undefined;

    if (subtype === 'formulas') return fetchFormulaLeaves(ctx);
    if (subtype === 'casks') return fetchCaskLeaves(ctx);

    const [formulas, casks] = await Promise.all([fetchFormulaLeaves(ctx), fetchCaskLeaves(ctx)]);
    return [...formulas, ...casks];
  },

  async healthCheck(ctx: PluginContext, opts: MutateOptions): Promise<void> {
    await runUnlessDryRun(ctx, opts, ['brew', ['doctor']]);
  },
};

// Silence "KIND unused" since it's informational documentation for
// the plan's `configKeys` mapping.

export default brew;
