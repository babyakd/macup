import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import brewPlugin from '../../../plugins/brew';
import { type FixtureEntry, FixtureExecRunner, loadFixtures } from '../../../src/exec/fixtures';
import type { ExecRunOptions, PluginContext } from '../../../src/plugins/types';

/** Every call a spied `ctx.exec.run` received, as `[cmd, ...args]`. */
const argv = (run: { mock: { calls: unknown[][] } }): string[][] =>
  run.mock.calls.map(([cmd, args]) => [cmd as string, ...(args as string[])]);

const FIXTURE_PATH = join(__dirname, '../../fixtures/recordings/brew.json');

async function makeCtx(): Promise<PluginContext> {
  const fixtures = await loadFixtures(FIXTURE_PATH);
  return {
    exec: new FixtureExecRunner({ fixtures, onPath: ['brew'] }),
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    signal: new AbortController().signal,
  };
}

describe('brew plugin — manifest', () => {
  it('declares formulas and casks subtypes, darwin supportedOS, brew requires', () => {
    expect(brewPlugin.manifest.id).toBe('brew');
    expect(brewPlugin.manifest.subtypes?.map((s) => s.id)).toEqual(['formulas', 'casks']);
    expect(brewPlugin.manifest.supportedOS).toContain('darwin');
    expect(brewPlugin.manifest.requires).toContain('brew');
    expect(brewPlugin.manifest.configKeys).toEqual(['brew.formulas', 'brew.casks']);
    expect(brewPlugin.manifest.capabilities.install).toBe(true);
    expect(brewPlugin.manifest.capabilities.update).toBe(true);
    expect(brewPlugin.manifest.capabilities.outdated).toBe(true);
  });

  // #138: the manifest table is now the one place brew's subtype knowledge
  // lives — no `configKeyFor` method, and `configKeys` is derived from it.
  it("declares the subtype table itself — each entry's kind, applist key, and shortcut flag", () => {
    expect(brewPlugin.manifest.subtypes).toEqual([
      {
        id: 'formulas',
        displayName: 'Formulas',
        kind: 'formula',
        configKey: 'brew.formulas',
        flag: 'formula',
      },
      { id: 'casks', displayName: 'Casks', kind: 'cask', configKey: 'brew.casks', flag: 'cask' },
    ]);
    expect(brewPlugin.manifest).not.toHaveProperty('configKeyFor');
  });

  // #170: brew lists a tapped formula or cask by its bare name, so a tracked
  // `user/tap/foo` has to denote the same package as the listed `foo`.
  it.each([
    ['jv-k/tap/foo', 'foo'],
    ['homebrew/cask/firefox', 'firefox'],
    ['ripgrep', 'ripgrep'],
  ])('reads %s as the package %s', (spelling, identity) => {
    expect(brewPlugin.manifest.packageIdentity?.(spelling)).toBe(identity);
  });
});

describe('brew plugin — check()', () => {
  it('resolves when brew is on PATH', async () => {
    const ctx = await makeCtx();
    await expect(brewPlugin.check(ctx)).resolves.toBeUndefined();
  });

  it('throws ErrPluginUnavailable when brew is missing', async () => {
    const ctx = {
      exec: new FixtureExecRunner({ fixtures: [], onPath: [] }),
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      signal: new AbortController().signal,
    };
    await expect(brewPlugin.check(ctx)).rejects.toThrow(/brew/);
  });
});

describe('brew plugin — list', () => {
  it('returns formulas when subtype is "formulas"', async () => {
    const ctx = await makeCtx();
    const result = await brewPlugin.list(ctx, { subtype: 'formulas' });
    const names = result.map((p) => p.ref.name);
    expect(names).toEqual(['git', 'curl', 'jq', 'ripgrep']);
    expect(result.every((p) => p.ref.kind === 'formula')).toBe(true);
  });

  it('returns casks when subtype is "casks"', async () => {
    const ctx = await makeCtx();
    const result = await brewPlugin.list(ctx, { subtype: 'casks' });
    expect(result.map((p) => p.ref.name)).toEqual(['firefox', 'visual-studio-code']);
    expect(result.every((p) => p.ref.kind === 'cask')).toBe(true);
  });

  it('returns both formulas and casks when subtype is unset', async () => {
    const ctx = await makeCtx();
    const result = await brewPlugin.list(ctx, {});
    expect(result).toHaveLength(6);
  });

  it('tags each package with its subtype so skip/pin can scope per subtype', async () => {
    const ctx = await makeCtx();
    const result = await brewPlugin.list(ctx, {});
    expect(result.find((p) => p.ref.name === 'git')?.ref.subtype).toBe('formulas');
    expect(result.find((p) => p.ref.kind === 'cask')?.ref.subtype).toBe('casks');
  });

  it('flags outdated packages with latestVersion from `brew outdated --json=v2`', async () => {
    const ctx = await makeCtx();
    const result = await brewPlugin.list(ctx, { subtype: 'formulas' });
    const git = result.find((p) => p.ref.name === 'git');
    expect(git?.updateStatus).toBe('outdated');
    expect(git?.installedVersion).toBe('2.40.0');
    expect(git?.latestVersion).toBe('2.43.0');
  });

  it('marks non-outdated packages accurately', async () => {
    const ctx = await makeCtx();
    const result = await brewPlugin.list(ctx, { subtype: 'formulas' });
    const curl = result.find((p) => p.ref.name === 'curl');
    expect(curl?.updateStatus).toBe('current');
  });

  it('filters to only outdated with onlyOutdated=true', async () => {
    const ctx = await makeCtx();
    const result = await brewPlugin.list(ctx, { subtype: 'formulas', onlyOutdated: true });
    expect(result.map((p) => p.ref.name)).toEqual(['git']);
  });
});

describe('brew plugin — install', () => {
  it('invokes `brew install <name>` for a formula ref', async () => {
    const ctx = await makeCtx();
    const run = vi.spyOn(ctx.exec, 'run');
    await expect(
      brewPlugin.install?.(ctx, [{ kind: 'formula', name: 'jq' }], {}),
    ).resolves.toBeUndefined();
    expect(argv(run)).toContainEqual(['brew', 'install', 'jq']);
  });

  it('invokes `brew install --cask <name>` for a cask ref', async () => {
    const ctx = await makeCtx();
    const run = vi.spyOn(ctx.exec, 'run');
    await expect(
      brewPlugin.install?.(ctx, [{ kind: 'cask', name: 'firefox' }], {}),
    ).resolves.toBeUndefined();
    expect(argv(run)).toContainEqual(['brew', 'install', '--cask', 'firefox']);
  });
});

describe('brew plugin — update', () => {
  it('invokes `brew upgrade <name>` for a formula ref', async () => {
    const ctx = await makeCtx();
    const run = vi.spyOn(ctx.exec, 'run');
    await expect(
      brewPlugin.update?.(ctx, [{ kind: 'formula', name: 'git' }], {}),
    ).resolves.toBeUndefined();
    expect(argv(run)).toContainEqual(['brew', 'upgrade', 'git']);
  });

  it('invokes `brew upgrade --cask <name>` for a cask ref', async () => {
    const ctx = await makeCtx();
    const run = vi.spyOn(ctx.exec, 'run');
    await expect(
      brewPlugin.update?.(ctx, [{ kind: 'cask', name: 'firefox' }], {}),
    ).resolves.toBeUndefined();
    expect(argv(run)).toContainEqual(['brew', 'upgrade', '--cask', 'firefox']);
  });
});

// Homebrew 7 runs `brew autoremove` after every `brew uninstall` unless
// HOMEBREW_NO_AUTOREMOVE is set, which removes formulae no confirmation
// listed (#729, ADR 0039, ADR 0103). Only the uninstall carries it.
describe('brew plugin — HOMEBREW_NO_AUTOREMOVE (#729)', () => {
  const done = { stdout: '', stderr: '', exitCode: 0 };
  it.each<[string, (ctx: PluginContext) => Promise<void> | undefined, string, boolean]>([
    [
      'uninstall a formula',
      (ctx) => brewPlugin.uninstall?.(ctx, [{ kind: 'formula', name: 'jq' }], {}),
      'brew uninstall --formula jq',
      true,
    ],
    [
      'uninstall a cask with --zap',
      (ctx) => brewPlugin.uninstall?.(ctx, [{ kind: 'cask', name: 'iterm2' }], { zap: true }),
      'brew uninstall --cask --zap iterm2',
      true,
    ],
    [
      'upgrade',
      (ctx) => brewPlugin.update?.(ctx, [{ kind: 'formula', name: 'git' }], {}),
      'brew upgrade git',
      false,
    ],
    [
      'install',
      (ctx) => brewPlugin.install?.(ctx, [{ kind: 'formula', name: 'jq' }], {}),
      'brew install jq',
      false,
    ],
  ])('%s: the variable is set only on an uninstall', async (_, act, line, carries) => {
    const [cmd, ...args] = line.split(' ') as [string, ...string[]];
    const exec = new FixtureExecRunner({ fixtures: [{ cmd, args, result: done }] });
    const run = vi.spyOn(exec, 'run');
    const ctx: PluginContext = {
      exec,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      signal: new AbortController().signal,
    };
    await act(ctx);

    expect(argv(run)).toEqual([line.split(' ')]);
    // FixtureExecRunner.run declares two parameters, so the options the
    // plugin passed are read from the spy's raw call.
    const opts = (run.mock.calls[0] as unknown[])[2] as ExecRunOptions;
    expect(opts.env).toEqual(carries ? { HOMEBREW_NO_AUTOREMOVE: '1' } : undefined);
  });
});

describe('brew plugin — search', () => {
  function ctxWith(args: string[], stdout: string): PluginContext {
    return {
      exec: new FixtureExecRunner({
        fixtures: [{ cmd: 'brew', args, result: { stdout, stderr: '', exitCode: 0 } }],
        onPath: ['brew'],
      }),
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      signal: new AbortController().signal,
    };
  }

  it('scopes to --formula for the formulas subtype and returns names', async () => {
    const ctx = ctxWith(['search', '--formula', 'node'], 'node\nnode@18\nnodenv\n');
    const results = await brewPlugin.search?.(ctx, 'node', { subtype: 'formulas' });
    expect(results).toEqual([{ name: 'node' }, { name: 'node@18' }, { name: 'nodenv' }]);
  });

  it('scopes to --cask for the casks subtype', async () => {
    const ctx = ctxWith(['search', '--cask', 'firefox'], 'firefox\nfirefox@developer-edition\n');
    const results = await brewPlugin.search?.(ctx, 'firefox', { subtype: 'casks' });
    expect(results?.map((r) => r.name)).toEqual(['firefox', 'firefox@developer-edition']);
  });

  it('drops ==> section headers and de-dupes if the scope flag is ignored', async () => {
    const ctx = ctxWith(['search', 'node'], '==> Formulae\nnode\nnodenv\n==> Casks\nnode\n');
    const results = await brewPlugin.search?.(ctx, 'node');
    expect(results).toEqual([{ name: 'node' }, { name: 'nodenv' }]);
  });
});

// #128: bare `macup init` should track what a person chose, not the closure
// Homebrew resolved for it. `brew leaves` is the formula set with no dependant.
// It is formula-only, so every installed cask is filed as a leaf.
describe('brew plugin — leaves', () => {
  it('returns the formulas `brew leaves` names, as formula refs', async () => {
    const ctx = await makeCtx();
    const refs = await brewPlugin.leaves?.(ctx, { subtype: 'formulas' });
    expect(refs).toEqual([
      { kind: 'formula', name: 'git', subtype: 'formulas' },
      { kind: 'formula', name: 'ripgrep', subtype: 'formulas' },
    ]);
  });

  it('treats every installed cask as a leaf, since `brew leaves` is formula-only', async () => {
    const ctx = await makeCtx();
    const refs = await brewPlugin.leaves?.(ctx, { subtype: 'casks' });
    expect(refs).toEqual([
      { kind: 'cask', name: 'firefox', subtype: 'casks' },
      { kind: 'cask', name: 'visual-studio-code', subtype: 'casks' },
    ]);
  });

  it('returns formula leaves and every cask when subtype is unset', async () => {
    const ctx = await makeCtx();
    const refs = await brewPlugin.leaves?.(ctx);
    expect(refs?.map((r) => r.name)).toEqual(['git', 'ripgrep', 'firefox', 'visual-studio-code']);
  });

  it('throws when `brew leaves` exits non-zero, so init records a failed backend rather than an empty formulas list', async () => {
    // A non-zero exit is a returned result, not a throw (ExecRunner), so the
    // plugin has to read it: a broken tap would otherwise scaffold no formulas
    // and report nothing, which is the silent no-op ADR 0051 rules out.
    const ctx: PluginContext = {
      exec: new FixtureExecRunner({
        fixtures: [
          {
            cmd: 'brew',
            args: ['leaves'],
            result: {
              stdout: '',
              stderr: 'Error: No available formula with the name "x"',
              exitCode: 1,
            },
          },
        ],
        onPath: ['brew'],
      }),
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      signal: new AbortController().signal,
    };
    await expect(brewPlugin.leaves?.(ctx, { subtype: 'formulas' })).rejects.toThrow(
      /brew leaves exited 1: Error: No available formula/,
    );
  });
});

describe('brew plugin — healthCheck', () => {
  function healthCtx(fixtures: FixtureEntry[], lines: string[]): PluginContext {
    return {
      exec: new FixtureExecRunner({ fixtures, onPath: ['brew'] }),
      log: { info: (m) => lines.push(m), warn: () => {}, error: () => {}, debug: () => {} },
      signal: new AbortController().signal,
    };
  }

  it('invokes `brew doctor`', async () => {
    const lines: string[] = [];
    const ctx = healthCtx(
      [{ cmd: 'brew', args: ['doctor'], result: { stdout: '', stderr: '', exitCode: 0 } }],
      lines,
    );
    await expect(brewPlugin.healthCheck?.(ctx, {})).resolves.toBeUndefined();
    expect(lines).toEqual([]);
  });

  // No `doctor` fixture: a FixtureExecRunner miss throws, so resolving is
  // the proof that nothing ran (#152).
  it('under dryRun prints `[dry-run] brew doctor` and runs nothing', async () => {
    const lines: string[] = [];
    const ctx = healthCtx([], lines);
    await expect(brewPlugin.healthCheck?.(ctx, { dryRun: true })).resolves.toBeUndefined();
    expect(lines).toEqual(['[dry-run] brew doctor']);
  });
});

describe('brew plugin — changes (#12)', () => {
  // Catches one formula brew no longer knows taking the links of every other
  // formula in the same `brew info` batch with it.
  it('asks again one name at a time when the batch fails, so only the unknown name loses its link', async () => {
    const info = (name: string, homepage: string) => ({
      stdout: JSON.stringify({ formulae: [{ name, homepage }], casks: [] }),
      stderr: '',
      exitCode: 0,
    });
    const fixtures: FixtureEntry[] = [
      {
        cmd: 'brew',
        args: ['info', '--json=v2', '--formula', 'jq', 'gone'],
        result: {
          stdout: '',
          stderr: 'Error: No available formula with the name "gone".',
          exitCode: 1,
        },
      },
      {
        cmd: 'brew',
        args: ['info', '--json=v2', '--formula', 'jq'],
        result: info('jq', 'https://jqlang.org'),
      },
      {
        cmd: 'brew',
        args: ['info', '--json=v2', '--formula', 'gone'],
        result: {
          stdout: '',
          stderr: 'Error: No available formula with the name "gone".',
          exitCode: 1,
        },
      },
    ];
    const ctx: PluginContext = {
      exec: new FixtureExecRunner({ fixtures, onPath: ['brew'] }),
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      signal: new AbortController().signal,
    };
    const refs = ['jq', 'gone'].map((name) => ({ kind: 'formula', name, subtype: 'formulas' }));
    await expect(brewPlugin.changes?.(ctx, refs)).resolves.toEqual([
      { url: 'https://jqlang.org' },
      undefined,
    ]);
  });
});

describe('brew plugin — appBundles (#254)', () => {
  // One `brew info` call for the casks. An app artifact names the bundle, by
  // the installed `target` brew reports, else by a renamed target, else by
  // its own file name under /Applications. A cask with no app, and a
  // formula, install no app and are never deferred.
  it('names the app each cask installs, and none for a cask with no app or a formula', async () => {
    const casks = [
      { token: 'iterm2', artifacts: [{ app: ['iTerm.app'], target: '/Applications/iTerm.app' }] },
      { token: 'renamed', artifacts: [{ app: ['Foo.app', { target: 'Bar.app' }] }] },
      { token: 'plain', artifacts: [{ zap: [] }, { app: ['Plain.app'] }] },
      { token: 'font-x', artifacts: [{ font: ['X.ttf'] }] },
    ];
    const fixtures: FixtureEntry[] = [
      {
        cmd: 'brew',
        args: ['info', '--json=v2', '--cask', 'iterm2', 'renamed', 'plain', 'font-x'],
        result: { stdout: JSON.stringify({ formulae: [], casks }), stderr: '', exitCode: 0 },
      },
    ];
    const ctx: PluginContext = {
      exec: new FixtureExecRunner({ fixtures, onPath: ['brew'] }),
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      signal: new AbortController().signal,
    };
    const refs = [
      { kind: 'formula', name: 'jq' },
      ...['iterm2', 'renamed', 'plain', 'font-x'].map((name) => ({ kind: 'cask', name })),
    ];
    await expect(brewPlugin.appBundles?.(ctx, refs)).resolves.toEqual([
      undefined,
      '/Applications/iTerm.app',
      '/Applications/Bar.app',
      '/Applications/Plain.app',
      undefined,
    ]);
  });
});
