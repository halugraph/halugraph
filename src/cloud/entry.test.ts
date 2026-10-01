import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appRoot, cloudCommand, runningFromSource } from './entry';

describe('cloud entry (spec §13.1)', () => {
  it('finds the halugraph folder from the sources and from the bundle', () => {
    const root = resolve('/opt', 'halugraph');
    expect(appRoot(pathToFileURL(join(root, 'src', 'cloud', 'entry.ts')).href)).toBe(root);
    expect(appRoot(pathToFileURL(join(root, 'dist', 'server', 'cloud.mjs')).href)).toBe(root);
  });
  it('starts children through the launcher script, forcing the sources when running from them', () => {
    const fromSource = cloudCommand(['job'], pathToFileURL(join('/x', 'src', 'cloud', 'entry.ts')).href);
    expect(fromSource.command).toBe(process.execPath);
    expect(fromSource.args).toEqual([join(resolve('/x'), 'bin', 'halugraph-cloud.js'), 'job']);
    expect(fromSource.env).toEqual({ HALUGRAPH_FROM_SOURCE: '1' });
    const bundled = cloudCommand(['workspace', '--listen', '127.0.0.1:0'], pathToFileURL(join('/x', 'dist', 'server', 'cloud.mjs')).href);
    expect(bundled.args.slice(1)).toEqual(['workspace', '--listen', '127.0.0.1:0']);
    expect(bundled.env).toEqual({});
    expect(runningFromSource()).toBe(true);
  });
});
