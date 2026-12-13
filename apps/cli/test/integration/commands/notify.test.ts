// #88: the one notification an install, update or outdated run sends when it
// ends. The words come from the run's report, and the way out is
// terminal-notifier when it is on PATH, osascript otherwise, and one hint when
// neither works. Every call goes through the runner, so these run against
// fakes and never post a real notification.

import { describe, expect, it, vi } from 'vitest';
import {
  mutationNotificationText,
  outdatedNotificationText,
  sendNotification,
} from '../../../src/commands/notify';
import type { OutdatedReport } from '../../../src/commands/outdated';
import { buildMutationReport } from '../../../src/plugins/mutation-report';
import type { ExecResult, PackageStatus, PluginContext } from '../../../src/plugins/types';

const status = (name: string, outdated: boolean): PackageStatus => ({
  ref: { kind: 'formula', name },
  installed: true,
  installedVersion: '1',
  ...(outdated ? { latestVersion: '2', updateStatus: 'outdated' as const } : {}),
  updateStatus: outdated ? 'outdated' : 'current',
});

// brew updates git and jq and leaves fd behind, npm updates eslint, and pip
// fails as a whole before it could select anything.
const updateReport = buildMutationReport('update', [
  {
    kind: 'ran',
    pluginId: 'brew',
    refs: ['git', 'jq', 'fd'].map((name) => ({ kind: 'formula', name })),
    before: [status('git', true), status('jq', true), status('fd', true)],
    after: [status('git', false), status('jq', false), status('fd', true)],
  },
  {
    kind: 'ran',
    pluginId: 'npm',
    refs: [{ kind: 'formula', name: 'eslint' }],
    before: [status('eslint', true)],
    after: [status('eslint', false)],
  },
  { kind: 'failed', pluginId: 'pip', refs: [], reason: 'pip: broken venv' },
]);

const installReport = buildMutationReport('install', [
  {
    kind: 'ran',
    pluginId: 'brew',
    refs: [{ kind: 'formula', name: 'jq' }],
    before: [],
    after: [status('jq', false)],
  },
]);

const outdatedReport: OutdatedReport = {
  totalOutdated: 3,
  totalUncheckable: 0,
  totalHeldBack: 0,
  plugins: [
    {
      pluginId: 'brew',
      displayName: 'Homebrew',
      available: true,
      checkFailed: false,
      outdated: [status('git', true), status('jq', true)],
      heldBack: [],
      uncheckable: [],
    },
    {
      pluginId: 'npm',
      displayName: 'npm',
      available: true,
      checkFailed: false,
      outdated: [status('eslint', true)],
      heldBack: [],
      uncheckable: [],
    },
    {
      pluginId: 'pnpm',
      displayName: 'pnpm',
      available: true,
      checkFailed: false,
      outdated: [],
      heldBack: [],
      uncheckable: [],
    },
    {
      pluginId: 'pip',
      displayName: 'pip',
      available: false,
      reason: 'boom',
      checkFailed: true,
      outdated: [],
      heldBack: [],
      uncheckable: [],
    },
  ],
};

describe('the notification text (#88)', () => {
  it.each([
    [
      'an update',
      mutationNotificationText(updateReport),
      'Updated 3 packages across 2 plugins. 2 failed.',
    ],
    [
      'an install',
      mutationNotificationText(installReport),
      'Installed 1 package across 1 plugin. 0 failed.',
    ],
    [
      'outdated',
      outdatedNotificationText(outdatedReport),
      '3 packages outdated across 2 plugins. 1 failed.',
    ],
  ])('words %s from its report', (_run, text, expected) => {
    expect(text).toBe(expected);
  });
});

// A context whose runner answers each binary with the given exit code, and
// throws for one it is told is missing, the way a spawn that finds nothing
// can.
function contextFor(answers: {
  notifierOnPath: boolean;
  notifier?: number;
  osascript: number | 'throws';
}) {
  const run = vi.fn(async (cmd: string, _args: readonly string[]): Promise<ExecResult> => {
    const code = cmd === 'terminal-notifier' ? answers.notifier : answers.osascript;
    if (code === 'throws' || code === undefined) throw new Error(`spawn ${cmd} ENOENT`);
    return { stdout: '', stderr: code === 0 ? '' : 'refused', exitCode: code };
  });
  const warn = vi.fn();
  const ctx: PluginContext = {
    exec: { run, onPath: (cmd) => cmd === 'terminal-notifier' && answers.notifierOnPath },
    log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
    signal: new AbortController().signal,
  };
  return { ctx, run, warn };
}

const NOTIFIER = [
  'terminal-notifier',
  '-title',
  'macup',
  '-message',
  'Updated 1 package across 1 plugin. 0 failed.',
];
const OSASCRIPT = [
  'osascript',
  '-e',
  'display notification "Updated 1 package across 1 plugin. 0 failed." with title "macup"',
];

describe('sending the notification (#88)', () => {
  it.each([
    {
      when: 'terminal-notifier is on PATH',
      notifierOnPath: true,
      notifier: 0,
      osascript: 0,
      calls: [NOTIFIER],
      channel: 'terminal-notifier',
    },
    {
      when: 'terminal-notifier is not on PATH',
      notifierOnPath: false,
      osascript: 0,
      calls: [OSASCRIPT],
      channel: 'osascript',
    },
    {
      when: 'terminal-notifier fails',
      notifierOnPath: true,
      notifier: 1,
      osascript: 0,
      calls: [NOTIFIER, OSASCRIPT],
      channel: 'osascript',
    },
    {
      when: 'neither works',
      notifierOnPath: true,
      notifier: 1,
      osascript: 'throws' as const,
      calls: [NOTIFIER, OSASCRIPT],
      channel: undefined,
    },
  ])('when $when, sends through $channel and hints only when nothing worked', async (row) => {
    const { ctx, run, warn } = contextFor(row);
    const channel = await sendNotification(ctx, 'Updated 1 package across 1 plugin. 0 failed.');

    expect(channel).toBe(row.channel);
    expect(run.mock.calls.map(([cmd, args]) => [cmd, ...args])).toEqual(row.calls);
    expect(warn).toHaveBeenCalledTimes(row.channel === undefined ? 1 : 0);
  });
});
