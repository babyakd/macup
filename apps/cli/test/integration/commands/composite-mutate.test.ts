// `all install` and `all update` as the command line renders them (ADR 0033,
// ADR 0053): the confirmation and the quit offer, the withheld lines, the
// combined report in text and `--json`, and the exit code. Every run rule
// behind them (skip.all, the failure isolation, the defer, the one
// authorization, the Run record) is proven once at the Install run / Update
// run in test/integration/plugins/run.test.ts.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CommandDef, type SubCommandsDef, runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCompositeCommand } from '../../../src/commands/composite';
import type { Asker } from '../../../src/commands/open-apps';
import type { ApplistKey } from '../../../src/config/schema';
import { ConfigStore } from '../../../src/config/store';
import { ErrMutateFailed, ErrPluginUnavailable } from '../../../src/errors';
import { FixtureExecRunner } from '../../../src/exec/fixtures';
import type { MutationMode } from '../../../src/plugins/mutation-report';
import type {
  ExecRunner,
  ListOptions,
  PackageRef,
  PackageStatus,
  Plugin,
  PluginContext,
} from '../../../src/plugins/types';
import { captureConsole } from '../../fixtures/fake-plugin';
import { underJson } from '../../fixtures/json-output';
import { commandsRun, lsappinfo, queuedRunner } from '../../fixtures/open-apps';
import { runMain } from '../../fixtures/run-main';
import { fakeTerminal, fakeTerminalEach } from '../../fixtures/terminal';

let workDir: string;
let applistPath: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'macup-composite-'));
  applistPath = join(workDir, 'applist.yaml');
});
afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function storeWith(content: string): Promise<ConfigStore> {
  await writeFile(applistPath, content, 'utf8');
  const s = new ConfigStore({ applistPath, backupDir: join(workDir, 'backups') });
  await s.load();
  return s;
}

// A fake constituent whose list() returns the given outdated names and whose
// update() records the refs it was handed.
function fakePlugin(
  id: string,
  outdated: string[],
  sink: Record<string, string[]>,
  kind = id,
): Plugin {
  return {
    manifest: {
      id,
      displayName: id,
      supportedOS: ['darwin'],
      requires: [],
      configKeys: id === 'brew' ? ['brew.formulas'] : [],
      capabilities: {
        list: true,
        install: true,
        update: true,
        track: true,
        untrack: true,
        outdated: true,
      },
    },
    check: async () => {},
    list: async (_ctx: PluginContext, opts: ListOptions): Promise<PackageStatus[]> => {
      const rows: PackageStatus[] = outdated.map((name) => ({
        ref: { kind, name },
        installed: true,
        installedVersion: '1',
        latestVersion: '2',
        updateStatus: 'outdated',
      }));
      return rows;
    },
    update: async (_ctx, refs: readonly PackageRef[]) => {
      sink[id] = [...(sink[id] ?? []), ...refs.map((r) => r.name)];
    },
  };
}

// A stateful constituent for the command blocks. Its `list()` enumerates what
// is installed (like brew), so the before and after snapshots differ by
// exactly what the verb's mutate managed to do: under update every installed
// name starts outdated and `update()` marks it current, under install
// `install()` adds to the installed set (#164, #165).
interface MutateFakeOptions {
  readonly verb: MutationMode;
  readonly id: string;
  /** Names installed before the run, so the first listing already reports them: outdated under update, current under install. */
  readonly installed?: readonly string[];
  /** What the verb's mutate throws for a name, instead of moving it. */
  readonly failWith?: Readonly<Record<string, (ref: PackageRef) => unknown>>;
  readonly check?: () => Promise<void>;
  readonly list?: () => Promise<PackageStatus[]>;
  /** The applist keys the fake selects its tracked refs from. `[id]` by default, and `brew` reads `brew.formulas`. */
  readonly configKeys?: readonly ApplistKey[];
}

function mutateFake(opts: MutateFakeOptions): Plugin {
  const { verb, id } = opts;
  const installed = new Set(opts.installed);
  const outdated = new Set(verb === 'update' ? opts.installed : []);
  const base = fakePlugin(id, [], {});
  const configKeys = opts.configKeys ?? (id === 'brew' ? ['brew.formulas'] : [id]);
  const mutate = vi.fn(async (_ctx: PluginContext, refs: readonly PackageRef[]) => {
    for (const ref of refs) {
      const fail = opts.failWith?.[ref.name];
      if (fail) throw fail(ref);
      if (verb === 'update') outdated.delete(ref.name);
      else installed.add(ref.name);
    }
  });
  return {
    ...base,
    manifest: { ...base.manifest, configKeys: configKeys as ApplistKey[] },
    check: opts.check ?? (async () => {}),
    // Nothing is outdated under install, so an `onlyOutdated` listing (the
    // update verb's snapshot, the wrong one for install) comes back empty
    // and would misclassify an installed ref as freshly installed.
    list: vi.fn<Plugin['list']>(
      opts.list ??
        (async (_ctx, listOpts) =>
          [...installed]
            .map((name) => ({
              ref: { kind: id, name },
              installed: true,
              installedVersion: '1',
              ...(outdated.has(name)
                ? { latestVersion: '2', updateStatus: 'outdated' as const }
                : { updateStatus: 'current' as const }),
            }))
            .filter((s) => !listOpts?.onlyOutdated || s.updateStatus === 'outdated')),
    ),
    [verb]: mutate,
  };
}

function allCommand(
  verb: MutationMode,
  constituents: readonly Plugin[],
  store: ConfigStore,
  exec: ExecRunner = new FixtureExecRunner({ fixtures: [], onPath: [] }),
  ask?: Asker,
): CommandDef {
  const cmd = buildCompositeCommand(constituents, {
    ...(ask ? { ask } : {}),
    exec,
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    getStore: async () => store,
    suppressBar: true,
    signal: new AbortController().signal,
  });
  return (cmd.subCommands as SubCommandsDef)[verb] as CommandDef;
}

// The composite hands the verb's mutate one ref per call, so the first ref
// of each call is the sequence it attempted.
function mutatedNames(verb: MutationMode, plugin: Plugin): string[] {
  return (plugin[verb] as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1][0].name);
}

describe('all update continues within and across backends, and reports (#164)', () => {
  const verb = 'update';
  const io = captureConsole();
  // The composite confirms on a TTY; a piped run never prompts.
  fakeTerminalEach({ stdout: false });

  it('attempts the rest of a constituent batch after one ref fails, classifies each from the after listing, and exits 1', async () => {
    const store = await storeWith('');
    const brew = mutateFake({
      verb,
      id: 'brew',
      installed: ['git', 'jq', 'fd'],
      failWith: { jq: (ref) => new ErrMutateFailed([{ ref, message: 'jq: checksum mismatch' }]) },
    });
    await runCommand(allCommand(verb, [brew], store), { rawArgs: [] });

    expect(mutatedNames(verb, brew)).toEqual(['git', 'jq', 'fd']);
    const out = io.stdout();
    expect(out).toMatch(/git\s+updated/);
    expect(out).toMatch(/jq\s+failed/);
    expect(out).toContain('jq: checksum mismatch');
    expect(out).toMatch(/fd\s+updated/);
    expect(out).toContain('2 updated, 1 failed');
    expect(process.exitCode).toBe(1);
  });

  it('tells a backend that errored out from one that is unavailable, keeps attempting the others, and exits 1 for the error alone', async () => {
    const store = await storeWith('');
    const npm = mutateFake({
      verb,
      id: 'npm',
      installed: ['x'],
      list: async () => {
        throw new Error('npm registry down');
      },
    });
    const mas = mutateFake({
      verb,
      id: 'mas',
      check: async () => {
        throw new ErrPluginUnavailable('mas', 'mas not on PATH');
      },
    });
    const brew = mutateFake({ verb, id: 'brew', installed: ['git'] });
    await runCommand(allCommand(verb, [npm, mas, brew], store), { rawArgs: [] });

    expect(mutatedNames(verb, brew)).toEqual(['git']);
    expect(npm.update).not.toHaveBeenCalled();
    const out = io.stdout();
    expect(out).toMatch(/git\s+updated/);
    expect(out).toMatch(/npm\s+failed: npm registry down/);
    expect(out).toMatch(/mas\s+unavailable: .*mas not on PATH/);
    expect(out).toContain('1 plugin failed');
    expect(process.exitCode).toBe(1);
  });

  it('leaves the exit code alone when the only shortfall is an unavailable backend', async () => {
    const store = await storeWith('');
    const mas = mutateFake({
      verb,
      id: 'mas',
      check: async () => {
        throw new ErrPluginUnavailable('mas', 'mas not on PATH');
      },
    });
    const brew = mutateFake({ verb, id: 'brew', installed: ['git'] });
    await runCommand(allCommand(verb, [mas, brew], store), { rawArgs: [] });

    const out = io.stdout();
    expect(out).toMatch(/git\s+updated/);
    expect(out).toMatch(/mas\s+unavailable/);
    expect(out).not.toContain('failed');
    expect(process.exitCode).toBe(io.savedExitCode);
  });

  it('prints the report on a fully successful run, keeps the skip.all line, and leaves the exit code alone', async () => {
    const store = await storeWith('skip:\n  all:\n    - system\n');
    const brew = mutateFake({ verb, id: 'brew', installed: ['git', 'jq'] });
    const system = mutateFake({ verb, id: 'system', installed: ['macos-15.6'] });
    await runCommand(allCommand(verb, [brew, system], store), { rawArgs: [] });

    expect(mutatedNames(verb, brew)).toEqual(['git', 'jq']);
    expect(system.update).not.toHaveBeenCalled();
    const out = io.stdout();
    expect(out).toContain('system: excluded (skip.all)');
    expect(out).toMatch(/git\s+updated/);
    expect(out).toMatch(/jq\s+updated/);
    expect(out).toContain('2 updated');
    expect(out).not.toContain('failed');
    expect(process.exitCode).toBe(io.savedExitCode);
  });

  it('says each backend’s withheld buckets before the run, each line under its backend (ADR 0034)', async () => {
    const store = await storeWith('pins:\n  brew:\n    jq: latest\nskip:\n  npm:\n    - x\n');
    const brew = mutateFake({ verb, id: 'brew', installed: ['git', 'jq'] });
    const npm = mutateFake({ verb, id: 'npm', installed: ['x', 'y'] });
    await runCommand(allCommand(verb, [brew, npm], store), { rawArgs: [] });

    const out = io.stdout();
    expect(out).toContain('brew: Pin not enforceable (upgrading anyway): jq@latest');
    expect(out).toContain('npm: Skipped: x');
    expect(out.indexOf('npm: Skipped: x')).toBeLessThan(out.search(/y\s+updated/));
  });

  it('--json puts every backend and ref in the report document', async () => {
    const store = await storeWith('skip:\n  all:\n    - system\n');
    const brew = mutateFake({
      verb,
      id: 'brew',
      installed: ['git', 'jq'],
      failWith: { jq: () => new Error('jq: checksum mismatch') },
    });
    const npm = mutateFake({
      verb,
      id: 'npm',
      installed: ['x'],
      list: async () => {
        throw new Error('npm registry down');
      },
    });
    const mas = mutateFake({
      verb,
      id: 'mas',
      check: async () => {
        throw new ErrPluginUnavailable('mas', 'mas not on PATH');
      },
    });
    const system = mutateFake({ verb, id: 'system', installed: ['macos-15.6'] });
    await underJson(() =>
      runCommand(allCommand(verb, [brew, npm, mas, system], store), { rawArgs: ['--json'] }),
    );

    const report = io.json();
    expect(report.mode).toBe('update');
    expect(report.plugins).toEqual([
      { pluginId: 'brew', status: 'ran' },
      { pluginId: 'npm', status: 'failed', reason: 'npm registry down' },
      {
        pluginId: 'mas',
        status: 'unavailable',
        reason: expect.stringContaining('mas not on PATH'),
      },
    ]);
    expect(report.packages).toEqual([
      { pluginId: 'brew', ref: { kind: 'brew', name: 'git' }, outcome: 'updated' },
      {
        pluginId: 'brew',
        ref: { kind: 'brew', name: 'jq' },
        outcome: 'failed',
        detail: 'jq: checksum mismatch',
      },
    ]);
    expect(report.summary).toEqual({
      updated: 1,
      failed: 1,
      unavailable: 0,
      planned: 0,
      deferred: 0,
      disabled: 0,
    });
    expect(process.exitCode).toBe(1);
  });

  it('--json prints the empty report when nothing is outdated anywhere, so there is still a document', async () => {
    const store = await storeWith('');
    const brew = mutateFake({ verb, id: 'brew' });
    await underJson(() => runCommand(allCommand(verb, [brew], store), { rawArgs: ['--json'] }));

    expect(brew.update).not.toHaveBeenCalled();
    const report = io.json();
    expect(report).toEqual({
      mode: 'update',
      dryRun: false,
      plugins: [{ pluginId: 'brew', status: 'ran' }],
      packages: [],
      summary: { updated: 0, failed: 0, unavailable: 0, planned: 0, deferred: 0, disabled: 0 },
    });
    expect(process.exitCode).toBe(io.savedExitCode);
  });

  it('says there was nothing to update in text mode, and still exits 1 when a backend errored out at planning', async () => {
    const store = await storeWith('');
    const brew = mutateFake({ verb, id: 'brew' });
    await runCommand(allCommand(verb, [brew], store), { rawArgs: [] });
    expect(io.stdout()).toContain('Nothing to update.');
    expect(process.exitCode).toBe(io.savedExitCode);

    io.log.mockClear();
    const npm = mutateFake({
      verb,
      id: 'npm',
      installed: ['x'],
      list: async () => {
        throw new Error('npm registry down');
      },
    });
    await runCommand(allCommand(verb, [brew, npm], store), { rawArgs: [] });
    expect(io.stdout()).toMatch(/npm\s+failed: npm registry down/);
    expect(io.stdout()).toContain('1 plugin failed');
    expect(process.exitCode).toBe(1);
  });

  it("keeps the backend's own message for a ref when its listing after the batch cannot be taken", async () => {
    // The after probe failing is a whole-backend failure, but a ref the
    // backend itself named keeps that detail (ADR 0052 rule 2).
    const store = await storeWith('');
    let listed = 0;
    const brew = mutateFake({
      verb,
      id: 'brew',
      installed: ['git', 'jq'],
      failWith: { jq: () => new Error('jq: checksum mismatch') },
      list: async () => {
        if (listed++ > 0) throw new Error('brew: database locked');
        return [
          {
            ref: { kind: 'brew', name: 'git' },
            installed: true,
            installedVersion: '1',
            latestVersion: '2',
            updateStatus: 'outdated',
          },
          {
            ref: { kind: 'brew', name: 'jq' },
            installed: true,
            installedVersion: '1',
            latestVersion: '2',
            updateStatus: 'outdated',
          },
        ];
      },
    });
    await underJson(() => runCommand(allCommand(verb, [brew], store), { rawArgs: ['--json'] }));

    const report = io.json();
    expect(report.plugins).toEqual([
      {
        pluginId: 'brew',
        status: 'failed',
        reason: 'verifying after the batch: brew: database locked',
      },
    ]);
    expect(report.packages.map((p) => [p.ref.name, p.detail])).toEqual([
      ['git', 'verifying after the batch: brew: database locked'],
      ['jq', 'jq: checksum mismatch'],
    ]);
    expect(process.exitCode).toBe(1);
  });
});

describe('all install continues within and across backends, distinguishes already-present, and reports (#165)', () => {
  const verb = 'install';
  const io = captureConsole();
  fakeTerminalEach({ stdout: false });

  it('attempts the rest of a constituent batch after one ref fails, tells already-present from installed by the listings, and exits 1', async () => {
    const store = await storeWith('brew:\n  formulas:\n    - git\n    - jq\n    - fd\n');
    const brew = mutateFake({
      verb,
      id: 'brew',
      installed: ['git'],
      failWith: { jq: (ref) => new ErrMutateFailed([{ ref, message: 'jq: no bottle available' }]) },
    });
    await runCommand(allCommand(verb, [brew], store), { rawArgs: [] });

    expect(mutatedNames(verb, brew)).toEqual(['git', 'jq', 'fd']);
    const out = io.stdout();
    expect(out).toMatch(/git\s+already installed/);
    expect(out).toMatch(/jq\s+failed/);
    expect(out).toContain('jq: no bottle available');
    expect(out).toMatch(/fd\s+installed/);
    expect(out).toContain('1 installed, 1 already installed, 1 failed');
    expect(process.exitCode).toBe(1);
  });

  it('tells a backend that errored out from one that is unavailable, names the tracked refs under each, keeps installing the others, and exits 1 for the error alone', async () => {
    // Unlike update, install selects its refs from the applist without the
    // backend, so a backend that never ran still names what it would have
    // installed: unavailable per ref, or failed per ref with the reason.
    const store = await storeWith(
      'brew:\n  formulas:\n    - git\nnpm:\n  - left-pad\n  - chalk\nappstore:\n  - "123"\n',
    );
    const npm = mutateFake({
      verb,
      id: 'npm',
      list: async () => {
        throw new Error('npm registry down');
      },
    });
    const appstore = mutateFake({
      verb,
      id: 'appstore',
      check: async () => {
        throw new ErrPluginUnavailable('appstore', 'mas not on PATH');
      },
    });
    const brew = mutateFake({ verb, id: 'brew' });
    await runCommand(allCommand(verb, [npm, appstore, brew], store), { rawArgs: [] });

    expect(mutatedNames(verb, brew)).toEqual(['git']);
    expect(npm.install).not.toHaveBeenCalled();
    expect(appstore.install).not.toHaveBeenCalled();
    const out = io.stdout();
    expect(out).toMatch(/git\s+installed/);
    expect(out).toMatch(/left-pad\s+failed/);
    expect(out).toMatch(/chalk\s+failed/);
    expect(out).toMatch(/npm\s+failed: npm registry down/);
    expect(out).toMatch(/123\s+unavailable/);
    expect(out).toMatch(/appstore\s+unavailable: .*mas not on PATH/);
    expect(out).toContain('1 installed, 2 failed, 1 unavailable, 1 plugin failed');
    expect(process.exitCode).toBe(1);
  });

  it("classifies already-present per backend from each one's own listing, and leaves the exit code alone when that and an unavailable backend are the only shortfalls", async () => {
    const store = await storeWith(
      'brew:\n  formulas:\n    - git\nnpm:\n  - left-pad\n  - chalk\nappstore:\n  - "123"\n',
    );
    const appstore = mutateFake({
      verb,
      id: 'appstore',
      check: async () => {
        throw new ErrPluginUnavailable('appstore', 'mas not on PATH');
      },
    });
    const brew = mutateFake({ verb, id: 'brew', installed: ['git'] });
    const npm = mutateFake({ verb, id: 'npm', installed: ['left-pad'] });
    await runCommand(allCommand(verb, [appstore, brew, npm], store), { rawArgs: [] });

    expect(mutatedNames(verb, brew)).toEqual(['git']);
    expect(mutatedNames(verb, npm)).toEqual(['left-pad', 'chalk']);
    const out = io.stdout();
    expect(out).toMatch(/brew\s+git\s+already installed/);
    expect(out).toMatch(/npm\s+left-pad\s+already installed/);
    expect(out).toMatch(/npm\s+chalk\s+installed/);
    expect(out).toMatch(/123\s+unavailable/);
    expect(out).toMatch(/appstore\s+unavailable/);
    expect(out).toContain('1 installed, 2 already installed, 1 unavailable');
    expect(out).not.toContain('failed');
    expect(process.exitCode).toBe(io.savedExitCode);
  });

  it('prints the report on a fully successful run, keeps the skip.all line, and leaves the exit code alone', async () => {
    const store = await storeWith(
      'brew:\n  formulas:\n    - git\n    - jq\nnpm:\n  - left-pad\nskip:\n  all:\n    - npm\n',
    );
    const brew = mutateFake({ verb, id: 'brew' });
    const npm = mutateFake({ verb, id: 'npm' });
    await runCommand(allCommand(verb, [brew, npm], store), { rawArgs: [] });

    expect(mutatedNames(verb, brew)).toEqual(['git', 'jq']);
    expect(npm.install).not.toHaveBeenCalled();
    expect(npm.list).not.toHaveBeenCalled();
    const out = io.stdout();
    expect(out).toContain('npm: excluded (skip.all)');
    expect(out).toMatch(/git\s+installed/);
    expect(out).toMatch(/jq\s+installed/);
    expect(out).toContain('2 installed');
    expect(out).not.toContain('failed');
    expect(process.exitCode).toBe(io.savedExitCode);
  });

  it('says there was nothing to install in text mode, and still exits 1 when a backend errored out at planning', async () => {
    const store = await storeWith('npm:\n  - left-pad\n');
    const brew = mutateFake({ verb, id: 'brew' });
    await runCommand(allCommand(verb, [brew], store), { rawArgs: [] });
    expect(brew.list).not.toHaveBeenCalled();
    expect(io.stdout()).toContain('Nothing to install.');
    expect(process.exitCode).toBe(io.savedExitCode);

    io.log.mockClear();
    const npm = mutateFake({
      verb,
      id: 'npm',
      list: async () => {
        throw new Error('npm registry down');
      },
    });
    await runCommand(allCommand(verb, [brew, npm], store), { rawArgs: [] });
    expect(io.stdout()).toMatch(/left-pad\s+failed/);
    expect(io.stdout()).toMatch(/npm\s+failed: npm registry down/);
    expect(io.stdout()).toContain('1 failed, 1 plugin failed');
    expect(process.exitCode).toBe(1);
  });

  it('--json puts every backend and ref in the report document', async () => {
    const store = await storeWith(
      'brew:\n  formulas:\n    - git\n    - jq\n    - fd\nnpm:\n  - left-pad\nappstore:\n  - "123"\npip:\n  - black\nskip:\n  all:\n    - pip\n',
    );
    const brew = mutateFake({
      verb,
      id: 'brew',
      installed: ['git'],
      failWith: { jq: () => new Error('jq: no bottle available') },
    });
    const npm = mutateFake({
      verb,
      id: 'npm',
      list: async () => {
        throw new Error('npm registry down');
      },
    });
    const appstore = mutateFake({
      verb,
      id: 'appstore',
      check: async () => {
        throw new ErrPluginUnavailable('appstore', 'mas not on PATH');
      },
    });
    const pip = mutateFake({ verb, id: 'pip' });
    await underJson(() =>
      runCommand(allCommand(verb, [brew, npm, appstore, pip], store), {
        rawArgs: ['--json'],
      }),
    );

    const report = io.json();
    expect(report.mode).toBe('install');
    expect(report.plugins).toEqual([
      { pluginId: 'brew', status: 'ran' },
      { pluginId: 'npm', status: 'failed', reason: 'npm registry down' },
      {
        pluginId: 'appstore',
        status: 'unavailable',
        reason: expect.stringContaining('mas not on PATH'),
      },
    ]);
    expect(report.packages).toEqual([
      { pluginId: 'brew', ref: { kind: 'brew', name: 'git' }, outcome: 'already-present' },
      {
        pluginId: 'brew',
        ref: { kind: 'brew', name: 'jq' },
        outcome: 'failed',
        detail: 'jq: no bottle available',
      },
      { pluginId: 'brew', ref: { kind: 'brew', name: 'fd' }, outcome: 'installed' },
      {
        pluginId: 'npm',
        ref: { kind: 'npm', name: 'left-pad' },
        outcome: 'failed',
        detail: 'npm registry down',
      },
      { pluginId: 'appstore', ref: { kind: 'appstore', name: '123' }, outcome: 'unavailable' },
    ]);
    expect(report.summary).toEqual({
      installed: 1,
      'already-present': 1,
      failed: 2,
      unavailable: 1,
      planned: 0,
      disabled: 0,
    });
    expect(process.exitCode).toBe(1);
  });

  it('--json prints the empty report when nothing is tracked anywhere, so there is still a document', async () => {
    const store = await storeWith('');
    const brew = mutateFake({ verb, id: 'brew' });
    await underJson(() => runCommand(allCommand(verb, [brew], store), { rawArgs: ['--json'] }));

    expect(brew.install).not.toHaveBeenCalled();
    const report = io.json();
    expect(report).toEqual({
      mode: 'install',
      dryRun: false,
      plugins: [{ pluginId: 'brew', status: 'ran' }],
      packages: [],
      summary: {
        installed: 0,
        'already-present': 0,
        failed: 0,
        unavailable: 0,
        planned: 0,
        disabled: 0,
      },
    });
    expect(process.exitCode).toBe(io.savedExitCode);
  });

  it("keeps the backend's own message for a ref when its listing after the batch cannot be taken", async () => {
    // The after probe failing is a whole-backend failure, but a ref the
    // backend itself named keeps that detail (ADR 0052 rule 2).
    const store = await storeWith('brew:\n  formulas:\n    - git\n    - jq\n');
    let listed = 0;
    const brew = mutateFake({
      verb,
      id: 'brew',
      failWith: { jq: () => new Error('jq: no bottle available') },
      list: async () => {
        if (listed++ > 0) throw new Error('brew: database locked');
        return [];
      },
    });
    await underJson(() => runCommand(allCommand(verb, [brew], store), { rawArgs: ['--json'] }));

    expect(brew.list).toHaveBeenCalledTimes(2);
    const report = io.json();
    expect(report.plugins).toEqual([
      {
        pluginId: 'brew',
        status: 'failed',
        reason: 'verifying after the batch: brew: database locked',
      },
    ]);
    expect(report.packages.map((p) => [p.ref.name, p.detail])).toEqual([
      ['git', 'verifying after the batch: brew: database locked'],
      ['jq', 'jq: no bottle available'],
    ]);
    expect(process.exitCode).toBe(1);
  });
});

// ADR 0056: a dry run reports what would have run, and the backends that
// could not be planned exactly as a wet run does. Update selects its refs from
// the backend's own listing, so a backend that never listed names no refs
// (ADR 0052). Install selects them from the applist and names them all.
describe('all install and update under --dry-run emit the report (ADR 0056)', () => {
  const io = captureConsole();
  fakeTerminalEach({ stdout: false });
  const npmDown = { pluginId: 'npm', ref: { kind: 'npm', name: 'left-pad' }, outcome: 'failed' };

  it.each([
    { verb: 'update' as const, listings: 1, neverRan: [] },
    {
      verb: 'install' as const,
      listings: 0,
      neverRan: [
        { ...npmDown, detail: 'npm registry down' },
        { pluginId: 'appstore', ref: { kind: 'appstore', name: '123' }, outcome: 'unavailable' },
      ],
    },
  ])(
    '$verb --json: planned, failed and unavailable backends in one document, exit 1 only for the failed one',
    async ({ verb, listings, neverRan }) => {
      const store = await storeWith(
        'brew:\n  formulas:\n    - git\n    - jq\n    - fd\nnpm:\n  - left-pad\nappstore:\n  - "123"\n',
      );
      const brew = () => mutateFake({ verb, id: 'brew', installed: ['git', 'jq'] });
      const appstore = () =>
        mutateFake({
          verb,
          id: 'appstore',
          check: async () => {
            throw new ErrPluginUnavailable('appstore', 'mas not on PATH');
          },
        });
      const npm = mutateFake({
        verb,
        id: 'npm',
        check: async () => {
          throw new Error('npm registry down');
        },
      });
      // jq's call throws anyway: recorded against it, and the batch goes on.
      const planned = mutateFake({
        verb,
        id: 'brew',
        installed: ['git', 'jq', 'fd'],
        failWith: { jq: () => new Error('plugin bug') },
      });
      await underJson(() =>
        runCommand(allCommand(verb, [planned, npm, appstore()], store), {
          rawArgs: ['--json', '--dry-run'],
        }),
      );

      expect(mutatedNames(verb, planned)).toEqual(['git', 'jq', 'fd']);
      expect(planned.list).toHaveBeenCalledTimes(listings);
      const report = io.json();
      expect(report.dryRun).toBe(true);
      expect(report.plugins).toEqual([
        { pluginId: 'brew', status: 'ran' },
        { pluginId: 'npm', status: 'failed', reason: 'npm registry down' },
        { pluginId: 'appstore', status: 'unavailable', reason: expect.stringContaining('mas') },
      ]);
      expect(report.packages).toEqual([
        { pluginId: 'brew', ref: { kind: 'brew', name: 'git' }, outcome: 'planned' },
        {
          pluginId: 'brew',
          ref: { kind: 'brew', name: 'jq' },
          outcome: 'failed',
          detail: 'plugin bug',
        },
        { pluginId: 'brew', ref: { kind: 'brew', name: 'fd' }, outcome: 'planned' },
        ...neverRan,
      ]);
      expect(process.exitCode).toBe(1);

      process.exitCode = io.savedExitCode;
      await underJson(() =>
        runCommand(allCommand(verb, [brew(), appstore()], store), {
          rawArgs: ['--json', '--dry-run'],
        }),
      );
      expect(process.exitCode).toBe(io.savedExitCode);
    },
  );
});

describe('all update --no-defer and --yes (#254)', () => {
  captureConsole();
  fakeTerminalEach({ stdout: false });

  // --no-defer asks once after the plan, then quits before the batch. --yes
  // asks nothing, which also skips the confirmation a terminal would show:
  // were it shown here, nothing would answer it and nothing would update.
  it.each([
    { when: 'on a terminal with a yes', args: ['--no-defer'], tty: false, quit: true },
    { when: 'under --yes', args: ['--no-defer', '--yes'], tty: true, quit: false },
  ])('$when updates the open app, and quits it only after a yes', async (row) => {
    const store = await storeWith('');
    const brew = {
      ...mutateFake({ verb: 'update', id: 'brew', installed: ['git', 'iterm2'] }),
      appBundles: async (_ctx: PluginContext, refs: readonly PackageRef[]) =>
        refs.map((r) => (r.name === 'iterm2' ? '/Applications/iTerm.app' : undefined)),
    };
    const { exec, run } = queuedRunner([lsappinfo('/Applications/iTerm.app'), lsappinfo()]);
    const ask: Asker = { canPrompt: () => true, confirm: vi.fn(async () => true) };
    const restoreTerminal = fakeTerminal({ stdout: row.tty });
    try {
      await runCommand(allCommand('update', [brew], store, exec, ask), { rawArgs: row.args });
    } finally {
      restoreTerminal();
    }

    expect(mutatedNames('update', brew)).toEqual(['git', 'iterm2']);
    expect(ask.confirm).toHaveBeenCalledTimes(row.quit ? 1 : 0);
    expect(commandsRun(run).includes('osascript -e quit app "iTerm"')).toBe(row.quit);
  });
});

describe.each(['install', 'update'])('all %s with go missing from PATH', (verb) => {
  const name = 'golang.org/x/tools/cmd/stringer';

  async function run(...flags: string[]) {
    await writeFile(applistPath, `go:\n  - ${name}\n`);
    return runMain(['--applist', applistPath, 'all', verb, ...flags], {
      env: { MACUP_CONFIG: workDir },
      registry: [],
      onPath: [],
      fixtures: [],
    });
  }

  it.each([true, false])('counts only tracked packages (dry run: %s)', async (dryRun) => {
    const { code, stdout } = await run('--json', ...(dryRun ? ['--dry-run'] : []));
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      plugins: [{ pluginId: 'go', status: 'unavailable', reason: expect.stringContaining('PATH') }],
      packages: [{ pluginId: 'go', ref: { name }, outcome: 'unavailable' }],
      summary: { unavailable: 1 },
    });
  });

  it('names the package and missing command together', async () => {
    const { stdout } = await run();
    expect(stdout).toMatch(/go\s+golang.org\/x\/tools\/cmd\/stringer\s+unavailable: .*go.*PATH/);
  });
});
