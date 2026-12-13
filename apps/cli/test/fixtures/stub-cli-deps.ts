// A hand-built `CliDeps` for a suite that drives a command factory in process
// without bootstrap (#647): no plugins, a runner that answers every call with
// an empty success and reports nothing on PATH, a silent logger, a config dir
// that does not exist, and a store that tracks nothing and saves nothing. A
// suite overrides only the fields its verbs read beyond these.

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CommandDef, runCommand } from 'citty';
import type { CliDeps } from '../../src/cli/types';

const EXEC = {
  run: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
  onPath: () => false,
};
const LOG = { info() {}, warn() {}, error() {}, debug() {} };

/**
 * A `resolvePaths` that points at `configDir`, which the caller keeps absent,
 * so a verb finds no applist, no backups and nothing to scan.
 */
export function absentConfigPaths(configDir: string): CliDeps['resolvePaths'] {
  return () => ({
    applistPath: join(configDir, 'applist.yaml'),
    configDir,
    backupDir: join(configDir, 'backups'),
    source: 'home-macup' as const,
    explicit: false,
  });
}

/**
 * Fields to replace. A stub may be partial (a store with only the methods a
 * verb calls), so the values are unchecked, but the keys must be `CliDeps`'s.
 */
type StubOverrides = { readonly [K in keyof CliDeps]?: unknown };

/**
 * The stub deps with `overrides` laid over them. The plugin context shares the
 * stub runner, logger and signal, so a verb that probes a registry plugin
 * reaches the same stubs the host does. The default config dir is a fresh
 * path under the OS temp dir that nothing creates, so no two runs share one.
 */
export function stubCliDeps(overrides: StubOverrides = {}): CliDeps {
  const signal = new AbortController().signal;
  return {
    registry: [],
    exec: EXEC,
    log: LOG,
    signal,
    pluginContext: { exec: EXEC, log: LOG, signal },
    resolvePaths: absentConfigPaths(join(tmpdir(), `macup-stub-${randomUUID()}`, 'no-config')),
    getStore: async () => ({
      list: () => [],
      selectionFor: () => ({ pinned: new Map(), skipped: new Set() }),
      add: () => ({ added: [], skipped: [] }),
      save: async () => ({ changed: false }),
    }),
    ...overrides,
  } as unknown as CliDeps;
}

/** Run a built citty command with `rawArgs`, as the dispatcher would. */
export async function runDef(def: unknown, rawArgs: readonly string[]): Promise<void> {
  await runCommand(def as CommandDef, { rawArgs: [...rawArgs] });
}
