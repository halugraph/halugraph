/**
 * Reading a new password for `halugraph-cloud acl passwd` and `acl hash` (spec §13.3 Password sign-in): on a terminal
 * it is asked twice **without echo** (raw mode: what is typed is never shown, Ctrl-C / Ctrl-D cancel, backspace
 * deletes a character); from a pipe it is the first line of stdin (`printf '%s\n' "$PW" | halugraph-cloud acl hash`),
 * announced with one line on stderr (`STDIN_NOTICE`).
 * Either way `passwordProblem` applies (≥ 8 characters, ≤ 1024 bytes, no control characters). The password is never
 * written anywhere but into the hash.
 */
import { StringDecoder } from 'node:string_decoder';
import { passwordProblem } from './passwords';

/** Where a password comes from (the CLI's stdin, or a test's stand-in). */
export interface SecretInput {
  isTTY: boolean;
  /** A terminal: one line without echo after `prompt`. */
  hidden(prompt: string): Promise<string>;
  /** Not a terminal: the first line. */
  line(): Promise<string>;
}

/** A terminal stream: the parts `readHidden` uses. */
export interface TtyLike extends NodeJS.ReadableStream {
  setRawMode?(on: boolean): unknown;
}

const MAX_LINE_BYTES = 8 * 1024;

/** One line typed at `input` without echo (see the module header). */
export function readHidden(input: TtyLike, write: (s: string) => void, prompt: string): Promise<string> {
  write(prompt);
  input.setRawMode?.(true);
  const decoder = new StringDecoder('utf8');
  return new Promise<string>((resolve, reject) => {
    let chars: string[] = [];
    let bytes = 0;
    const finish = (err: Error | null, value?: string) => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      input.setRawMode?.(false);
      input.pause();
      write('\n');
      if (err) reject(err);
      else resolve(value ?? '');
    };
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') return finish(null, chars.join(''));
        if (ch === '\u0003') return finish(new Error('cancelled'));
        if (ch === '\u0004') {
          if (chars.length === 0) return finish(new Error('cancelled'));
          continue;
        }
        if (ch === '\u007f' || ch === '\b') {
          const gone = chars.pop();
          if (gone) bytes -= Buffer.byteLength(gone);
          continue;
        }
        // eslint-disable-next-line no-control-regex
        if (/[\u0000-\u001f]/.test(ch)) continue;
        chars.push(ch);
        bytes += Buffer.byteLength(ch);
        if (bytes > MAX_LINE_BYTES) {
          chars = [];
          return finish(new Error('the password is too long'));
        }
      }
    };
    const onEnd = () => finish(new Error('end of input before the password was entered'));
    const onError = (e: Error) => finish(e);
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
    input.resume();
  });
}

/** The first line of `input` (without `\n` / `\r\n`), or everything when it has no newline. */
export function readOneLine(input: NodeJS.ReadableStream): Promise<string> {
  const decoder = new StringDecoder('utf8');
  return new Promise<string>((resolve, reject) => {
    let text = '';
    let bytes = 0;
    const finish = (err: Error | null, value?: string) => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      input.pause();
      if (err) reject(err);
      else resolve(value ?? '');
    };
    const onData = (chunk: Buffer | string) => {
      bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      text += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const nl = text.indexOf('\n');
      if (nl !== -1) return finish(null, text.slice(0, nl).replace(/\r$/, ''));
      if (bytes > MAX_LINE_BYTES) finish(new Error('the password line is too long'));
    };
    const onEnd = () => finish(null, (text + decoder.end()).replace(/\r$/, ''));
    const onError = (e: Error) => finish(e);
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
    input.resume();
  });
}

/** The process's stdin as a `SecretInput` (prompts go to stderr). */
export function processSecretInput(): SecretInput {
  const stdin = process.stdin as NodeJS.ReadStream;
  return {
    isTTY: stdin.isTTY === true,
    hidden: (prompt) => readHidden(stdin, (s) => void process.stderr.write(s), prompt),
    line: () => readOneLine(stdin),
  };
}

/** What `readNewPassword` says before it reads a password from a pipe. */
export const STDIN_NOTICE = 'reading the password from standard input (not a terminal: it is not hidden, and asked once)';

/**
 * A new password: twice on a terminal (they must match), else one line — announced first through `notice` (one line:
 * someone who ran it over `ssh` without `-t` learns why nothing asks, and that what they type shows); the rules of
 * `passwordProblem`.
 */
export async function readNewPassword(input: SecretInput, login: string | null, notice?: (line: string) => void): Promise<string> {
  let password: string;
  if (input.isTTY) {
    password = await input.hidden(login ? `New password for ${login}: ` : 'Password: ');
    const again = await input.hidden('Again: ');
    if (again !== password) throw new Error('the two passwords do not match; nothing was changed');
  } else {
    notice?.(STDIN_NOTICE);
    password = await input.line();
  }
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  return password;
}
