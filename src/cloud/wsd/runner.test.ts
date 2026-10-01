import { COMMAND_ENV, describeFailure, execRunner, keyedMutex, OUTPUT_HEAD_BYTES, OUTPUT_TAIL_BYTES, recordingRunner } from './runner';

const NODE = process.execPath;
const POSIX = process.platform !== 'win32';

describe('execRunner (wsd runs host commands with a fixed argv, no shell)', () => {
  it.skipIf(!POSIX)('runs a program with only PATH and LC_ALL in its environment (Windows adds its own variables to every child — cloud mode is Linux-only (spec §13))', async () => {
    const r = await execRunner().run(NODE, ['-e', 'process.stdout.write(JSON.stringify(process.env))']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ ...COMMAND_ENV });
  });

  it('an exit code comes back as it is; a missing program is 127', async () => {
    expect((await execRunner().run(NODE, ['-e', 'process.exit(4)'])).code).toBe(4);
    expect((await execRunner().run('/nonexistent/halugraph-no-such-tool', [])).code).toBe(127);
  });

  it('never kills a command for the volume of its output (e2fsck -y on a damaged image): head and tail are kept', async () => {
    // 3 MiB of stdout lines + 3 MiB of stderr, then exit 1 ("errors corrected")
    const script = `const l='Inode 123456 ref count is 2, should be 1.  Fix? yes\\n';let s='';while(s.length<3*1024*1024)s+=l;process.stdout.write('FIRST\\n'+s+'LAST\\n');process.stderr.write('E'.repeat(3*1024*1024)+'\\nERR-END\\n');process.exitCode=1;`;
    const r = await execRunner().run(NODE, ['-e', script], { timeoutMs: 60_000 });
    expect(r.code).toBe(1);
    expect(r.stdout.startsWith('FIRST\n')).toBe(true);
    expect(r.stdout.endsWith('LAST\n')).toBe(true);
    expect(r.stdout).toMatch(/\[… \d+ bytes left out …\]/);
    expect(Buffer.byteLength(r.stdout)).toBeLessThan(OUTPUT_HEAD_BYTES + OUTPUT_TAIL_BYTES + 200);
    expect(r.stderr.endsWith('ERR-END\n')).toBe(true);
    // small output is untouched
    expect((await execRunner().run(NODE, ['-e', 'process.stdout.write("a\\nb\\n")'])).stdout).toBe('a\nb\n');
  });

  it.skipIf(!POSIX)('terminateAll (wsd stopping, after its maintenance): SIGTERM to every running command, SIGKILL after the grace (POSIX signals; Windows has no SIGTERM)', async () => {
    const runner = execRunner({ killGraceMs: 200 });
    const other = execRunner({ killGraceMs: 200 });
    expect(await runner.terminateAll()).toBe(0);
    const program = (onTerm: string, tag: string) => `process.on('SIGTERM',()=>{${onTerm}});process.stdout.write('${tag}\\n');setInterval(()=>{},1000);`;
    const stubborn = runner.run(NODE, ['-e', program(`process.stdout.write('ignored\\n')`, 'b')], { timeoutMs: 60_000 });
    const polite = runner.run(NODE, ['-e', program(`process.stdout.write('term\\n');process.exit(0)`, 'c')], { timeoutMs: 60_000 });
    const elsewhere = other.run(NODE, ['-e', program(`process.exit(0)`, 'd')], { timeoutMs: 60_000 });
    expect((await runner.run(NODE, ['-e', '0'])).code).toBe(0); // a finished command is no longer tracked
    await new Promise((r) => setTimeout(r, 500)); // the handlers are in place
    let otherEnded = false;
    void elsewhere.then(() => (otherEnded = true));
    expect(await runner.terminateAll()).toBe(2);
    const [b, c] = await Promise.all([stubborn, polite]);
    expect(b.code).toBe(124);
    expect(b.stdout).toContain('ignored');
    expect(c.code).toBe(124);
    expect(c.stdout).toContain('term');
    // another runner's commands are its own
    expect(otherEnded).toBe(false);
    expect(await other.terminateAll()).toBe(1);
    expect((await elsewhere).code).toBe(124);
  });

  it.skipIf(!POSIX)('on timeout: SIGTERM first (e2fsck stops cleanly; resize2fs does not, hence its long bound), SIGKILL only after the grace (POSIX signals; Windows has no SIGTERM)', async () => {
    const polite = `process.on('SIGTERM',()=>{process.stdout.write('term\\n');process.exit(0)});process.stdout.write('ready\\n');setInterval(()=>{},1000);`;
    const r = await execRunner({ killGraceMs: 5000 }).run(NODE, ['-e', polite], { timeoutMs: 300 });
    expect(r.code).toBe(124);
    expect(r.stdout).toContain('term');
    const stubborn = `process.on('SIGTERM',()=>{process.stdout.write('ignored\\n')});process.stdout.write('ready\\n');setInterval(()=>{},1000);`;
    const t0 = performance.now();
    const k = await execRunner({ killGraceMs: 200 }).run(NODE, ['-e', stubborn], { timeoutMs: 300 });
    expect(k.code).toBe(124);
    expect(k.stdout).toContain('ignored');
    expect(performance.now() - t0).toBeLessThan(10_000);
  });
});

describe('recordingRunner, keyedMutex, describeFailure', () => {
  it('records argv and answers from the script', async () => {
    const r = recordingRunner((f) => (f === 'x' ? { code: 3, stdout: '', stderr: 'no' } : undefined));
    expect((await r.run('x', ['a'])).code).toBe(3);
    expect((await r.run('y', ['b', 'c'])).code).toBe(0);
    expect(r.lines()).toEqual(['x a', 'y b c']);
    expect(describeFailure('x', ['a'], { code: 3, stdout: '', stderr: '  no\nway ' })).toBe('x a exited with 3: no way');
  });

  it('runs one function per key at a time, keys side by side', async () => {
    const m = keyedMutex<number>();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = m(1, async () => {
      order.push('a1');
      await gate;
      order.push('a2');
    });
    const b = m(1, async () => void order.push('b'));
    const c = m(2, async () => void order.push('c'));
    await c;
    expect(order).toEqual(['a1', 'c']);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(['a1', 'c', 'a2', 'b']);
  });
});
