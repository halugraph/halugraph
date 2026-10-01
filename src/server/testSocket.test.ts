import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { testSocketPath } from './testSocket';

describe('testSocketPath', () => {
  it('POSIX: a socket file in the given folder', () => {
    expect(testSocketPath('/tmp/x', 's.sock', 'linux')).toBe(path.join('/tmp/x', 's.sock'));
  });

  it('Windows: a named pipe unique per call and per process', () => {
    const a = testSocketPath('C:\\t', 's.sock', 'win32');
    const b = testSocketPath('C:\\t', 's.sock', 'win32');
    expect(a).toMatch(new RegExp(`^\\\\\\\\\\.\\\\pipe\\\\halugraph-test-${process.pid}-\\d+-s\\.sock$`));
    expect(a).not.toBe(b);
  });

  it('this platform: an HTTP server can listen there and be reached', async () => {
    const dir = os.tmpdir();
    const sock = testSocketPath(dir, `hlg-testsocket-${process.pid}.sock`);
    const server = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>((r) => server.listen(sock, r));
    try {
      const body = await new Promise<string>((resolve, reject) => {
        http.get({ socketPath: sock, path: '/' }, (res) => {
          let t = '';
          res.on('data', (d) => (t += d));
          res.on('end', () => resolve(t));
        }).on('error', reject);
      });
      expect(body).toBe('ok');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
