// `outdated` and `check` hold back a skipped or pinned package as `update`
// does (#731): one pin and skip rule for all three, read from a real applist,
// against the npm recording on the FixtureExecRunner, no live subprocess.
// The recording reports typescript 5.3.3 → 5.4.0 and eslint 9.39.2 → 10.2.0.

import { join } from 'node:path';
import { type CommandDef, runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import npmPlugin from '../../../plugins/npm';
import type { CliDeps } from '../../../src/cli/types';
import { buildCheckCommand } from '../../../src/commands/check';
import {
  type OutdatedReport,
  buildOutdatedCommand,
  buildOutdatedReport,
  formatOutdatedReport,
} from '../../../src/commands/outdated';
import { FixtureExecRunner, loadFixtures } from '../../../src/exec/fixtures';
import { tempApplist } from '../../fixtures/applist';
import { underJson } from '../../fixtures/json-output';
import { RecordingRunner } from '../../fixtures/recording-runner';

const NPM_RECORDING = join(__dirname, '../../fixtures/recordings/npm.json');

async function npmRunner(): Promise<RecordingRunner> {
  const fixtures = await loadFixtures(NPM_RECORDING);
  return new RecordingRunner(new FixtureExecRunner({ fixtures, onPath: ['npm'] }));
}

const applist = tempApplist();

function mkDeps(exec: RecordingRunner, yaml: string): CliDeps {
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const signal = new AbortController().signal;
  return {
    exec,
    log,
    registry: [npmPlugin],
    signal,
    suppressBar: true,
    color: false,
    pluginContext: { exec, log, signal },
    platform: 'darwin',
    resolvePaths: () => ({ applistPath: '/nonexistent/applist.yaml', explicit: false }),
    getStore: applist.open(yaml),
  } as unknown as CliDeps;
}

const names = (rows: readonly { ref: { name: string } }[]) => rows.map((r) => r.ref.name);

describe('buildOutdatedReport holds back what update holds back (#731)', () => {
  async function report(yaml: string, exec?: RecordingRunner): Promise<OutdatedReport> {
    const runner = exec ?? (await npmRunner());
    return buildOutdatedReport({
      plugins: [npmPlugin],
      makeCtx: () => ({
        exec: runner,
        log: mkDeps(runner, '').log,
        signal: new AbortController().signal,
      }),
      policy: await applist.store(yaml),
    });
  }

  it.each([
    {
      rule: 'a skipped package is held back',
      yaml: 'skip:\n  npm:\n    - eslint\n',
      outdated: ['typescript'],
      heldBack: [{ name: 'eslint', reason: 'skipped', pinnedAt: undefined }],
    },
    {
      rule: 'a pin under the newest version holds the package back',
      yaml: 'pins:\n  npm:\n    typescript: 5.3.9\n',
      outdated: ['eslint'],
      heldBack: [{ name: 'typescript', reason: 'pinned', pinnedAt: '5.3.9' }],
    },
    {
      rule: 'a pin at or over the newest version leaves the package outdated',
      yaml: 'pins:\n  npm:\n    typescript: 5.4.0\n',
      outdated: ['typescript', 'eslint'],
      heldBack: [],
    },
    {
      rule: 'a pin macup cannot compare leaves the package outdated, as update upgrades it',
      yaml: 'pins:\n  npm:\n    typescript: nightly\n',
      outdated: ['eslint', 'typescript'],
      heldBack: [],
    },
  ])('$rule', async ({ yaml, outdated, heldBack }) => {
    const { plugins, totalOutdated, totalHeldBack } = await report(yaml);
    const [npm] = plugins;

    expect(names(npm?.outdated ?? [])).toEqual(outdated);
    expect(totalOutdated).toBe(outdated.length);
    expect(
      (npm?.heldBack ?? []).map((e) => ({
        name: e.ref.name,
        reason: e.reason,
        pinnedAt: e.pinnedAt,
      })),
    ).toEqual(heldBack);
    expect(totalHeldBack).toBe(heldBack.length);
  });

  // Catches a skip.all that the report reads but still probes, or counts.
  it('leaves a plugin skip.all names out of the report, unprobed', async () => {
    const exec = await npmRunner();
    const built = await report('skip:\n  all:\n    - npm\n', exec);
    const { plugins, totalOutdated } = built;

    expect(plugins).toEqual([
      expect.objectContaining({ pluginId: 'npm', excluded: true, outdated: [], heldBack: [] }),
    ]);
    expect(totalOutdated).toBe(0);
    expect(exec.calls).toEqual([]);
    expect(formatOutdatedReport(built).split('\n')[0]).toBe('  - npm   excluded (skip.all)');
  });
});

describe('macup outdated and macup check read the applist policy (#731)', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  const savedExitCode = process.exitCode;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.exitCode = savedExitCode;
    vi.restoreAllMocks();
  });

  const POLICY = 'skip:\n  npm:\n    - eslint\npins:\n  npm:\n    typescript: 5.3.9\n';

  // Catches a command that builds the report without the applist, or a
  // renderer that drops the held-back packages or their reason.
  it('outdated lists held-back packages apart, with the reason, as text and as JSON', async () => {
    const run = async (rawArgs: string[]) => {
      const command = buildOutdatedCommand(mkDeps(await npmRunner(), POLICY)) as CommandDef;
      const go = () => runCommand(command, { rawArgs });
      await (rawArgs.includes('--json') ? underJson(go) : go());
      return String(logSpy.mock.calls.at(-1)?.[0] ?? '');
    };

    expect(await run([])).toBe(
      [
        '  ✔ npm   up to date',
        '',
        '  Held back',
        '    npm   eslint (skipped), typescript (pinned ≤ 5.3.9)',
        '',
        '  Everything up to date.',
      ].join('\n'),
    );
    const json = JSON.parse(await run(['--json'])) as OutdatedReport;
    expect(json.plugins[0]?.heldBack.map((e) => [e.ref.name, e.reason])).toEqual([
      ['eslint', 'skipped'],
      ['typescript', 'pinned'],
    ]);
  });

  // Catches a check that builds the report without the applist, so a skipped
  // package still fails the gate and the shell notice prints.
  it('check exits 0 when the only outdated packages are skipped', async () => {
    const yaml = 'skip:\n  npm:\n    - eslint\n    - typescript\n';
    await runCommand(buildCheckCommand(mkDeps(await npmRunner(), yaml)) as CommandDef, {
      rawArgs: [],
    });

    expect(process.exitCode).toBe(savedExitCode);
    expect(logSpy).toHaveBeenCalledWith('everything up to date');
  });
});
