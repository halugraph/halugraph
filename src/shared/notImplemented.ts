/** Placeholder used by contract stubs; implementations replace every call. */
export function notImplemented(name: string, ..._args: unknown[]): never {
  throw new Error(`not implemented: ${name}`);
}
