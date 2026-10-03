# src/cloud/zip/corpus — archives of tools a development machine does not have

Benign `.zip` files made by Windows tools, read by `read.test.ts` ("the corpus"). Everything hostile is built at
runtime (`../testZips.ts`) and never committed; Info-ZIP `zip`, `git archive`, Python and Linux `7z` archives are
made at runtime too. Each file is at most 32 KiB.

All three were made on **Windows 11 (NT 10.0.26200)** on 2026-10-03 by [`make-corpus.ps1`](make-corpus.ps1)
(run with Windows PowerShell 5.1 from WSL: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File make-corpus.ps1`),
from the same folder `p\`:

| path in the archive | content |
|---|---|
| `p\.hlg` | `halugraph: 0.1.0`, `name: fixture`, `description: a test fixture`, `main: main` (LF, UTF-8) |
| `p\dir\file.txt` | `hello from Windows` + CRLF |
| `p\dir\é.txt` | `unicode` + CRLF |
| `p\dir\sub\` | an empty folder |
| `p\tools\cmd\run` | `#!/bin/sh` / `echo run` (LF) |

| file | tool | what it shows | SHA-256 |
|---|---|---|---|
| `ps51-compress-archive.zip` | Windows PowerShell **5.1.26100.9444** `Compress-Archive -Path p -CompressionLevel Optimal` (.NET Framework `ZipArchive`) | host 0 (MS-DOS), names with `\` and no `/` (read as `/`, spec §13.15 name decoding), the UTF-8 flag on `é.txt` only, external attributes 0 (no MS-DOS folder bit on folders), folder entries only for empty folders (`p\tools\`, `p\dir\sub\`), no Unix modes | `7a128afc5446322f5aeb01df3ae7efecedda375f248a412c4fc79102922a64e8` |
| `explorer-send-to.zip` | Explorer's compressed folder: `Shell.Application` `NameSpace(<empty .zip>).CopyHere(p)` — the handler behind *Send to → Compressed (zipped) folder* | host 0, `/` separators, every folder an entry with the folder bit 0x10, `é` written in the OEM code page (CP437 here) **without** the UTF-8 flag (→ warning `name-codepage`), small files stored | `7eff9127e596169afb7fa9087af836ee46e0cf3f0176e2ca351edaa92149adb7` |
| `7zip.zip` | 7-Zip **26.02 (x64)** `7z a -tzip 7zip.zip p` | host 0 (version 6.3), `/` separators, NTFS times (extra 0x000a), `é` in CP437 without the flag (→ `name-codepage`), the folder bit on folders | `d3e7c22b0abbc9115a2980d726a18551c8780ba358ed37e37e09ec0b1e223d7b` |

None of them carries a Unix mode, so every entry reads with `unixMode: false` and the import takes executable bits
from HEAD's tree, else `tools/cmd/` (spec §13.15 entry types).

Remaking them: run `make-corpus.ps1` on Windows, copy `%TEMP%\hlg-zip-corpus-wp1\out\*.zip` here, update the table
(tool versions, SHA-256) and `read.test.ts` if what they show changed.
