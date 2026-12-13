import { describe, expect, it, vi } from 'vitest';
import { FixtureExecRunner } from '../../../src/exec/fixtures';
import { TracingExecRunner } from '../../../src/exec/tracing';
import type { ExecResult, ExecRunOptions, ExecRunner } from '../../../src/plugins/types';

function makeInner() {
  return new FixtureExecRunner({
    fixtures: [
      {
        cmd: 'brew',
        args: ['list'],
        result: { stdout: 'git\nnode\n', stderr: '', exitCode: 0 },
      },
      {
        cmd: 'brew',
        args: ['boom'],
        result: { stdout: '', stderr: 'Error: nope\n', exitCode: 1 },
      },
      {
        cmd: 'echo',
        args: ['big'],
        result: { stdout: `${'x'.repeat(500)}\n`, stderr: '', exitCode: 0 },
      },
    ],
  });
}

describe("TracingExecRunner — fallback (inner runner doesn't honor stream callbacks)", () => {
  it('emits pre-trace header, buffered output, then summary line', async () => {
    const out: string[] = [];
    const t = new TracingExecRunner(makeInner(), { print: (l) => out.push(l), color: false });
    const r = await t.run('brew', ['list']);
    expect(r.stdout).toBe('git\nnode\n');
    expect(out[0]).toBe('$ brew list');
    expect(out.slice(1, 3)).toEqual(['  git', '  node']);
    expect(out[3]).toMatch(/^ {2}↳ exit=0 in \d+ms$/);
  });

  it('shows non-zero exit and routes stderr through the red branch', async () => {
    const out: string[] = [];
    const t = new TracingExecRunner(makeInner(), { print: (l) => out.push(l), color: false });
    const r = await t.run('brew', ['boom']);
    expect(r.exitCode).toBe(1);
    expect(out[0]).toBe('$ brew boom');
    expect(out[1]).toBe('  Error: nope');
    expect(out[2]).toMatch(/^ {2}↳ exit=1 in \d+ms$/);
  });

  it('clips long output lines with a "+N chars" suffix', async () => {
    const out: string[] = [];
    const t = new TracingExecRunner(makeInner(), {
      print: (l) => out.push(l),
      color: false,
      maxLineWidth: 50,
    });
    await t.run('echo', ['big']);
    // out[0] = pre-trace, out[1] = clipped data line, out[2] = summary
    const dataLine = out[1] as string;
    expect(dataLine.length).toBeLessThanOrEqual(50);
    expect(dataLine).toMatch(/… \(\+\d+ chars\)$/);
  });
});

// Fake runner that fires onStdout/onStderr to exercise the live-streaming
// branch of TracingExecRunner. Chunks split mid-line on purpose to verify
// the line-buffer coalesces them.
class StreamingFakeRunner implements ExecRunner {
  constructor(
    private readonly stdoutChunks: readonly string[],
    private readonly stderrChunks: readonly string[],
    private readonly exitCode = 0,
  ) {}

  async run(
    _cmd: string,
    _args: readonly string[],
    opts: ExecRunOptions = {},
  ): Promise<ExecResult> {
    for (const chunk of this.stdoutChunks) opts.onStdout?.(chunk);
    for (const chunk of this.stderrChunks) opts.onStderr?.(chunk);
    return {
      stdout: this.stdoutChunks.join(''),
      stderr: this.stderrChunks.join(''),
      exitCode: this.exitCode,
    };
  }

  onPath(): boolean {
    return true;
  }
}

describe('TracingExecRunner — live streaming', () => {
  it('emits chunks as they arrive, coalescing mid-line splits', async () => {
    const out: string[] = [];
    // "Downloading…\nInstalling…\nDone\n" arriving in three weird chunks
    const inner = new StreamingFakeRunner(['Downloa', 'ding…\nInstal', 'ling…\nDone\n'], []);
    const t = new TracingExecRunner(inner, { print: (l) => out.push(l), color: false });
    await t.run('brew', ['upgrade', '--cask', 'dotnet-sdk']);
    expect(out[0]).toBe('$ brew upgrade --cask dotnet-sdk');
    expect(out.slice(1, 4)).toEqual(['  Downloading…', '  Installing…', '  Done']);
    expect(out[4]).toMatch(/^ {2}↳ exit=0 in \d+ms$/);
  });

  it('does not duplicate streamed lines via the buffered fallback', async () => {
    const out: string[] = [];
    const inner = new StreamingFakeRunner(['hello\n'], []);
    const t = new TracingExecRunner(inner, { print: (l) => out.push(l), color: false });
    await t.run('echo', ['hello']);
    const dataLines = out.filter((l) => l === '  hello');
    expect(dataLines).toHaveLength(1);
  });

  it('flushes a trailing partial line that never ended in newline', async () => {
    const out: string[] = [];
    const inner = new StreamingFakeRunner(['no-newline-here'], []);
    const t = new TracingExecRunner(inner, { print: (l) => out.push(l), color: false });
    await t.run('weird', []);
    expect(out).toContain('  no-newline-here');
  });

  it('routes streamed stderr through the red branch via separate buffer', async () => {
    const out: string[] = [];
    const inner = new StreamingFakeRunner([], ['warn-1\nwarn-2\n'], 0);
    const t = new TracingExecRunner(inner, { print: (l) => out.push(l), color: false });
    await t.run('noisy', []);
    expect(out.slice(1, 3)).toEqual(['  warn-1', '  warn-2']);
  });

  it('forwards caller-supplied onStdout/onStderr alongside its own', async () => {
    const out: string[] = [];
    const inner = new StreamingFakeRunner(['a\n'], ['b\n']);
    const t = new TracingExecRunner(inner, { print: (l) => out.push(l), color: false });
    const stdoutSeen: string[] = [];
    const stderrSeen: string[] = [];
    await t.run('proxy', [], {
      onStdout: (c) => stdoutSeen.push(c),
      onStderr: (c) => stderrSeen.push(c),
    });
    expect(stdoutSeen).toEqual(['a\n']);
    expect(stderrSeen).toEqual(['b\n']);
  });
});

// #123: `--log` masked credential-shaped argv (ADR 0045) while `--debug` printed
// it raw, and `--debug 2> trace.txt` is the usual way a trace reaches an issue.
describe('TracingExecRunner — redaction', () => {
  it('masks a credential in the header but runs the real arguments', async () => {
    const out: string[] = [];
    const args = ['install', '--token', 'SEKRET', 'ripgrep'];
    // Keyed on the real arguments: a runner handed the masked ones misses it.
    const inner = new FixtureExecRunner({
      fixtures: [{ cmd: 'brew', args, result: { stdout: 'installed\n', stderr: '', exitCode: 0 } }],
    });
    const t = new TracingExecRunner(inner, { print: (l) => out.push(l), color: false });
    const r = await t.run('brew', args);
    expect(r.stdout).toBe('installed\n');
    expect(out[0]).toBe('$ brew install --token *** ripgrep');
    expect(out.join('\n')).not.toContain('SEKRET');
  });
});

// #729: brew keeps the dependencies an uninstall frees because macup sets
// HOMEBREW_NO_AUTOREMOVE, and the trace is where a person can see why.
describe('TracingExecRunner — environment', () => {
  it.each<[string, Record<string, string>, string]>([
    [
      'shows the env the caller passed before the command',
      { HOMEBREW_NO_AUTOREMOVE: '1' },
      '$ HOMEBREW_NO_AUTOREMOVE=1 brew uninstall --formula jq',
    ],
    [
      'masks a credential-shaped variable as the argv is masked',
      { HOMEBREW_GITHUB_API_TOKEN: 'SEKRET' },
      '$ HOMEBREW_GITHUB_API_TOKEN=*** brew uninstall --formula jq',
    ],
  ])('%s', async (_, env, header) => {
    const out: string[] = [];
    const args = ['uninstall', '--formula', 'jq'];
    const inner = new FixtureExecRunner({
      fixtures: [{ cmd: 'brew', args, result: { stdout: '', stderr: '', exitCode: 0 } }],
    });
    const run = vi.spyOn(inner, 'run');
    const t = new TracingExecRunner(inner, { print: (l) => out.push(l), color: false });
    await t.run('brew', args, { env });
    expect(out[0]).toBe(header);
    // The inner runner gets the real values, not the masked ones.
    expect(((run.mock.calls[0] as unknown[])[2] as ExecRunOptions).env).toEqual(env);
  });
});
