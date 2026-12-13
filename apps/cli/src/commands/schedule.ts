/**
 * `macup schedule`: run macup on a schedule through a launchd agent, with a
 * log and a notification, for a machine nobody is watching (#88, ADR 0079).
 *
 * `schedule install` writes a LaunchAgent plist to `~/Library/LaunchAgents/`
 * and loads it with `launchctl bootstrap`. The job runs `macup outdated` by
 * default, or `macup all update --yes` under `--update`, and always passes
 * `--notify` and `--log` with a file in the state directory. `schedule remove`
 * unloads the agent and deletes the plist. Bare `schedule` reads the plist
 * back and says what it runs and when.
 *
 * The job starts `macup` through `/usr/bin/env` with the PATH of the shell
 * that installed it. launchd gives an agent a bare PATH, on which neither
 * macup nor any backend would be found, and the name on PATH outlives an
 * upgrade that moves the binary.
 *
 * The core ({@link runSchedule}) returns data and prints nothing (ADR 0054),
 * and every launchctl and plutil call goes through `ExecRunner`, so the tests
 * drive it against a fixture runner and a temporary home.
 *
 * @module
 */

import { existsSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defineCommand } from 'citty';
import { z } from 'zod';
import { nounCommandDef } from '../cli/surface';
import type { CliDeps, ParsedArgs } from '../cli/types';
import { stateDir } from '../config/runs';
import { ErrSchedule, ErrUsage } from '../errors';
import { boundedFailureMessage, safeParseJson } from '../plugins/helpers';
import type { ExecRunner } from '../plugins/types';
import * as logui from '../ui/log';

/** The agent's launchd label, and the plist's file name without `.plist`. */
export const SCHEDULE_LABEL = 'io.github.jv-k.macup';

/** How often the job runs. */
export type ScheduleInterval = 'daily' | 'weekly';

const INTERVALS: readonly ScheduleInterval[] = ['daily', 'weekly'];

function isInterval(value: string): value is ScheduleInterval {
  return (INTERVALS as readonly string[]).includes(value);
}

// 09:00 local time, and Monday for a weekly job. launchd runs a calendar job
// it missed while the Mac slept as soon as it wakes.
const HOUR = 9;
const WEEKDAY = 1;

// The variables the job takes from the shell that installed it, when set:
// PATH so it finds macup and the backends, and the ones that say where the
// applist and the state directory are.
const PASSED_ENV = ['PATH', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'MACUP_APPLIST', 'MACUP_CONFIG'];

/** Everything {@link runSchedule} reads, injected so no branch needs the real launchd. */
export interface ScheduleDeps {
  readonly exec: ExecRunner;
  readonly signal: AbortSignal;
  /** The home directory the agent's plist goes under. */
  readonly home: string;
  /** The installing shell's environment, read for {@link PASSED_ENV} and the state directory. */
  readonly env: NodeJS.ProcessEnv;
  /** The user id that names the launchd GUI domain, `gui/<uid>`. */
  readonly uid: number;
}

/**
 * What the command line asked for, unvalidated: the action positional and
 * the three flags.
 */
export interface ScheduleRequest {
  /** `install`, `remove`, or absent for the status. */
  readonly action?: string;
  /** `--interval`, install only. */
  readonly interval?: string;
  /** `--update`, install only. */
  readonly update?: boolean;
  /** `--dry-run`: return the plist and the commands, and write and run nothing. */
  readonly dryRun?: boolean;
}

/** What the plist says, as status reads it back. */
export interface ScheduleSpec {
  readonly interval: ScheduleInterval;
  /** The macup command the job runs, `macup` first. */
  readonly command: readonly string[];
  /** Where the job's subprocess log goes. */
  readonly logPath: string;
}

/** What a run of {@link runSchedule} found or did. */
export type ScheduleResult =
  | ({ readonly status: 'installed'; readonly plistPath: string } & ScheduleSpec)
  | { readonly status: 'removed' | 'not-installed'; readonly plistPath: string }
  | {
      readonly status: 'dry-run';
      readonly plistPath: string;
      /** The plist an install would write; absent for a remove. */
      readonly plist?: string;
      /** Each command a real run would start, in order, as one line. */
      readonly commands: readonly string[];
    }
  | ({ readonly status: 'scheduled'; readonly plistPath: string } & ScheduleSpec);

/** Where the agent's plist lives. */
export function plistPathFor(home: string): string {
  return join(home, 'Library', 'LaunchAgents', `${SCHEDULE_LABEL}.plist`);
}

function xml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function keyed(indent: string, entries: readonly (readonly [string, string])[]): string[] {
  return entries.flatMap(([key, value]) => [
    `${indent}<key>${xml(key)}</key>`,
    `${indent}${value}`,
  ]);
}

/** The macup command the job runs, before `--log`. */
function jobCommand(update: boolean): string[] {
  return update
    ? ['macup', 'all', 'update', '--yes', '--notify']
    : ['macup', 'outdated', '--notify'];
}

/** The plist launchd reads, as text. */
export function renderPlist(
  spec: ScheduleSpec,
  env: NodeJS.ProcessEnv,
  outputPath: string,
): string {
  const args = ['/usr/bin/env', ...spec.command, '--log', spec.logPath];
  const passed = PASSED_ENV.flatMap((name) => {
    const value = env[name];
    return value ? [[name, `<string>${xml(value)}</string>`] as const] : [];
  });
  const calendar = [
    ...(spec.interval === 'weekly' ? [['Weekday', `<integer>${WEEKDAY}</integer>`] as const] : []),
    ['Hour', `<integer>${HOUR}</integer>`] as const,
    ['Minute', '<integer>0</integer>'] as const,
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    ...keyed('\t', [['Label', `<string>${SCHEDULE_LABEL}</string>`]]),
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    ...args.map((a) => `\t\t<string>${xml(a)}</string>`),
    '\t</array>',
    '\t<key>EnvironmentVariables</key>',
    '\t<dict>',
    ...keyed('\t\t', passed),
    '\t</dict>',
    '\t<key>StartCalendarInterval</key>',
    '\t<dict>',
    ...keyed('\t\t', calendar),
    '\t</dict>',
    ...keyed('\t', [
      ['StandardOutPath', `<string>${xml(outputPath)}</string>`],
      ['StandardErrorPath', `<string>${xml(outputPath)}</string>`],
    ]),
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function line(cmd: string, args: readonly string[]): string {
  return [cmd, ...args].join(' ');
}

async function install(deps: ScheduleDeps, req: ScheduleRequest): Promise<ScheduleResult> {
  const interval = req.interval ?? 'daily';
  if (!isInterval(interval)) {
    throw new ErrUsage(`--interval takes daily or weekly${interval ? `, not ${interval}` : ''}`);
  }
  if (!deps.exec.onPath('macup')) {
    throw new ErrSchedule(
      'macup is not on PATH, so launchd could not start it. Install macup with Homebrew or npm, then run `macup schedule install` again.',
    );
  }
  const state = stateDir(deps.env, deps.home);
  const spec: ScheduleSpec = {
    interval,
    command: jobCommand(req.update === true),
    logPath: join(state, 'schedule.log'),
  };
  const plistPath = plistPathFor(deps.home);
  const plist = renderPlist(spec, deps.env, join(state, 'schedule-output.log'));
  const domain = `gui/${deps.uid}`;
  // A job already loaded is unloaded first, so a second install replaces it.
  const replacing = existsSync(plistPath);
  const bootout = ['bootout', `${domain}/${SCHEDULE_LABEL}`];
  const bootstrap = ['bootstrap', domain, plistPath];

  if (req.dryRun) {
    const commands = [
      ...(replacing ? [line('launchctl', bootout)] : []),
      line('launchctl', bootstrap),
    ];
    return { status: 'dry-run', plistPath, plist, commands };
  }

  if (replacing) await deps.exec.run('launchctl', bootout, { signal: deps.signal });
  await mkdir(dirname(plistPath), { recursive: true });
  await mkdir(state, { recursive: true });
  await writeFile(plistPath, plist, 'utf8');
  const loaded = await deps.exec.run('launchctl', bootstrap, { signal: deps.signal });
  if (loaded.exitCode !== 0) {
    // A plist launchd refused would read as installed to the status.
    await unlink(plistPath);
    throw new ErrSchedule(
      `launchctl could not load the schedule: ${boundedFailureMessage(loaded)}`,
    );
  }
  return { status: 'installed', plistPath, ...spec };
}

async function remove(deps: ScheduleDeps, req: ScheduleRequest): Promise<ScheduleResult> {
  const plistPath = plistPathFor(deps.home);
  if (!existsSync(plistPath)) return { status: 'not-installed', plistPath };
  const bootout = ['bootout', `gui/${deps.uid}/${SCHEDULE_LABEL}`];
  if (req.dryRun) {
    return {
      status: 'dry-run',
      plistPath,
      commands: [line('launchctl', bootout), line('rm', [plistPath])],
    };
  }
  // A job that is not loaded makes bootout fail too, and then the plist can
  // go. One launchd still holds keeps its plist, so status still shows it.
  const out = await deps.exec.run('launchctl', bootout, { signal: deps.signal });
  if (out.exitCode !== 0) {
    const label = `gui/${deps.uid}/${SCHEDULE_LABEL}`;
    const still = await deps.exec.run('launchctl', ['print', label], {
      signal: deps.signal,
      kind: 'query',
    });
    if (still.exitCode === 0) {
      throw new ErrSchedule(
        `launchctl could not unload the schedule, so the plist stays: ${boundedFailureMessage(out)}`,
      );
    }
  }
  await unlink(plistPath);
  return { status: 'removed', plistPath };
}

// The keys status reads back. plutil converts the plist to JSON, so its
// answer is checked like any other external input.
const PlistJson = z.object({
  ProgramArguments: z.array(z.string()),
  StartCalendarInterval: z.object({ Weekday: z.number().optional() }),
});

async function status(deps: ScheduleDeps): Promise<ScheduleResult> {
  const plistPath = plistPathFor(deps.home);
  if (!existsSync(plistPath)) return { status: 'not-installed', plistPath };
  const read = await deps.exec.run('plutil', ['-convert', 'json', '-o', '-', plistPath], {
    signal: deps.signal,
    kind: 'query',
  });
  const parsed = PlistJson.safeParse(read.exitCode === 0 ? safeParseJson(read.stdout) : undefined);
  if (!parsed.success) {
    throw new ErrSchedule(
      `Could not read ${plistPath}. Run \`macup schedule install\` to rewrite it.`,
    );
  }
  const args = parsed.data.ProgramArguments.slice(1);
  const log = args.indexOf('--log');
  return {
    status: 'scheduled',
    plistPath,
    interval: parsed.data.StartCalendarInterval.Weekday === undefined ? 'daily' : 'weekly',
    command: log === -1 ? args : args.slice(0, log),
    logPath: log === -1 ? '' : (args[log + 1] ?? ''),
  };
}

/**
 * Install, remove, or report the schedule.
 * @throws ErrUsage for an unknown action, an unknown interval, or an install
 * flag given to another action. @throws ErrSchedule when macup is not on PATH,
 * launchctl refuses the job, or the plist cannot be read back.
 */
export async function runSchedule(
  deps: ScheduleDeps,
  req: ScheduleRequest,
): Promise<ScheduleResult> {
  const action = req.action ?? 'status';
  if (action !== 'install' && (req.interval !== undefined || req.update)) {
    throw new ErrUsage('--interval and --update go with `macup schedule install`');
  }
  if (action === 'install') return install(deps, req);
  if (action === 'remove') return remove(deps, req);
  if (action === 'status') {
    if (req.dryRun) throw new ErrUsage('--dry-run goes with `macup schedule install` or `remove`');
    return status(deps);
  }
  throw new ErrUsage(`unknown schedule action \`${action}\`: use install or remove`);
}

/** The lines a result prints, for the action to write. */
export function describeSchedule(result: ScheduleResult): string[] {
  switch (result.status) {
    case 'dry-run':
      return [
        ...(result.plist ? [`Would write ${result.plistPath}:`, '', result.plist] : []),
        ...result.commands.map((c) => `[dry-run] ${c}`),
      ];
    case 'installed':
    case 'scheduled': {
      const when = result.interval === 'weekly' ? 'weekly, on Monday at 09:00' : 'daily at 09:00';
      return [
        result.status === 'installed'
          ? logui.success('Schedule installed.')
          : 'Schedule: installed',
        `  Runs:     ${result.command.join(' ')}`,
        `  When:     ${when}`,
        `  Log:      ${result.logPath}`,
        `  Plist:    ${result.plistPath}`,
      ];
    }
    case 'removed':
      return [logui.success('Schedule removed.')];
    case 'not-installed':
      return ['Schedule: not installed. Run `macup schedule install` to add one.'];
  }
}

/** The request citty's parsed {@link SCHEDULE_ARGS} stand for. */
export function scheduleRequest(args: ParsedArgs): ScheduleRequest {
  return {
    action: typeof args.action === 'string' ? args.action : undefined,
    interval: typeof args.interval === 'string' ? args.interval : undefined,
    update: Boolean(args.update),
    dryRun: Boolean(args['dry-run']),
  };
}

/** `macup schedule [install|remove]`. */
export function buildScheduleCommand(deps: CliDeps) {
  return defineCommand({
    ...nounCommandDef('schedule'),
    /** @throws see {@link runSchedule}. */
    async run({ args }) {
      // launchd runs outside the directory where the user selected the applist.
      const { explicit, applistPath } = deps.resolvePaths();
      const result = await runSchedule(
        {
          exec: deps.exec,
          signal: deps.signal,
          home: deps.home,
          env: explicit ? { ...deps.env, MACUP_APPLIST: applistPath } : deps.env,
          uid: process.getuid?.() ?? 0,
        },
        scheduleRequest(args),
      );
      for (const l of describeSchedule(result)) logui.print(l);
    },
  });
}
