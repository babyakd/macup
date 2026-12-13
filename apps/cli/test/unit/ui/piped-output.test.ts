// #248: piped output stays byte-identical across the theme-token extraction.
// The snapshot beside this file was captured from the renderers BEFORE the
// colours and glyphs moved into ui/theme, so any drift in what a pipe sees,
// a glyph, a separator, a space, fails here. Colour is off the way a pipe turns
// it off: stdout is not a TTY and NO_COLOR is unset.
//
// #328 changed it once, on purpose: the middle dot left piped output too
// (#281), and an install outcome reads "already installed". Any other drift
// is still a failure.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderText as renderDoctor } from '../../../src/commands/doctor/report';
import { type OutdatedReport, formatOutdatedReport } from '../../../src/commands/outdated';
import { type PluginsReport, formatPluginsReport } from '../../../src/commands/plugins';
import { renderList } from '../../../src/commands/render-list';
import { TracingExecRunner } from '../../../src/exec/tracing';
import { buildMutationReport, renderText } from '../../../src/plugins/mutation-report';
import type { ExecRunner, PackageStatus } from '../../../src/plugins/types';
import { computeLineDiff, formatDiff } from '../../../src/ui/diff';
import * as log from '../../../src/ui/log';
import { fakeTerminalEach } from '../../fixtures/terminal';

fakeTerminalEach({ stdout: false });

beforeEach(() => {
  vi.stubEnv('NO_COLOR', '');
  log.setWrapColumns(0);
});

afterEach(() => {
  vi.unstubAllEnvs();
  log.setWrapColumns(undefined);
});

function st(name: string, version: string, latest?: string, kind = 'formula'): PackageStatus {
  return {
    ref: { kind, name },
    installed: true,
    installedVersion: version,
    latestVersion: latest,
    updateStatus: latest ? 'outdated' : 'current',
  };
}

async function traced(): Promise<string[]> {
  const lines: string[] = [];
  const inner: ExecRunner = {
    run: async () => ({ stdout: 'out line\n', stderr: 'err line\n', exitCode: 1 }),
    onPath: () => true,
  } as unknown as ExecRunner;
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  await new TracingExecRunner(inner, { print: (l) => lines.push(l), color: false }).run('brew', [
    'list',
  ]);
  vi.restoreAllMocks();
  return lines;
}

function catalogue(): string[] {
  const out: string[] = [];
  out.push(
    log.header('Packages', 3, false),
    log.subHeader('Current', 2, false),
    log.outdatedHeader('Outdated', 1, false),
    log.errorHeader('Failed', 1, false),
    log.dimmedHeader('Examples', undefined, false),
    log.badge('macup', false),
    log.pkgUpToDate('ripgrep', '14.1.0', 10),
    log.pkgOutdated('node', '20.0.0', '22.1.0', 10, 8),
    log.pkgNotInstalled('fd', 10),
    log.pkgUncheckable('Xcode', '15.0', 10),
    log.pkgUncheckable('Pages', '', 10),
    log.versionTransition('1.0.0', '2.0.0', false),
    log.counter(3, 12, 'Updating', 'ripgrep'),
    log.trace('did you mean --applist?'),
    log.traceError('brew exited 1'),
    log.info('a fact'),
    log.success('done'),
    log.warning('careful'),
    log.error('broken'),
    log.activity('Updating homebrew…'),
    log.streamLine('==> Pouring ripgrep'),
    log.splashBlock({
      version: '1.2.3',
      description:
        'Install bundles of apps and tools for your workflows, and keep every package and app on your Mac up to date from one place.',
      author: 'Someone',
      homepage: 'https://example.com',
      color: false,
      logo: false,
    }),
  );

  out.push(
    renderList('brew', [st('jq', '1.7'), st('node', '20.0.0', '22.1.0')], false),
    renderList(
      'brew',
      [st('jq', '1.7'), st('iterm2', '3.5', undefined, 'cask'), st('fd', '9.0', '10.0')],
      false,
    ),
  );

  const outdated: OutdatedReport = {
    totalOutdated: 8,
    totalUncheckable: 1,
    totalHeldBack: 0,
    plugins: [
      {
        pluginId: 'brew',
        displayName: 'Homebrew',
        available: true,
        checkFailed: false,
        heldBack: [],
        outdated: ['deno', 'gh', 'netlify-cli', 'pipenv', 'a', 'b', 'c', 'd'].map((n) =>
          st(n, '1', '2'),
        ),
        uncheckable: [],
      },
      {
        pluginId: 'npm',
        displayName: 'npm',
        available: true,
        checkFailed: false,
        heldBack: [],
        outdated: [],
        uncheckable: [],
      },
      {
        pluginId: 'appstore',
        displayName: 'App Store',
        available: true,
        checkFailed: false,
        heldBack: [],
        outdated: [],
        uncheckable: [st('Xcode', '15')],
      },
      {
        pluginId: 'pip',
        displayName: 'pip',
        available: false,
        reason: 'missing: pip',
        checkFailed: false,
        heldBack: [],
        outdated: [],
        uncheckable: [],
      },
    ],
  } as unknown as OutdatedReport;
  out.push(formatOutdatedReport(outdated, { color: false }));
  out.push(
    formatOutdatedReport(
      { ...outdated, totalOutdated: 0, plugins: [outdated.plugins[2]] } as OutdatedReport,
      { color: false },
    ),
  );

  const plugins: PluginsReport = {
    platform: 'darwin',
    total: 2,
    available: 1,
    statuses: [
      {
        id: 'brew',
        displayName: 'Homebrew',
        available: true,
        supportedOS: ['darwin'],
        requires: ['brew'],
        missing: [],
        capabilities: { list: true, install: true, update: true, track: true },
        subtypes: ['formulas', 'casks'],
      },
      {
        id: 'appstore',
        displayName: 'App Store (mas)',
        available: false,
        reason: 'missing: mas',
        supportedOS: ['darwin'],
        requires: ['mas'],
        missing: ['mas'],
        capabilities: { list: true, install: true, update: true, track: true },
      },
    ],
  } as unknown as PluginsReport;
  out.push(formatPluginsReport(plugins, { color: false }));

  const report = buildMutationReport('install', [
    {
      kind: 'ran',
      pluginId: 'brew',
      refs: [
        { kind: 'formula', name: 'jq' },
        { kind: 'formula', name: 'ripgrep' },
        { kind: 'formula', name: 'fd' },
      ],
      before: [st('ripgrep', '14')],
      after: [st('jq', '1.7'), st('ripgrep', '14')],
      failures: [{ ref: { kind: 'formula', name: 'fd' }, message: 'Error: no bottle' }],
    },
    { kind: 'unavailable', pluginId: 'pnpm', refs: [], reason: 'pnpm not on PATH' },
  ] as never);
  out.push(renderText(report, { color: false }));

  out.push(
    renderDoctor({
      version: '1.2.3',
      sections: [
        {
          title: 'Plugins',
          results: [
            { level: 'ok', label: 'brew', detail: '4.4.0' },
            { level: 'warn', label: 'mas', hint: 'brew install mas' },
            { level: 'error', label: 'npm' },
          ],
        },
      ],
      summary: { ok: 1, warnings: 1, errors: 1 },
    }),
  );

  const before = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n');
  const after = before.replace('line 6', 'line six');
  out.push(formatDiff(computeLineDiff(before, after), { useColor: () => false }));
  return out;
}

describe('piped output', () => {
  it('is byte-identical to the recorded output, changed only on purpose', async () => {
    const text = [...catalogue(), ...(await traced())].join('\n--\n');
    await expect(text).toMatchFileSnapshot('__snapshots__/piped-output.txt');
  });
});
