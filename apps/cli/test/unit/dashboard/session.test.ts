// The dashboard's session (ADR 0064, #263): the verbs run through the
// operations module, and on exit the session's mutation report (ADR 0056)
// prints to scrollback. A session that changed nothing prints nothing. An
// install or update is the Install run / Update run (ADR 0087), whose rules
// are proven once in test/integration/plugins/run.test.ts; the cases here
// prove only the Dashboard's wiring of it.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Mock, describe, expect, it, vi } from 'vitest';
import brewPlugin from '../../../plugins/brew';
import npmPlugin from '../../../plugins/npm';
import systemPlugin from '../../../plugins/system';
import type { SelfUpdateResult } from '../../../src/commands/self-update';
import type { ConfigStore } from '../../../src/config/store';
import { type BackendCheck, checkBackend } from '../../../src/dashboard/checks';
import { type Row, tableRows, trackedPackages } from '../../../src/dashboard/rows';
import { DashboardSession, type RunLine, type VerbRequest } from '../../../src/dashboard/session';
import { ErrMutateFailed, ErrSelfUpdate } from '../../../src/errors';
import { type FixtureEntry, FixtureExecRunner, loadFixtures } from '../../../src/exec/fixtures';
import type { ExecRunner, PackageRef, Plugin, PluginManifest } from '../../../src/plugins/types';
import { tempApplist } from '../../fixtures/applist';
import { fakeManifest, fakePlugin, fakeSubtypedPlugin } from '../../fixtures/fake-plugin';
import { lsappinfo } from '../../fixtures/open-apps';
import { RecordingRunner } from '../../fixtures/recording-runner';

const NPM_RECORDING = join(__dirname, '../../fixtures/recordings/npm.json');
const SYSTEM_RECORDING = join(__dirname, '../../fixtures/recordings/system.json');
const PLUGINS = [npmPlugin];
/** An applist tracking `typescript` whose `skip.all` keeps system out of the ALL tab's U. */
const SKIP_ALL_SYSTEM = 'npm: [typescript]\nskip:\n  all: [system]\n';

/** The bundle deps of a session whose tests run no bundle verb. */
const noBundles = (store: ConfigStore) => ({
  store,
  applistPath: '',
  env: {},
  home: '',
  cwd: '',
});

/** A session over an npm applist tracking `typescript`, checked once from the recording. */
async function npmSession(applist: ReturnType<typeof tempApplist>, text = 'npm: [typescript]\n') {
  const store = await applist.store(text);
  const exec = new FixtureExecRunner({ fixtures: await loadFixtures(NPM_RECORDING) });
  const signal = new AbortController().signal;
  const before = await checkBackend(npmPlugin, { exec, signal }, store);
  const checks = new Map<string, BackendCheck>([['npm', before]]);
  // The recording never changes, so the check after a verb says what the
  // backend would: typescript is current now.
  const after: BackendCheck =
    before.state === 'loaded'
      ? {
          state: 'loaded',
          statuses: before.statuses.map((s) => ({ ...s, updateStatus: 'current' as const })),
        }
      : before;
  const session = new DashboardSession({
    plugins: PLUGINS,
    exec,
    signal,
    store,
    check: async () => after,
    authorize: async () => undefined,
    bundles: noBundles(store),
  });
  const tracked = trackedPackages(PLUGINS, store);
  const rows = tableRows(PLUGINS, tracked, checks, 'all');
  return { session, checks, rows, tracked };
}

/**
 * A session over brew whose listing is these installed, current refs, and
 * the table's rows of it. The applist verbs run no command, so no recording.
 */
function brewSession(store: ConfigStore, refs: readonly PackageRef[]) {
  const plugins = [brewPlugin];
  const listed: BackendCheck = {
    state: 'loaded',
    statuses: refs.map((ref) => ({ ref, installed: true, updateStatus: 'current' as const })),
  };
  const checks = new Map([['brew', listed]]);
  const session = new DashboardSession({
    plugins,
    exec: new FixtureExecRunner({ fixtures: [] }),
    signal: new AbortController().signal,
    store,
    check: async () => listed,
    authorize: async () => undefined,
    bundles: noBundles(store),
  });
  const rows = tableRows(plugins, trackedPackages(plugins, store), checks, 'all', 'installed');
  return { session, checks, rows };
}

/** A formula and a cask, two subtype groups of one backend. */
const GIT_AND_FOO: readonly PackageRef[] = [
  { kind: 'formula', name: 'git' },
  { kind: 'cask', name: 'foo' },
];

/**
 * Run one update-all over npm and system from their recordings, and return
 * every command the session ran after the first checks, with each
 * authorization it asked for as `authorize <ids> <verb>` and the Run record
 * as `record <plugin>/<name>@<version>,...`. Only the cases that check the
 * run window pass `listen`, so the rest ignore what the session says.
 */
async function updateAll(
  applist: ReturnType<typeof tempApplist>,
  text: string,
  request: VerbRequest,
  listen: (line: RunLine) => void = () => {},
): Promise<string[]> {
  const store = await applist.store(text);
  const recordings = [
    ...(await loadFixtures(NPM_RECORDING)),
    ...(await loadFixtures(SYSTEM_RECORDING)),
  ];
  const fixtures = new FixtureExecRunner({ fixtures: recordings });
  const exec = new RecordingRunner({
    // The recordings hold the bare command, so `sudo -n` answers as it would.
    run: (cmd, args) =>
      cmd === 'sudo' ? fixtures.run(args[1] as string, args.slice(2)) : fixtures.run(cmd, args),
    onPath: () => true,
  });
  const commands = exec.calls;
  const signal = new AbortController().signal;
  const plugins = [npmPlugin, systemPlugin];
  const check = (plugin: Plugin) => checkBackend(plugin, { exec, signal }, store);
  const checks = new Map<string, BackendCheck>();
  for (const plugin of plugins) checks.set(plugin.manifest.id, await check(plugin));
  const authorize = async (acting: readonly Plugin[], verb: string) => {
    commands.push(`authorize ${acting.map((p) => p.manifest.id).join(',')} ${verb}`);
    return { granted: true } as const;
  };
  const session = new DashboardSession({
    plugins,
    exec,
    signal,
    store,
    check,
    authorize,
    recordRun: async (packages) => {
      commands.push(
        `record ${packages.map((p) => `${p.plugin}/${p.name}@${p.version}`).join(',')}`,
      );
    },
    bundles: noBundles(store),
  });
  session.listen(listen);
  commands.length = 0;
  await session.run(request, checks, () => {});
  return commands;
}

describe('DashboardSession', () => {
  const applist = tempApplist();

  it('prints what the verbs changed on exit', async () => {
    const { session, checks, rows } = await npmSession(applist);

    await session.run({ verb: 'update', rows }, checks, () => {});
    const untracked = await session.run({ verb: 'untrack', rows }, checks, () => {});
    // Tracked back, as the search and track overlay of slice 5 will.
    const tracked = await session.run(
      { verb: 'track', backend: 'npm', names: ['typescript'] },
      checks,
      () => {},
    );
    const print = vi.fn();
    session.printReport(false, print);

    expect(untracked.applist?.tracked).toEqual([]);
    expect(tracked.applist?.tracked.map((t) => t.name)).toEqual(['typescript']);
    expect(print.mock.calls[0]?.[0]).toMatchInlineSnapshot(`
      "  ✔ Untracked from npm: typescript
        ✔ Tracked in npm: typescript

      UPDATE
        ✔ npm  typescript  updated

        1 updated"
    `);
  });

  it('says each step in the run window with an ellipsis, and each outcome in display words', async () => {
    const { session, checks, rows } = await npmSession(applist);
    const said: string[] = [];
    session.listen((line) => {
      if (line.tone !== 'stream') said.push(`${line.tone} ${line.text}`);
    });

    await session.run({ verb: 'update', rows }, checks, () => {});

    expect(said).toEqual(['step 1/1 Updating typescript…', 'good Updated: typescript']);
  });

  it("prints the backend's own message in the exit report, which prints after the dashboard closes", async () => {
    const { checks, rows } = await npmSession(applist);
    const store = await applist.store('npm: [typescript]\n');
    const exec = new FixtureExecRunner({ fixtures: await loadFixtures(NPM_RECORDING) });
    const session = new DashboardSession({
      plugins: PLUGINS,
      exec,
      signal: new AbortController().signal,
      store,
      check: async () => ({
        state: 'failed',
        reason: 'The npm check failed. npm ERR! boom',
        detail: 'npm ERR! boom',
      }),
      authorize: async () => undefined,
      bundles: noBundles(store),
    });

    await session.run({ verb: 'update', rows }, checks, () => {});
    const print = vi.fn();
    session.printReport(false, print);

    // The backend's own message, uncapitalised, not the dashboard's line.
    expect(print.mock.calls[0]?.[0]).toContain('failed: npm ERR! boom');
    expect(print.mock.calls[0]?.[0]).not.toContain('The npm check failed');
  });

  it.each([
    ['a backend that has no search', 'mas', 'Search is not available for mas'],
    // The recording holds no search, so the runner throws a fixture miss.
    // A failed search has no check-again key to offer.
    [
      'a search that throws',
      'npm',
      'The npm search failed. Fixture miss: npm search --json prettier',
    ],
  ])('says why it found nothing for %s, and never rejects', async (_case, backend, reason) => {
    const { session } = await npmSession(applist);

    const outcome = await session.search(backend, 'prettier');

    expect(outcome).toEqual({ kind: 'failed', reason: expect.stringContaining(reason) });
  });

  it("runs an elevating update under the session's authorization", async () => {
    const commands = await updateAll(applist, 'npm: [typescript]\n', {
      verb: 'update-all',
      backends: ['npm', 'system'],
    });

    expect(commands.filter((c) => c.startsWith('authorize'))).toEqual(['authorize system update']);
    expect(commands).toContain(
      'sudo -n softwareupdate --install Safari17.5-20H30SafariSeed1 --verbose',
    );
  });

  it('lists only updates allowed by pins, skips and the current tab in the confirmation', async () => {
    const { session, checks, tracked } = await npmSession(
      applist,
      'npm: [typescript, eslint]\npins:\n  npm:\n    eslint: 9.39.2\nskip:\n  all: [npm]\n',
    );

    expect(session.updateAllRows(tracked, checks, 'all')).toEqual([]);
    expect(session.updateAllRows(tracked, checks, 'npm').map((r) => r.name)).toEqual([
      'typescript',
    ]);
  });

  // eslint is outdated but untracked. skip.all keeps system out of the ALL tab's run.
  it.each([
    ['the ALL tab', { verb: 'update-all', backends: ['npm', 'system'], composite: true }],
    ['a backend tab', { verb: 'update-all', backends: ['npm'] }],
  ] as const)('updates only tracked packages on %s', async (_case, request) => {
    const commands = await updateAll(applist, SKIP_ALL_SYSTEM, request as VerbRequest);

    expect(commands).toEqual([
      'record npm/typescript@5.3.3',
      'npm update -g typescript',
      'npm list -g --json',
      'npm outdated -g --json',
    ]);
  });

  it('says each backend the ALL tab excludes by skip.all in the run window', async () => {
    const warned: string[] = [];
    await updateAll(
      applist,
      SKIP_ALL_SYSTEM,
      { verb: 'update-all', backends: ['npm', 'system'], composite: true },
      (line) => {
        if (line.tone === 'warning') warned.push(line.text);
      },
    );

    expect(warned).toEqual(['Excluded by skip.all: system']);
  });

  it("says each backend's withheld buckets in the run window", async () => {
    const store = await applist.store(
      'npm: [typescript, eslint]\npins:\n  npm:\n    typescript: 5.3.3\nskip:\n  npm: [eslint]\n',
    );
    const exec = new FixtureExecRunner({ fixtures: await loadFixtures(NPM_RECORDING) });
    const signal = new AbortController().signal;
    const checks = new Map([['npm', await checkBackend(npmPlugin, { exec, signal }, store)]]);
    const session = new DashboardSession({
      plugins: PLUGINS,
      exec,
      signal,
      store,
      check: async () => ({ state: 'checking' }),
      authorize: async () => undefined,
      bundles: noBundles(store),
    });
    const said: string[] = [];
    session.listen((line) => said.push(`${line.tone} ${line.text}`));

    const rows = tableRows(PLUGINS, trackedPackages(PLUGINS, store), checks, 'all');
    await session.run({ verb: 'update', rows }, checks, () => {});

    expect(said).toEqual([
      'warning npm: Pinned (skipping): typescript@5.3.3',
      'warning npm: Skipped: eslint',
      'warning Nothing to do',
    ]);
  });

  it('holds back a package whose app is open, and reports it deferred on exit', async () => {
    const store = await applist.store('npm: [code, jq]\n');
    const plugin = fakePlugin({
      verb: 'update',
      outdated: ['code', 'jq'],
      apps: { code: '/Applications/Visual Studio Code.app' },
    });
    const exec = new FixtureExecRunner({
      fixtures: [
        {
          cmd: 'lsappinfo',
          args: ['list'],
          result: lsappinfo('/Applications/Visual Studio Code.app'),
        },
      ],
    });
    const signal = new AbortController().signal;
    const check = (p: Plugin) => checkBackend(p, { exec, signal }, store);
    const checks = new Map([['fake', await check(plugin)]]);
    const session = new DashboardSession({
      plugins: [plugin],
      exec,
      signal,
      store,
      check,
      authorize: async () => undefined,
      bundles: noBundles(store),
    });

    await session.run({ verb: 'update-all', backends: ['fake'] }, checks, () => {});
    const print = vi.fn();
    session.printReport(false, print);

    expect(print.mock.calls[0]?.[0]).toMatchInlineSnapshot(`
      "UPDATE
        ✔ fake  jq    updated
        ! fake  code  deferred
          → app is open

        1 updated, 1 deferred"
    `);
  });

  it('updates the marked row alone where a formula and a cask share its name, from the listing it drew', async () => {
    const store = await applist.store('brew:\n  formulas: [foo]\n  casks: [foo]\n');
    const plugin = fakeSubtypedPlugin({ outdated: ['foo'], everyKind: true });
    const plugins = [plugin];
    const exec = new FixtureExecRunner({ fixtures: [] });
    const signal = new AbortController().signal;
    const listed = await checkBackend(plugin, { exec, signal }, store);
    (plugin.list as Mock).mockClear();
    const checks = new Map([['fake', listed]]);
    const session = new DashboardSession({
      plugins,
      exec,
      signal,
      store,
      check: async () => listed,
      authorize: async () => undefined,
      bundles: noBundles(store),
    });
    const rows = tableRows(plugins, trackedPackages(plugins, store), checks, 'all').filter(
      (r) => r.subtype === 'formulas',
    );
    const changed: string[] = [];

    await session.run({ verb: 'update', rows }, checks, (key) => changed.push(key));

    expect(changed).toEqual(['fake:formula:foo']);
    // The table's listing planned the run, so no subprocess listed the backend again.
    expect(plugin.list).not.toHaveBeenCalled();
  });

  it('keeps the backends that ended when a quit cuts the run short, and fails the rest', async () => {
    const store = await applist.store('npm: [typescript, jq]\n');
    const quit = new AbortController();
    const fake = fakePlugin({
      verb: 'update',
      outdated: ['jq'],
      failWith: {
        jq: () => {
          quit.abort();
          return new Error('cancelled');
        },
      },
    });
    const plugins = [npmPlugin, fake];
    const exec = new FixtureExecRunner({ fixtures: await loadFixtures(NPM_RECORDING) });
    const check = (p: Plugin) => checkBackend(p, { exec, signal: quit.signal }, store);
    const checks = new Map<string, BackendCheck>();
    for (const p of plugins) checks.set(p.manifest.id, await check(p));
    // The recording never changes, so npm's check after says typescript is current now.
    const npmAfter = checks.get('npm');
    const after: BackendCheck =
      npmAfter?.state === 'loaded'
        ? {
            state: 'loaded',
            statuses: npmAfter.statuses.map((s) => ({ ...s, updateStatus: 'current' as const })),
          }
        : { state: 'checking' };
    const session = new DashboardSession({
      plugins,
      exec,
      signal: quit.signal,
      store,
      check: async (p) => (p.manifest.id === 'npm' ? after : check(p)),
      authorize: async () => undefined,
      bundles: noBundles(store),
    });

    await session.run({ verb: 'update-all', backends: ['npm', 'fake'] }, checks, () => {});
    const print = vi.fn();
    session.printReport(false, print);

    expect(print.mock.calls[0]?.[0]).toMatchInlineSnapshot(`
      "UPDATE
        ✔ npm   typescript  updated
        ✖ fake  jq          failed
          → cancelled
        ✖ fake  failed: cancelled

        1 updated, 1 failed, 1 plugin failed"
    `);
  });

  it('installs the marked tracked rows that are not installed, judged against the listing it drew', async () => {
    const store = await applist.store('npm: [jq, fd]\n');
    const plugin = fakePlugin({ verb: 'install', installed: ['fd'] });
    const exec = new FixtureExecRunner({ fixtures: [] });
    const signal = new AbortController().signal;
    const check = (p: Plugin) => checkBackend(p, { exec, signal }, store);
    const checks = new Map([['fake', await check(plugin)]]);
    const session = new DashboardSession({
      plugins: [plugin],
      exec,
      signal,
      store,
      check,
      authorize: async () => undefined,
      bundles: noBundles(store),
    });
    const rows = tableRows([plugin], trackedPackages([plugin], store), checks, 'all');

    await session.run({ verb: 'install', rows }, checks, () => {});
    const print = vi.fn();
    session.printReport(false, print);

    expect(print.mock.calls[0]?.[0]).toMatchInlineSnapshot(`
      "INSTALL
        ✔ fake  jq  installed

        1 installed"
    `);
  });

  it.each([
    ['no verb ran', []],
    // eslint is installed but not tracked, so untracking it writes nothing.
    ['a verb changed nothing', [{ key: 'npm:npm:eslint', backend: 'npm', name: 'eslint' }]],
  ])('prints nothing when %s', async (_case, untrack) => {
    const { session, checks } = await npmSession(applist);
    const rows = untrack.map((r): Row => ({ ...r, tracked: true, state: 'current' }));

    if (rows.length > 0) await session.run({ verb: 'untrack', rows }, checks, () => {});
    const print = vi.fn();
    session.printReport(false, print);

    expect(print).not.toHaveBeenCalled();
  });

  it('untracks a tap-qualified entry from the row brew lists by its bare name (#268)', async () => {
    const store = await applist.store('brew:\n  formulas: [user/tap/foo]\n');
    const { session, checks, rows } = brewSession(store, [{ kind: 'formula', name: 'foo' }]);

    const untracked = await session.run({ verb: 'untrack', rows }, checks, () => {});

    expect(untracked.applist?.tracked).toEqual([]);
  });

  // #408: each group's untrack is all-or-nothing, and the selection must be too.
  // The formulas group comes first in table order, so a loop that writes as it
  // goes saves it before the casks group refuses.
  it('writes nothing when one subtype group of the selection refuses (#408)', async () => {
    const text = 'brew:\n  formulas: [git]\n  casks: [one/tap/foo, two/tap/foo]\n';
    const store = await applist.store(text);
    const listing = brewSession(store, GIT_AND_FOO);
    const { session, checks } = listing;
    const rows = listing.rows
      .filter((r) => r.name === 'git' || r.name === 'foo')
      .map((r) => ({ ...r, tracked: true }));

    await session.run({ verb: 'untrack', rows }, checks, () => {});

    expect(await readFile(store.paths.applistPath, 'utf8')).toBe(text);
  });

  // #530: the failed save's change is staged on the store before `save()`
  // runs, so a store that kept it would write it with the next save.
  it('writes only the next change after a failed save (#530)', async () => {
    const store = await applist.store('brew:\n  formulas: []\n  casks: []\n');
    vi.spyOn(store, 'save').mockRejectedValueOnce(new Error('disk full'));
    const { session, checks, rows } = brewSession(store, GIT_AND_FOO);
    const named = (name: string) => rows.filter((r) => r.name === name);

    await session.run({ verb: 'track', rows: named('git') }, checks, () => {});
    await session.run({ verb: 'track', rows: named('foo') }, checks, () => {});

    expect(await readFile(store.paths.applistPath, 'utf8')).toBe(
      'version: 1\nbrew:\n  formulas: []\n  casks: [ foo ]\n',
    );
  });

  // Uninstall and Reinstall (#534) act through the plugin's `uninstall`, and
  // leave the applist as it was, so a later Install puts a tracked package back.
  describe('uninstall and reinstall', () => {
    /**
     * A backend with jq and fd installed at 1.0.0, which logs each call it
     * gets. With `warning`, its uninstall removes the refs and then fails
     * each one with that message.
     */
    async function removable(calls: string[], warning?: string) {
      const store = await applist.store('npm: [jq]\n');
      const installed = new Set(['jq', 'fd']);
      const names = (refs: readonly PackageRef[]) => refs.map((r) => `${r.kind}/${r.name}`);
      const plugin: Plugin = {
        manifest: { ...fakeManifest('install'), elevates: ['uninstall'] },
        check: async () => {},
        list: async () =>
          [...installed].map((name) => ({
            ref: { kind: 'fake', name },
            installed: true,
            installedVersion: '1.0.0',
            latestVersion: '1.0.0',
            updateStatus: 'current' as const,
          })),
        install: async (_ctx, refs) => {
          calls.push(`install ${names(refs)}`);
          for (const r of refs) installed.add(r.name);
        },
        uninstall: async (_ctx, refs) => {
          calls.push(`uninstall ${names(refs)}`);
          for (const r of refs) installed.delete(r.name);
          if (warning !== undefined) {
            throw new ErrMutateFailed(refs.map((ref) => ({ ref, message: warning })));
          }
        },
      };
      const exec = new FixtureExecRunner({ fixtures: [] });
      const signal = new AbortController().signal;
      const check = (p: Plugin) => checkBackend(p, { exec, signal }, store);
      const checks = new Map([['fake', await check(plugin)]]);
      const session = new DashboardSession({
        plugins: [plugin],
        exec,
        signal,
        store,
        check,
        authorize: async (acting, verb) => {
          calls.push(`authorize ${acting.map((p) => p.manifest.id)} ${verb}`);
          return { granted: true };
        },
        bundles: noBundles(store),
      });
      const rows = tableRows([plugin], trackedPackages([plugin], store), checks, 'all');
      return { store, session, checks, rows };
    }

    it('uninstalls the rows, leaves the applist as it was, and checks the backend again', async () => {
      const calls: string[] = [];
      const { store, session, checks, rows } = await removable(calls);

      const result = await session.run({ verb: 'uninstall', rows }, checks, () => {});
      const print = vi.fn();
      session.printReport(false, print);

      expect(calls).toEqual(['authorize fake uninstall', 'uninstall fake/jq']);
      expect(await readFile(store.paths.applistPath, 'utf8')).toBe('npm: [jq]\n');
      const after = result.checks.get('fake');
      expect(after?.state === 'loaded' && after.statuses.map((s) => s.ref.name)).toEqual(['fd']);
      expect(print.mock.calls[0]?.[0]).toMatchInlineSnapshot(`
        "UNINSTALL
          ✔ fake  jq  removed

          1 removed"
      `);
    });

    // #572: the listing after the batch is the verdict, so a ref the backend
    // printed a failure for but removed anyway counts as removed, as the
    // bundle back-out counts it.
    it('counts a package gone after the batch as removed, even with a failure message', async () => {
      const calls: string[] = [];
      const { session, checks, rows } = await removable(calls, 'Warning: leftover files');

      await session.run({ verb: 'uninstall', rows }, checks, () => {});
      const print = vi.fn();
      session.printReport(false, print);

      expect(print.mock.calls[0]?.[0]).toMatchInlineSnapshot(`
        "UNINSTALL
          ✔ fake  jq  removed

          1 removed"
      `);
    });

    // Catches a reinstall that installs before it removes, installs a ref of
    // its own making rather than the listed one, or skips the removal.
    it('reinstalls by removing the package, then installing the same ref again', async () => {
      const calls: string[] = [];
      const { session, checks, rows } = await removable(calls);

      const result = await session.run({ verb: 'reinstall', rows }, checks, () => {});

      // The fake needs root to uninstall but not to install, so one authorization.
      expect(calls).toEqual(['authorize fake uninstall', 'uninstall fake/jq', 'install fake/jq']);
      const after = result.checks.get('fake');
      expect(
        after?.state === 'loaded' &&
          after.statuses.map((s) => `${s.ref.name}@${s.installedVersion}`),
      ).toEqual(['fd@1.0.0', 'jq@1.0.0']);
    });
  });
});

describe("DashboardSession's self-update verb (ADR 0098)", () => {
  const applist = tempApplist();

  /** A session whose self-update answers with `outcome`, and each line it says. */
  async function selfUpdating(outcome?: () => Promise<SelfUpdateResult>) {
    const store = await applist.store('npm: [typescript]\n');
    const session = new DashboardSession({
      plugins: PLUGINS,
      exec: new FixtureExecRunner({ fixtures: [] }),
      signal: new AbortController().signal,
      store,
      check: async () => ({ state: 'loaded', statuses: [] }),
      authorize: async () => undefined,
      bundles: noBundles(store),
      ...(outcome === undefined ? {} : { selfUpdate: outcome }),
    });
    const said: string[] = [];
    session.listen((line) => said.push(`${line.tone} ${line.text}`));
    return { session, said };
  }

  // Catches a self-update whose result the Update window's Summary cannot
  // count, or that the exit report leaves out once the screen is gone.
  it('says the update under its own step, and prints it on exit', async () => {
    const { session, said } = await selfUpdating(async () => ({
      status: 'updated',
      channel: 'brew',
      current: '1.0.0',
      latest: '1.1.0',
    }));

    const result = await session.run({ verb: 'self-update' }, new Map(), () => {});
    const print = vi.fn();
    session.printReport(false, print);

    expect(result.selfUpdated).toBe(true);
    expect(said).toEqual([
      'step Update macup',
      'good Updated: macup 1.0.0 → 1.1.0 with Homebrew. Quit and open macup again to use it.',
    ]);
    expect(print.mock.calls[0]?.[0]).toBe(
      '  ✔ Updated: macup 1.0.0 → 1.1.0 with Homebrew. Quit and open macup again to use it.',
    );
  });

  // Catches a button that goes away though macup did not change.
  it('reports no update, and prints nothing on exit, when macup is already the latest', async () => {
    const { session, said } = await selfUpdating(async () => ({
      status: 'current',
      channel: 'npm',
      current: '1.1.0',
      latest: '1.1.0',
    }));

    const result = await session.run({ verb: 'self-update' }, new Map(), () => {});
    const print = vi.fn();
    session.printReport(false, print);

    expect(result.selfUpdated).toBe(false);
    expect(said).toEqual(['step Update macup', 'stream macup 1.1.0 is the latest version.']);
    expect(print).not.toHaveBeenCalled();
  });

  // Catches a failed upgrade that rejects the run, or that reads as an update.
  it.each([
    [
      'the upgrade fails',
      async (): Promise<SelfUpdateResult> => {
        throw new ErrSelfUpdate('`brew upgrade macup` failed, so macup is still 1.0.0.');
      },
      'bad Updating macup stopped. `brew upgrade macup` failed, so macup is still 1.0.0.',
    ],
    [
      'the session has no self-update',
      undefined,
      'bad Updating macup stopped. This copy of macup cannot update itself.',
    ],
  ] as const)('says why it stopped when %s', async (_case, outcome, line) => {
    const { session, said } = await selfUpdating(outcome);

    const result = await session.run({ verb: 'self-update' }, new Map(), () => {});

    expect(result.selfUpdated).toBeUndefined();
    expect(said.at(-1)).toBe(line);
  });
});

describe('DashboardSession.resolveInfo (#497, ADR 0094)', () => {
  const applist = tempApplist();

  /** A session over npm tracking `typescript`, whose runner keeps each command after the check. */
  async function infoSession(view: FixtureEntry['result']) {
    const store = await applist.store('npm: [typescript]\n');
    const fixtures = new FixtureExecRunner({
      fixtures: [
        ...(await loadFixtures(NPM_RECORDING)),
        { cmd: 'npm', args: ['view', 'typescript'], result: view },
      ],
    });
    const commands: string[] = [];
    const exec: ExecRunner = {
      run: async (cmd, args) => {
        commands.push(`${cmd} ${args.join(' ')}`);
        return fixtures.run(cmd, args);
      },
      onPath: (cmd) => fixtures.onPath(cmd),
    };
    const signal = new AbortController().signal;
    const checks = new Map([['npm', await checkBackend(npmPlugin, { exec, signal }, store)]]);
    commands.length = 0;
    const session = new DashboardSession({
      plugins: PLUGINS,
      exec,
      signal,
      store,
      check: async () => checks.get('npm') as BackendCheck,
      authorize: async () => undefined,
      bundles: noBundles(store),
    });
    const [row] = tableRows(PLUGINS, trackedPackages(PLUGINS, store), checks, 'all');
    return { session, checks, row: row as Row, commands };
  }

  // Catches a resolution that runs the command before the sidebar can show
  // it, a command line that differs from the one `macup npm info` shows, and
  // a run that answers something other than the command's output.
  it('works out the command without running it, then runs it once when asked', async () => {
    const { session, checks, row, commands } = await infoSession({
      stdout: 'typescript@5.4.5\n',
      stderr: '',
      exitCode: 0,
    });
    const resolution = await session.resolveInfo(row, checks);
    expect(resolution).toMatchObject({ kind: 'resolved', command: 'npm view typescript' });
    expect(commands).toEqual([]);
    if (resolution.kind !== 'resolved') return;
    expect(await resolution.run()).toEqual({
      kind: 'shown',
      info: { command: 'npm view typescript', lines: ['typescript@5.4.5'] },
    });
    expect(commands).toEqual(['npm view typescript']);
  });

  // Catches a failed command that rejects, which would leave the sidebar on
  // its spinner, rather than say why.
  it('answers a failed run with the reason, naming the command', async () => {
    const { session, checks, row } = await infoSession({
      stdout: '',
      stderr: 'npm ERR! 404',
      exitCode: 1,
    });
    const resolution = await session.resolveInfo(row, checks);
    if (resolution.kind !== 'resolved') throw new Error(`resolved to ${resolution.kind}`);
    expect(await resolution.run()).toMatchObject({
      kind: 'failed',
      reason: expect.stringContaining('npm view typescript exited 1'),
    });
  });

  // Catches a `settled()` that returns between the two steps, so a test, or
  // the Dashboard's exit, would stop before the command's output landed.
  it('settles only after a run started once its resolution landed', async () => {
    const { session, checks, row, commands } = await infoSession({
      stdout: 'typescript@5.4.5\n',
      stderr: '',
      exitCode: 0,
    });
    let outcome: unknown;
    void session.resolveInfo(row, checks).then(async (resolution) => {
      if (resolution.kind === 'resolved') outcome = await resolution.run();
    });
    await session.settled();
    expect(commands).toEqual(['npm view typescript']);
    expect(outcome).toMatchObject({ kind: 'shown' });
  });

  // Catches a backend with no info command left on the spinner.
  it('answers none for a backend with no info command', async () => {
    const plugin = systemPlugin;
    const store = await applist.store('');
    const session = new DashboardSession({
      plugins: [plugin],
      exec: new FixtureExecRunner({ fixtures: [] }),
      signal: new AbortController().signal,
      store,
      check: async () => ({ state: 'loaded', statuses: [] }),
      authorize: async () => undefined,
      bundles: noBundles(store),
    });
    const row = { backend: plugin.manifest.id, key: 'system:x', name: 'x' } as Row;
    expect(await session.resolveInfo(row, new Map())).toEqual({ kind: 'none' });
  });

  // #441: a selection of two groups is one save, so a failed save leaves both
  // groups as they were and says so once. A loop that saves each group says
  // the failure once for each group.
  it.each([
    ['untrack', 'brew:\n  formulas: [git]\n  casks: [foo]\n'],
    ['track', 'brew:\n  formulas: []\n  casks: []\n'],
  ] as const)(
    '%s of two subtype groups writes nothing when the save fails (#441)',
    async (verb, text) => {
      const store = await applist.store(text);
      vi.spyOn(store, 'save').mockRejectedValue(new Error('disk full'));
      const { session, checks, rows } = brewSession(store, GIT_AND_FOO);
      const said: string[] = [];
      session.listen((line) => said.push(line.text));

      await session.run({ verb, rows }, checks, () => {});
      const print = vi.fn();
      session.printReport(false, print);

      expect(rows.map((r) => [r.name, r.tracked])).toEqual([
        ['git', verb === 'untrack'],
        ['foo', verb === 'untrack'],
      ]);
      expect(await readFile(store.paths.applistPath, 'utf8')).toBe(text);
      expect(said.filter((t) => t.startsWith('Could not save the applist'))).toEqual([
        'Could not save the applist: disk full',
      ]);
      expect(print).not.toHaveBeenCalled();
    },
  );
});
