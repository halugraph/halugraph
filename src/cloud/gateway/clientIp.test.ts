import type { IncomingMessage } from 'node:http';
import { clientIp, normalizeIp } from './clientIp';

function req(headers: Record<string, string | string[]>, remoteAddress: string | undefined): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage;
}

describe('clientIp (spec §13.3: X-Halugraph-Client-IP only from Apache)', () => {
  it('trusts the header from a unix-socket listener (Apache in production)', () => {
    expect(clientIp(req({ 'x-halugraph-client-ip': '203.0.113.9' }, undefined), true)).toBe('203.0.113.9');
    expect(clientIp(req({ 'x-halugraph-client-ip': '2001:DB8::1' }, undefined), true)).toBe('2001:db8::1');
  });
  it('trusts the header from a loopback TCP peer', () => {
    expect(clientIp(req({ 'x-halugraph-client-ip': '198.51.100.1' }, '127.0.0.1'), false)).toBe('198.51.100.1');
    expect(clientIp(req({ 'x-halugraph-client-ip': '198.51.100.1' }, '::1'), false)).toBe('198.51.100.1');
    expect(clientIp(req({ 'x-halugraph-client-ip': '198.51.100.1' }, '::ffff:127.0.0.1'), false)).toBe('198.51.100.1');
  });
  it('ignores the header from any other peer and from a socket with no address (fails closed)', () => {
    expect(clientIp(req({ 'x-halugraph-client-ip': '198.51.100.1' }, '10.0.0.5'), false)).toBe('unknown');
    expect(clientIp(req({ 'x-halugraph-client-ip': '198.51.100.1' }, undefined), false)).toBe('unknown');
  });
  it.each([[''], ['not an ip'], ['1.2.3.4, 5.6.7.8'], ['1.2.3.4:80'], ['999.1.1.1'], ['💥'], [' 1.2.3.4']])('a missing or unparsable value %j is "unknown"', (v) => {
    expect(clientIp(req({ 'x-halugraph-client-ip': v }, '127.0.0.1'), false)).toBe('unknown');
  });
  it('a repeated header is "unknown"', () => {
    expect(clientIp(req({ 'x-halugraph-client-ip': ['1.2.3.4', '5.6.7.8'] }, '127.0.0.1'), false)).toBe('unknown');
    expect(clientIp(req({}, '127.0.0.1'), false)).toBe('unknown');
  });
  it('maps IPv4-mapped IPv6 to IPv4 so one address is one bucket', () => {
    expect(normalizeIp('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(normalizeIp('::FFFF:198.51.100.7')).toBe('198.51.100.7');
  });
});
