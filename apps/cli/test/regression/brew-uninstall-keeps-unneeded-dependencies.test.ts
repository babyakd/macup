// Homebrew 7 runs `brew autoremove` after every `brew uninstall` unless
// HOMEBREW_NO_AUTOREMOVE is set, so a back-out removed formulae its
// confirmation never listed (#729, ADR 0039, ADR 0103). Driven through `main`
// with `--debug`, so the trace a person reads shows the variable on the
// uninstall and on nothing else.
import { describe, expect, it } from 'vitest';
import { bundleCli } from '../fixtures/bundle-cli';
import { MachineRunner } from '../fixtures/machine-runner';

const cli = bundleCli();

describe('a bundle back-out under --debug (#729)', () => {
  it('runs brew uninstall with HOMEBREW_NO_AUTOREMOVE=1, and no other command gets it', async () => {
    await cli.put(cli.applistPath, { bundles: ['dev'] });
    await cli.put(cli.bundleFile('dev'), { brew: { formulas: ['wget'] } });
    await cli.state({
      provenance: [{ target: 'brew', kind: 'formula', name: 'wget', at: '2026-12-01T10:00:00Z' }],
    });
    const machine = new MachineRunner({ formulas: ['wget'] });

    const r = await cli.run(['bundle', 'uninstall', 'dev', '--yes', '--debug'], machine);

    expect(r.code).toBe(0);
    const traced = r.stderr.split('\n').filter((l) => l.startsWith('$ '));
    expect(traced.filter((l) => l.includes('HOMEBREW_NO_AUTOREMOVE'))).toEqual([
      '$ HOMEBREW_NO_AUTOREMOVE=1 brew uninstall --formula wget',
    ]);
    expect(traced.some((l) => l.startsWith('$ brew '))).toBe(true);
  });
});
