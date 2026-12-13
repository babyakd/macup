// `macup outdated --changes` (#12) against the real brew, npm and appstore
// plugins on the FixtureExecRunner, no live subprocess. brew and npm declare the
// changes lookup; appstore does not, so its row carries no link.

import { join } from 'node:path';
import { type CommandDef, runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import appstorePlugin from '../../../plugins/appstore';
import brewPlugin from '../../../plugins/brew';
import npmPlugin from '../../../plugins/npm';
import systemPlugin from '../../../plugins/system';
import type { CliDeps } from '../../../src/cli/types';
import { type OutdatedReport, buildOutdatedCommand } from '../../../src/commands/outdated';
import { type FixtureEntry, FixtureExecRunner, loadFixtures } from '../../../src/exec/fixtures';
import type { ExecResult, ExecRunner, Plugin } from '../../../src/plugins/types';
import { tempApplist } from '../../fixtures/applist';
import { underJson } from '../../fixtures/json-output';
import { RecordingRunner } from '../../fixtures/recording-runner';

const RECORDINGS = join(__dirname, '../../fixtures/recordings');

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', exitCode: 0 });

// The recordings report git (formula), firefox (cask), typescript and eslint
// (npm) outdated. The mas recording reports only Xcode, which appstore leaves
// to the xcode plugin, so appstore gets its own outdated app here.
const MAS: FixtureEntry[] = [
  { cmd: 'mas', args: ['list'], result: ok('1333542190 1Password 7 (7.9.11)\n') },
  { cmd: 'mas', args: ['outdated'], result: ok('1333542190 1Password 7 (7.9.11 -> 8.10.0)\n') },
];

// The answers to the brew and npm lookups for those packages.
const LOOKUPS: FixtureEntry[] = [
  {
    cmd: 'brew',
    args: ['info', '--json=v2', '--formula', 'git'],
    result: ok(
      JSON.stringify({
        formulae: [
          {
            name: 'git',
            homepage: 'https://git-scm.com',
            urls: {
              stable: { url: 'https://github.com/git/git/archive/refs/tags/v2.43.0.tar.gz' },
            },
          },
        ],
        casks: [],
      }),
    ),
  },
  {
    cmd: 'brew',
    args: ['info', '--json=v2', '--cask', 'firefox'],
    result: ok(
      JSON.stringify({
        formulae: [],
        casks: [
          {
            token: 'firefox',
            homepage: 'https://www.mozilla.org/firefox/',
            url: 'https://download-installer.cdn.mozilla.net/pub/firefox/releases/121.0/mac/Firefox.dmg',
          },
        ],
      }),
    ),
  },
  {
    cmd: 'npm',
    args: ['view', 'typescript', 'repository.url'],
    result: ok('git+https://github.com/microsoft/TypeScript.git\n'),
  },
  {
    cmd: 'npm',
    args: ['view', 'eslint', 'repository.url'],
    result: ok('git+https://github.com/eslint/eslint.git\n'),
  },
];

async function runner(lookups: readonly FixtureEntry[] = LOOKUPS): Promise<RecordingRunner> {
  const recorded = await Promise.all(
    ['brew', 'npm'].map((id) => loadFixtures(join(RECORDINGS, `${id}.json`))),
  );
  return new RecordingRunner(
    new FixtureExecRunner({
      fixtures: [...recorded.flat(), ...MAS, ...lookups],
      onPath: ['brew', 'npm', 'mas'],
    }),
  );
}

// An empty applist: no pin or skip holds anything back.
const applist = tempApplist();

function mkDeps(
  exec: ExecRunner,
  registry: readonly Plugin[] = [brewPlugin, npmPlugin, appstorePlugin],
): CliDeps {
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const signal = new AbortController().signal;
  return {
    exec,
    log,
    registry,
    signal,
    suppressBar: true,
    color: false,
    pluginContext: { exec, log, signal },
    platform: 'darwin',
    // No applist, so it names no backend the PATH filter dropped.
    resolvePaths: () => ({ applistPath: '/nonexistent/applist.yaml', explicit: false }),
    getStore: applist.open(''),
  } as unknown as CliDeps;
}

describe('macup outdated --changes (#12)', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The report: the last line logged, after the pill, as text or as the
  // document. A `--json` run sets the json bit, as bootstrap would.
  async function outdated(
    exec: ExecRunner,
    rawArgs: string[],
    registry?: readonly Plugin[],
  ): Promise<string> {
    const command = buildOutdatedCommand(mkDeps(exec, registry)) as CommandDef;
    const run = () => runCommand(command, { rawArgs });
    await (rawArgs.includes('--json') ? underJson(run) : run());
    return String(logSpy.mock.calls.at(-1)?.[0] ?? '');
  }

  function rowFor(text: string, name: string): string {
    const row = text.split('\n').find((l) => l.trimStart().startsWith(`${name} `));
    if (row === undefined) throw new Error(`no row for ${name} in:\n${text}`);
    return row;
  }

  it('shows each outdated package with its version step, a major mark, and its link', async () => {
    const text = await outdated(await runner(), ['--changes']);

    expect(rowFor(text, 'git')).toMatch(
      /2\.40\.0 → 2\.43\.0\s+https:\/\/github\.com\/git\/git\/releases$/,
    );
    // A leading-number step is major whatever the backend: firefox 120 → 121.
    expect(rowFor(text, 'firefox')).toMatch(
      /120\.0 → 121\.0\s+major\s+https:\/\/www\.mozilla\.org\/firefox\/$/,
    );
    expect(rowFor(text, 'typescript')).toMatch(
      /5\.3\.3 → 5\.4\.0\s+https:\/\/github\.com\/microsoft\/TypeScript\/releases$/,
    );
    expect(rowFor(text, 'typescript')).not.toContain('major');
    expect(rowFor(text, 'eslint')).toMatch(
      /9\.39\.2 → 10\.2\.0\s+major\s+https:\/\/github\.com\/eslint\/eslint\/releases$/,
    );
    // appstore declares no lookup: its row has the step and no link.
    expect(rowFor(text, '1Password 7')).toMatch(/7\.9\.11 → 8\.10\.0\s+major$/);
  });

  // Catches a JSON path that drops the flag, renames a field, or writes an
  // empty `changesUrl` on a row the plugin had no link for.
  it('adds changesUrl to each JSON entry with a link and leaves every other field as it was', async () => {
    const json = JSON.parse(
      await outdated(await runner(), ['--changes', '--json']),
    ) as OutdatedReport;
    const entry = (plugin: string, name: string) =>
      json.plugins.find((p) => p.pluginId === plugin)?.outdated.find((e) => e.ref.name === name);

    expect(entry('npm', 'eslint')).toEqual({
      ref: { kind: 'npm', name: 'eslint' },
      installed: true,
      installedVersion: '9.39.2',
      latestVersion: '10.2.0',
      updateStatus: 'outdated',
      changesUrl: 'https://github.com/eslint/eslint/releases',
    });
    expect(entry('appstore', '1Password 7')).not.toHaveProperty('changesUrl');
  });

  // Catches a lookup that runs, or a row that renders, when nobody asked.
  it('runs no lookup and prints the summary alone without --changes', async () => {
    const exec = await runner();
    const text = await outdated(exec, []);
    logSpy.mockClear();
    const json = await outdated(exec, ['--json']);

    expect(exec.calls.filter((c) => / (info|view) /.test(c))).toEqual([]);
    expect(text).toBe(
      [
        '  ! brew      (2 outdated)  git, firefox',
        '  ! npm       (2 outdated)  typescript, eslint',
        '  ! appstore  (1 outdated)  1Password 7',
        '',
        '  5 packages outdated. Run `macup all update` to upgrade.',
      ].join('\n'),
    );
    expect(json).not.toContain('changesUrl');
  });

  // Catches a failed lookup that fails the command, or that takes the links of
  // rows whose lookup worked with it.
  it('shows no link for a row whose lookup failed and still prints the report', async () => {
    const lookups: FixtureEntry[] = [
      // No `brew info` fixture: the runner throws, as a broken brew would.
      LOOKUPS[2] as FixtureEntry,
      {
        cmd: 'npm',
        args: ['view', 'eslint', 'repository.url'],
        result: { stdout: '', stderr: 'npm error 404', exitCode: 1 },
      },
    ];
    const text = await outdated(await runner(lookups), ['--changes']);

    for (const name of ['git', 'firefox', 'eslint']) {
      expect(rowFor(text, name)).not.toContain('http');
    }
    expect(rowFor(text, 'typescript')).toContain(
      'https://github.com/microsoft/TypeScript/releases',
    );
    expect(text).toContain('5 packages outdated');
  });

  describe('pending system updates (#401, was #299)', () => {
    // The recording offers two updates: macOS Sequoia 15.4 and Safari 17.5.
    async function system(): Promise<RecordingRunner> {
      const fixtures = await loadFixtures(join(RECORDINGS, 'system.json'));
      return new RecordingRunner(new FixtureExecRunner({ fixtures, onPath: ['softwareupdate'] }));
    }

    it('lists each pending update as outdated', async () => {
      const json = JSON.parse(
        await outdated(await system(), ['--json'], [systemPlugin]),
      ) as OutdatedReport;

      expect(json.plugins[0]?.outdated.map((e) => e.ref.name)).toEqual([
        'macOS Sequoia 15.4-24E5228e',
        'Safari17.5-20H30SafariSeed1',
      ]);
      expect(json.totalOutdated).toBe(2);
    });

    // Catches a --changes run that leaves a system update without the
    // softwareupdate title, the one description Apple gives it.
    it('shows the softwareupdate title of each update under --changes', async () => {
      const text = await outdated(await system(), ['--changes'], [systemPlugin]);

      expect(rowFor(text, 'Safari17.5-20H30SafariSeed1')).toMatch(/\s+Safari 17\.5$/);
      expect(rowFor(text, 'macOS Sequoia 15.4-24E5228e')).toMatch(/\s+macOS Sequoia 15\.4$/);
    });
  });
});
