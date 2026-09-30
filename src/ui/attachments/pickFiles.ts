/**
 * Open the browser's file picker from code (commands, buttons without their own input) and resolve with
 * the chosen files ([] when cancelled). A temporary hidden `<input type="file">` is used and removed.
 */
export interface PickOptions {
  multiple?: boolean;
  /** `accept` attribute, e.g. "image/*,audio/*". */
  accept?: string;
}

/** Show the file picker; resolves with the chosen files, [] on cancel. */
export function pickFiles(opts: PickOptions = {}): Promise<File[]> {
  return new Promise<File[]>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = opts.multiple ?? true;
    if (opts.accept) input.accept = opts.accept;
    input.setAttribute('data-testid', 'attach-file-picker');
    input.style.display = 'none';
    let settled = false;
    const done = (files: File[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => done(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => done([]));
    document.body.appendChild(input);
    input.click();
  });
}
