// #88: `macup schedule` writes a LaunchAgent and hands it to launchctl. Every
// launchctl and plutil call goes through the fixture runner, and the agent's
// home is a temporary directory, so nothing here touches the real launchd.

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCHEDULE_ARGS } from '../../../src/cli/surface';
import {
  SCHEDULE_LABEL,
  type ScheduleDeps,
  describeSchedule,
  runSchedule,
  scheduleRequest,
} from '../../../src/commands/schedule';
import { ErrSchedule, ErrUsage } from '../../../src/errors';
import { type FixtureEntry, FixtureExecRunner } from '../../../src/exec/fixtures';
import { runMain } from '../../fixtures/run-main';

const UID = 501;
const ok = { stdout: '', stderr: '', exitCode: 0 };

let home: string;
let plistPath: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'macup-schedule-'));
  plistPath = join(home, 'Library', 'LaunchAgents', `${SCHEDULE_LABEL}.plist`);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const bootstrap = (result = ok): FixtureEntry => ({
  cmd: 'launchctl',
  args: ['bootstrap', `gui/${UID}`, plistPath],
  result,
});
const bootout = (): FixtureEntry => ({
  cmd: 'launchctl',
  args: ['bootout', `gui/${UID}/${SCHEDULE_LABEL}`],
  result: ok,
});

function deps(
  fixtures: readonly FixtureEntry[],
  over: { env?: NodeJS.ProcessEnv; onPath?: readonly string[] } = {},
): ScheduleDeps & { exec: FixtureExecRunner } {
  return {
    exec: new FixtureExecRunner({
      fixtures,
      onPath: over.onPath ?? ['macup', 'launchctl', 'plutil'],
      strictConsume: true,
    }),
    signal: new AbortController().signal,
    home,
    env: over.env ?? { PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
    uid: UID,
  };
}

// The plist launchd reads, with the parts a row varies.
function plist(args: readonly string[], env: Record<string, string>, calendar: string): string {
  const state = join(home, '.local', 'state');
  const out = join(state, 'macup', 'schedule-output.log');
  const strings = (xs: readonly string[]) => xs.map((x) => `\t\t<string>${x}</string>`).join('\n');
  const envEntries = Object.entries(env)
    .map(([k, v]) => `\t\t<key>${k}</key>\n\t\t<string>${v}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${SCHEDULE_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${strings(['/usr/bin/env', 'macup', ...args, '--log', join(state, 'macup', 'schedule.log')])}
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
${envEntries}
\t</dict>
\t<key>StartCalendarInterval</key>
\t<dict>
${calendar}
\t</dict>
\t<key>StandardOutPath</key>
\t<string>${out}</string>
\t<key>StandardErrorPath</key>
\t<string>${out}</string>
</dict>
</plist>
`;
}

const DAILY =
  '\t\t<key>Hour</key>\n\t\t<integer>9</integer>\n\t\t<key>Minute</key>\n\t\t<integer>0</integer>';
const WEEKLY = `\t\t<key>Weekday</key>\n\t\t<integer>1</integer>\n${DAILY}`;

describe('macup schedule install (#88)', () => {
  it.each([
    [['--applist', 'work.yaml'], 'work.yaml'],
    [[], 'other.yaml'],
  ] as const)('records the absolute applist path selected by %j', async (args, file) => {
    const { code, stdout } = await runMain(['schedule', 'install', ...args, '--dry-run'], {
      env: { MACUP_APPLIST: 'other.yaml' },
      cwd: home,
      home,
      fixtures: [],
      onPath: ['macup'],
    });

    expect(code).toBe(0);
    expect(stdout).toContain(`<key>MACUP_APPLIST</key>\n\t\t<string>${join(home, file)}</string>`);
    expect(existsSync(plistPath)).toBe(false);
  });

  it.each([
    {
      when: 'by default',
      request: {},
      env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
      args: ['outdated', '--notify'],
      calendar: DAILY,
    },
    {
      when: 'weekly, with --update, carrying the applist and state the shell named',
      request: { interval: 'weekly', update: true },
      env: {
        PATH: '/usr/bin:/bin',
        XDG_CONFIG_HOME: '/Users/u/config',
        MACUP_APPLIST: '/Users/u/work & home.yaml',
      },
      args: ['all', 'update', '--yes', '--notify'],
      calendar: WEEKLY,
    },
  ])('writes the agent and loads it $when', async (row) => {
    const d = deps([bootstrap()], { env: { ...row.env, HOME: home, TERM: 'xterm' } });
    const run = vi.spyOn(d.exec, 'run');
    const result = await runSchedule(d, { action: 'install', ...row.request });

    const expected = plist(
      row.args,
      Object.fromEntries(Object.entries(row.env).map(([k, v]) => [k, v.replaceAll('&', '&amp;')])),
      row.calendar,
    );
    expect(await readFile(plistPath, 'utf8')).toBe(expected);
    expect(result).toMatchObject({ status: 'installed', plistPath });
    expect(run.mock.calls.map(([cmd, args]) => [cmd, ...args])).toEqual([
      ['launchctl', 'bootstrap', `gui/${UID}`, plistPath],
    ]);
  });
});

// An agent already in place, as a previous install left it.
async function installed(text = 'old'): Promise<void> {
  await mkdir(join(home, 'Library', 'LaunchAgents'), { recursive: true });
  await writeFile(plistPath, text, 'utf8');
}

describe('macup schedule, the rest of its life (#88)', () => {
  it('unloads an agent already in place before it loads the new one', async () => {
    await installed();
    const d = deps([bootout(), bootstrap()]);
    const run = vi.spyOn(d.exec, 'run');
    await runSchedule(d, { action: 'install', interval: 'weekly' });

    expect(run.mock.calls.map(([, args]) => args[0])).toEqual(['bootout', 'bootstrap']);
    expect(await readFile(plistPath, 'utf8')).toContain('<key>Weekday</key>');
  });

  it('reports what the agent runs and when, or that there is none', async () => {
    const d = deps([
      {
        cmd: 'plutil',
        args: ['-convert', 'json', '-o', '-', plistPath],
        result: {
          ...ok,
          stdout: JSON.stringify({
            Label: SCHEDULE_LABEL,
            ProgramArguments: [
              '/usr/bin/env',
              'macup',
              'all',
              'update',
              '--yes',
              '--notify',
              '--log',
              '/s/schedule.log',
            ],
            StartCalendarInterval: { Weekday: 1, Hour: 9, Minute: 0 },
          }),
        },
      },
    ]);
    expect(await runSchedule(d, {})).toEqual({ status: 'not-installed', plistPath });

    await installed();
    expect(await runSchedule(d, {})).toEqual({
      status: 'scheduled',
      plistPath,
      interval: 'weekly',
      command: ['macup', 'all', 'update', '--yes', '--notify'],
      logPath: '/s/schedule.log',
    });
  });

  it('unloads and deletes the agent, and says so when there is none', async () => {
    await installed();
    const d = deps([bootout()]);
    const run = vi.spyOn(d.exec, 'run');

    expect(await runSchedule(d, { action: 'remove' })).toEqual({ status: 'removed', plistPath });
    expect(run).toHaveBeenCalledTimes(1);
    expect(existsSync(plistPath)).toBe(false);
    expect(await runSchedule(d, { action: 'remove' })).toEqual({
      status: 'not-installed',
      plistPath,
    });
  });

  it.each([
    {
      action: 'install',
      before: undefined,
      prints: ['<string>outdated</string>', `[dry-run] launchctl bootstrap gui/${UID} PLIST`],
    },
    {
      action: 'remove',
      before: 'old',
      prints: [`[dry-run] launchctl bootout gui/${UID}/${SCHEDULE_LABEL}`, '[dry-run] rm PLIST'],
    },
  ])(
    '$action --dry-run prints the plist and the commands, and writes and runs nothing',
    async (row) => {
      if (row.before) await installed(row.before);
      const d = deps([]);
      const out = describeSchedule(await runSchedule(d, { action: row.action, dryRun: true })).join(
        '\n',
      );

      for (const text of row.prints) expect(out).toContain(text.replace('PLIST', plistPath));
      expect(existsSync(plistPath)).toBe(row.before !== undefined);
      if (row.before) expect(await readFile(plistPath, 'utf8')).toBe(row.before);
      expect(existsSync(join(home, '.local'))).toBe(false);
    },
  );

  it.each([
    {
      when: 'an interval it does not know',
      request: { action: 'install', interval: 'hourly' },
      error: ErrUsage,
    },
    {
      when: 'an install flag on another action',
      request: { action: 'remove', update: true },
      error: ErrUsage,
    },
    {
      when: 'to install while macup is not on PATH',
      request: { action: 'install' },
      onPath: ['launchctl'],
      error: ErrSchedule,
    },
    {
      when: 'to install when launchctl refuses the job',
      request: { action: 'install' },
      fixtures: () => [
        bootstrap({ stdout: '', stderr: 'Bootstrap failed: 5: Input/output error', exitCode: 5 }),
      ],
      error: ErrSchedule,
    },
    {
      when: 'to remove when launchctl cannot unload a loaded job',
      request: { action: 'remove' },
      before: 'old',
      fixtures: () => [
        { ...bootout(), result: { stdout: '', stderr: 'Boot-out failed: 1', exitCode: 1 } },
        { cmd: 'launchctl', args: ['print', `gui/${UID}/${SCHEDULE_LABEL}`], result: ok },
      ],
      error: ErrSchedule,
    },
  ])('refuses $when and leaves the agent as it was', async (row) => {
    if (row.before) await installed(row.before);
    const d = deps(row.fixtures?.() ?? [], { onPath: row.onPath });

    const refused = runSchedule(d, row.request);
    await expect(refused).rejects.toThrow(row.error);
    await expect(refused).rejects.toMatchObject({ exitCode: 1 });
    expect(existsSync(plistPath)).toBe(row.before !== undefined);
  });

  // citty parses the flags; these rows hold what it hands over to the request
  // the core reads, the empty values included.
  it.each([
    { raw: ['install', '--interval', 'weekly', '--update'], interval: 'weekly' },
    { raw: ['install', '--interval=weekly', '--dry-run'], interval: 'weekly' },
    { raw: ['install', '--interval'], interval: 'usage' },
    { raw: ['install', '--interval='], interval: 'usage' },
  ])('reads $raw from the command line', async (row) => {
    const request = scheduleRequest(parseArgs(row.raw, SCHEDULE_ARGS));
    const d = deps([]);

    if (row.interval === 'usage') {
      await expect(runSchedule(d, request)).rejects.toThrow(ErrUsage);
      return;
    }
    const result = await runSchedule(d, { ...request, dryRun: true });
    expect(result.status === 'dry-run' && result.plist).toContain('<key>Weekday</key>');
    expect(request.update).toBe(row.raw.includes('--update'));
  });
});
