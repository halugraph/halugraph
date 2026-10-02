/**
 * Types for `mime-types` (3.x, the lookup `express.static` / `send` use; an explicit dependency so that published sites
 * get the preview's content types, spec §13.13 Headers). The package ships no types and there is no @types package in
 * the tree; only what the gateway calls is declared.
 */
declare module 'mime-types' {
  /** The full Content-Type for a file name, extension or type (with `; charset=…` for text types), or false. */
  export function contentType(filenameOrExt: string): string | false;
  /** The type for a path or extension, or false. */
  export function lookup(filenameOrExt: string): string | false;
  /** The default charset of a type, or false. */
  export function charset(type: string): string | false;
  /** The default extension of a type, or false. */
  export function extension(type: string): string | false;
}
