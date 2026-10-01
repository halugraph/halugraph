/** When terminals are on (spec §11 "Security"): --no-terminal, loopback vs. remote hosts, the backend decides. */
import { TERMINAL_OFF_REASON, prepareTerminals } from './config';

const ok = async () => ({ backend: { name: 'fake', spawn: () => { throw new Error('unused'); } }, availability: { available: true, backend: 'fake' } });
const none = async () => ({ backend: null, availability: { available: false, reason: 'no backend' } });

describe('prepareTerminals', () => {
  it('--no-terminal: off without loading any backend', async () => {
    const load = vi.fn(ok);
    for (const host of ['127.0.0.1', '0.0.0.0']) {
      expect(await prepareTerminals(host, { enabled: false, allowRemote: true, load })).toEqual({ backend: null, availability: { available: false, reason: TERMINAL_OFF_REASON }, remote: false });
    }
    expect(load).not.toHaveBeenCalled();
  });

  it.each(['127.0.0.1', 'localhost', '::1', '[::1]', '127.0.0.2', 'LOCALHOST'])('loopback host %s: the backend decides', async (host) => {
    const r = await prepareTerminals(host, { load: ok });
    expect(r.availability).toEqual({ available: true, backend: 'fake' });
    expect(r.remote).toBe(false);
    expect((await prepareTerminals(host, { load: none })).availability).toEqual({ available: false, reason: 'no backend' });
  });

  it.each(['0.0.0.0', '::', '[::]', '192.168.1.20', 'my-box.local', '10.0.0.1', ''])('non-loopback host %j: off unless --allow-remote-terminal (then remote)', async (host) => {
    const load = vi.fn(ok);
    const off = await prepareTerminals(host, { load });
    expect(off.availability.available).toBe(false);
    expect(off.availability.reason).toContain('--allow-remote-terminal');
    expect(load).not.toHaveBeenCalled();
    const on = await prepareTerminals(host, { allowRemote: true, load });
    expect(on).toMatchObject({ availability: { available: true }, remote: true });
    // allowed remotely but no backend: not "remote" (nothing to warn about)
    expect((await prepareTerminals(host, { allowRemote: true, load: none })).remote).toBe(false);
  });

  it('a loopback NAME is checked by what it resolves to: every address must be loopback (a *.localhost name that DNS answers with a LAN address is remote)', async () => {
    const lookupTo = (addrs: string[]) => vi.fn(async () => addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
    const lan = lookupTo(['192.168.1.5']);
    const off = await prepareTerminals('app.localhost', { load: ok, lookup: lan });
    expect(off.availability.available).toBe(false);
    expect(off.availability.reason).toMatch(/app\.localhost.*192\.168\.1\.5.*--allow-remote-terminal/);
    expect(lan).toHaveBeenCalledWith('app.localhost');
    expect((await prepareTerminals('localhost', { load: ok, lookup: lookupTo(['127.0.0.1', '::1', '192.168.1.5']) })).availability.available).toBe(false);
    expect((await prepareTerminals('localhost', { load: ok, lookup: lookupTo(['127.0.0.1', '::1']) })).availability.available).toBe(true);
    expect((await prepareTerminals('app.localhost', { load: ok, lookup: lookupTo(['127.0.0.1']) })).availability.available).toBe(true);
    // with --allow-remote-terminal: on, and flagged remote (the CLI warns)
    expect(await prepareTerminals('app.localhost', { load: ok, allowRemote: true, lookup: lan })).toMatchObject({ availability: { available: true }, remote: true });
  });

  it('a name that does not resolve (or resolves to nothing) → off (fails closed); IP literals are never looked up', async () => {
    const fail = vi.fn(async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    });
    const r = await prepareTerminals('app.localhost', { load: ok, lookup: fail });
    expect(r.availability.available).toBe(false);
    expect(r.availability.reason).toContain('ENOTFOUND');
    expect((await prepareTerminals('localhost', { load: ok, lookup: vi.fn(async () => []) })).availability.available).toBe(false);
    const never = vi.fn(async () => [{ address: '10.0.0.1', family: 4 }]);
    for (const ip of ['127.0.0.1', '::1', '[::1]', '127.0.0.9']) expect((await prepareTerminals(ip, { load: ok, lookup: never })).availability.available).toBe(true);
    expect(never).not.toHaveBeenCalled();
  });

  it('the real lookup: "localhost" resolves to loopback on this machine', async () => {
    expect((await prepareTerminals('localhost', { load: ok })).availability.available).toBe(true);
  });
});
