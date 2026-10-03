import { ZipWorkspaceError } from './contracts';

describe('ZipWorkspaceError (spec §13.15, the supervisor client)', () => {
  it('carries code, status and the checked refusal; its message is the code only', () => {
    const e = new ZipWorkspaceError('zip-invalid', 422, { code: 'zip-invalid', rule: 'crc', path: 'x' });
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('ZipWorkspaceError');
    expect([e.code, e.status, e.message]).toEqual(['zip-invalid', 422, 'zip-invalid']);
    expect(e.refusal).toEqual({ code: 'zip-invalid', rule: 'crc', path: 'x' });
  });

  it('an older supervisor: outdated, without a refusal', () => {
    const e = new ZipWorkspaceError('outdated', 404);
    expect(e.refusal).toBeUndefined();
  });
});
