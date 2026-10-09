# src/cloud/zip — the `.zip` codec (M7, zip; spec §13.15)

The hand-written codec of **Download .zip** (the writer) and **New project from a .zip** (the reader and the
extractor), on `node:zlib`, no dependency (spec §13.15 *The format*, *Reading*, *Writing the working tree*; the
binding text is [`docs/spec.md` §13.15](../../../docs/spec.md#1315-project-archives-zip-m7-zip--implemented-live-since-010-3f75389-2026-10-03)). Linux only, like all
of `src/cloud`. The frozen interface is [`types.ts`](types.ts) (WP-0); the pure rules (limits, rule and warning names)
are `src/shared/zipRules.ts`.

**Who imports what (D25, `imports.test.ts`):** only `src/cloud/workspace/` imports `read.ts` / `extract.ts` (the
supervisor parses an upload, as hostile, in the user's own workspace); no module of `src/cloud/gateway/` or
`src/cloud/auth/` does (the gateway never parses a `.zip`), and nothing in `src/server`, `src/ui`, `src/dashboard`
or `src/shared` imports this folder at all (tests aside).

## Modules

| file | what |
|---|---|
| `types.ts` | *(WP-0, frozen)* `ZipWriterOptions`, `ZipWriteEntry`, `ZipWriter`, `ZipReadLimits`, `ZipEntry`, `OpenedZip`, `ExtractOptions`, the `ZipRefusal` class (`info: {code, rule, path?, path2?, target?, reason?, count?, limit?}`, message `<code>: <rule>`, never a path), the function types |
| `format.ts` | APPNOTE 6.3 constants (`SIG`, `FLAG`, `S_IF`, made by `3 << 8 \| 63`, needed 20 / 45), `dosDateTime` (UTC, clamped 1980-01-01 … 2107-12-31 23:59:58), `timestampExtra` (0x5455, flag 1, Unix seconds clamped to 0 … 2^31 − 1), `externalAttributes` (file 0644 / 0755, folder 0755 + 0x10, link 0777; never setuid / setgid / sticky), `storeByName` (the stored extensions and git's loose objects, case-insensitive), the record builders (`localHeader`, `centralRecord`, `dataDescriptor`, `endRecord`, `zip64EndRecord`, `zip64Locator`; every length overridable for the fixtures) |
| `crc32.ts` | `crc32(buf, prev)`: `zlib.crc32`, else `crc32Table` (a 256-entry table); the test checks they agree |
| `names.ts` | the name rules shared by the writer and the reader: `nameProblem` / `nameProblemWith(name, limits)` (the `name-*` rules in this order: empty, absolute — a leading `/` or a drive `X:` —, encoding — a lone surrogate —, control, backslash, long — bytes or segments —, then per segment empty, dots, long, git), `isGitAlias` (git's `is_ntfs_dotgit` + `is_hfs_dotgit`: `.GIT`, `.git.`, `.git `, `git~1`, HFS-ignorable code points, `.git::$INDEX_ALLOCATION`; `.git` itself passes), `decodeName` (bit 11 strict UTF-8; else UTF-8 when valid, CP437 otherwise; hosts 0 / 10 / 14 with no `/`: `\` → `/`), `decodeCp437`, `windowsNameProblem` (`reserved` — `WINDOWS_RESERVED_NAMES`, `COM¹²³` / `LPT¹²³`, `CONIN$` / `CONOUT$`, before the first dot, trailing spaces dropped —, `trailing` dot or space, a `character` of `< > : " \| ? *`), `collisionKeys` (`nfc`, `fold`) |
| `write.ts` | `createZipWriter({level})` → `{output, add, finish, abort}`: a byte stream with backpressure (a paused consumer stops the source's reads), one entry at a time — local header (bit 3, bit 11 only for a non-ASCII name), data (deflate level 6, or stored: folders, links, empty files — the first chunk is read before the header —, `storeByName`), descriptor with its signature —, then the central directory and the end records (zip64 end record + locator, 0xFFFF / 0xFFFFFFFF in the classic one, above 65 535 entries). Refuses (rejects **and** destroys `output`: an internal error that cuts the download): a name `nameProblem` refuses, a folder without `/` or a file / link with one, a name written already, an entry below a link or file entry, anything that would need a zip64 extra field (a header at 4 GiB − 1, an entry of 4 GiB − 1 bytes, the central directory there); a failing source cuts it too. `abort(err)` destroys `output` and the running source, and no end record follows. Yields to the event loop at least once per MiB. `createZipWriterWith(o, {startOffset, maxEntryBytes})`: test hooks on the counters |
| `read.ts` | `openZip(file, limits)` → `OpenedZip`: steps 1–11 of the module header — end records, central directory, flags and methods, names, entry types, the paths trie (duplicates, type conflicts, paths to create, NFC twins, case collisions), declared sizes, local headers and descriptors, overlap and prepended data, links (`checkTreeLinks` against the archive's one top folder), warnings — all before it resolves; `read(e, {signal})` (inflate, at most one byte counted past the declared size, exact size / end / CRC), `readBuffer(e, max)`, `close()`. The checks are a generator of byte requests: `openZip` drives it with positional reads (256 KiB window), `inspectZipBytes(bytes, limits, stats)` over memory (tests, CPU budgets). `readStats(z)`: the counters the fuzz bounds |
| `extract.ts` | `extractEntries(zip, entries, dest, {stripPrefix, maxBytes, signal, executableFor})` → `{files, bytes}` (files and links written; content and target bytes): folders (one level at a time, `fchmod` 0755 through `O_DIRECTORY \| O_NOFOLLOW`, `EEXIST` fails), files (`O_CREAT \| O_EXCL \| O_NOFOLLOW \| O_WRONLY`, `fchmod` 0644 / 0755 — the entry's Unix mode, else `executableFor`), links (`symlink`, bytes as stored); `maxBytes` counted again; `ENOSPC` / `EDQUOT` → `ExtractFullError` (`code: 'full'`). `extractEntriesWith(…, io)`: injectable file-system calls |
| `testZips.ts` | *(test-only, exported for WP-2 / WP-5)* `buildZip(entries, opts)` (raw archives, every field overridable: hosts, flags, sizes, offsets, descriptors, extras, comment, prepended / stub / appended bytes, gaps, zip64 records), `project(entries)` (`.hlg` first), `overlapBomb(n)`, `zip64Extra`, `extraField`, and **`ZIP_FIXTURES`**: the catalogue below, each `{id, what, build(), limits?, stage, expect, entry?, entries?, warnings?}` |
| `pythonOracle.ts` | *(test-only)* `pythonZipInfo(file)`: Python's `zipfile` view (structure only: names, flags, `create_system`, attributes, methods, CRCs, `testzip()`, whether it found the zip64 end record) |
| `unpackOracle.ts` | *(test-only)* `unpack(zip, dest)`: Info-ZIP `unzip` (`requireUnzip`: a missing `unzip` **fails** with `UNZIP_MISSING`, never skips) or, on Windows, `tar.exe -xf`; `treeOf(dir)`: kinds, modes, sizes, SHA-256, link targets |
| `corpus/` | archives of Windows tools (PowerShell 5.1 `Compress-Archive`, Explorer's compressed folder, 7-Zip 26.02), how they were made: [`corpus/README.md`](corpus/README.md) |

## Reading rules (spec §13.15 *Reading*, row by row)

| area | what `read.ts` does | rule |
|---|---|---|
| end record | the last end signature whose comment reaches exactly the end; none at all → `not-a-zip`; none / two that reach the end, a signature inside the comment → `structure`; a zip64 locator: one disk, the zip64 end record (44 bytes) right before it, agreeing where the classic one is not 0xFFFF / 0xFFFFFFFF; disks 0, entries on disk = total | `not-a-zip`, `structure` |
| central directory | ends where the end records begin; ≤ `records` (50 000), ≤ 32 MiB (refused before it is read); exactly the announced records filling it; name ≤ 1024 raw bytes, extra ≤ 4096, comment ≤ 4096; zip64 extra only for 0xFFFFFFFF fields, long enough; disk 0 | `structure`, `entries`, `central-directory` |
| flags, methods | bits 0 / 6 / 13, method 99 → `encrypted`; not 0 / 8 → `method`; stored csize ≠ size | `encrypted`, `method`, `size-mismatch` |
| local headers | signature; local extra ≤ 4096; the name bytes, method, bits 0 / 3 / 6 / 13, the CRC and sizes where carried; with bit 3 the descriptor (signature optional, 64-bit with a local zip64 field) equal to the central record; version needed and other bits may differ | `structure`, `header-mismatch` |
| overlap | sorted ranges `[header, data + descriptor)` never overlap and end by the central directory; the first starts at 0 (prepended data / SFX stub) | `overlap`, `structure` |
| sizes | the declared total ≤ 1 GiB before any write; inflating stops one byte past the declared size, must end exactly there with the deflate stream ending at the last compressed byte, and match the CRC; invalid deflate data → `crc` (the data is damaged) | `uncompressed-bytes`, `size-mismatch`, `truncated`, `crc` |
| name decoding | bit 11 strict UTF-8; else UTF-8 when valid, CP437 otherwise (warning once with the count); hosts 0 / 10 / 14 without `/`: `\` → `/` | `name-encoding`, warning `name-codepage` |
| names | `nameProblemWith` (above), on the decoded name (a CP437 name may grow past 1024 UTF-8 bytes: `name-long`) | `name-*` |
| paths to create | named and implied, ≤ 50 000, counted before anything is written | `entries` |
| duplicates | the same name twice; equal after NFC (path = the later, path2 = the earlier); a file / link used as a folder or a folder as a file; NFC + lower case → warning (not repeated below a colliding folder) | `duplicate`, `unicode-duplicate`, `type-conflict`, warning `case-collision` |
| entry types | hosts 3 / 19 with type bits: REG / DIR / LNK; CHR / BLK / FIFO / SOCK → `special-file`, other types → `entry-type`; else from the name, bit 0x10 only with `/`; type vs `/` → `entry-type`; a folder with a size → `size-mismatch`; `executable` = any execute bit of a Unix mode (setuid, setgid, sticky, write bits never kept) | `special-file`, `entry-type`, `size-mismatch` |
| links | more than 20 000 → `links` before any is read; targets inflated (≤ 4095, CRC); under any `.git` folder → `link`; `checkTreeLinks` against the archive's one top folder (every entry outside `__MACOSX/` in one folder — the root the layout takes then), else the top | `link`, `links` |
| Windows | each path to create whose own segment Windows cannot store → warning (`reserved`, `trailing`, `character`) | warning `windows-name` |

**For the import (WP-2):** the reader does not know the layout. `nested-git`, `no-hlg`, `several-roots`,
`hlg-invalid`, `__MACOSX/` and runtime files are the layout's; `.git` itself passes the name rules. Check `e.size`
before `readBuffer` to choose your own rule (`readBuffer` refuses a larger entry as `uncompressed-bytes`). A
download's names are checked **with** their `<stem>/` prefix (that is what the writer checks): a project file named
`a:b` is `<stem>/a:b` there (a warning), while a top-level `a:b` is a drive-relative name (`name-absolute`).

## The fixture catalogue (`ZIP_FIXTURES`)

Every fixture is a project (`.hlg` at the top) with one defect, built at runtime. `stage`: `open` (`openZip` refuses,
or accepts with `expect: null`), `read` (inflating `entry` refuses), `layout` (the reader accepts, the import's layout
refuses — WP-2). Fixtures with `limits` need lowered reader limits (`too-many`, `implied-folders`, `cd-huge`,
`zeros-capped`). Groups: valid baselines and `not-a-zip`; bombs (`bomb-declared`, `bomb-lying`, `bomb-overlap` —
Fifield-style, 1 000 records —, `zeros-legit`); traversal names; the PowerShell 5.1 shape; `.git` aliases;
`nested-git`; links (outside, absolute, drive, parent, chain, case twins, under `.git/`, 20 001, deflated); duplicates
(exact, NFC file / folder, case — a warning —, type conflicts); lying sizes (local, stored, descriptor, CRC, short /
trailing / cut / damaged deflate); tolerated differences (version needed, flag bits 1–2, bit 3 with sizes, a
descriptor without signature); encryption (bits 0, 6, 13, method 99) and methods 9 / 12 / 14 / 93; central / local
mismatches; end-record tricks (concatenated archives, a fake end record or a signature in the comment, bytes after
it, prepended data, an SFX stub, a gap before the end record, disk numbers, counts, zip64 records disagreeing / not
adjacent, a short zip64 extra; a gap before the central directory and agreeing zip64 records are accepted); entry
types and modes; name encodings; Windows names.

## Tests

`npx vitest run --project node src/cloud/zip` (Linux; every file but `unpack.test.ts`'s Windows half skips on
Windows with "cloud mode is Linux-only (spec §13)"). Oracles: Python (`pythonCommand()`), Info-ZIP `unzip` and `zip`
(a missing `unzip` fails), `git`, `7z` when on the PATH (else the corpus covers 7-Zip).

| test | what |
|---|---|
| `crc32.test.ts` | the table = `zlib.crc32` on 10 000 seeded buffers, whole and chunked; vectors |
| `format.test.ts` | DOS time in UTC and its clamps, 0x5455, attributes, the store list, record layouts |
| `names.test.ts` | every `name-*` rule, aliases, decoding (bit 11, CP437 vs Python's codec, the DOS-host rule), Windows names, collision keys |
| `write.test.ts` | Python reads the structure; `unzip` unpacks it (exec bits, links, empty files / folders, bytes); 65 535 vs 65 536 entries (zip64 end records, Python and `unzip`); refusals; backpressure; `abort`; failing sources and consumers; the 4 GiB rules by hook; determinism; CPU (main thread and all threads) |
| `read.test.ts` | every fixture's exact `{code, rule}` (paths ≤ 1024); `bomb-lying` stops at 1 KiB + 1; `fileBytes`; raw vs decoded name length; a 32 MiB + 1 central directory refused before it is read; the stream API; Info-ZIP `zip -r` / `-ry`, `git archive`, Python stored / deflated / `force_zip64`, `7z`; the corpus; a 200-tree seeded round trip; CPU for 50 000 records |
| `extract.test.ts` | order, prefix, modes under umask 077, setuid dropped, `executableFor` only without a Unix mode, `O_EXCL`, no write through a link, the byte cap, `ENOSPC` / `EDQUOT` → `full`, refusals while inflating, abort; nothing outside `dest` |
| `fuzz.test.ts` | 2 000 seeded mutations of three valid archives (header flips, any flips, truncation, splices, duplicated central records, shifted offsets, end-record flips): only `ZipRefusal`s, nothing outside the folder, the counters bounded per mutation; CPU of a full inspection |
| `imports.test.ts` | D25 (above), with a self-test of the scanner |
| `unpack.test.ts` | a small project with a git repository through the writer, unpacked by `unzip` (Linux; `git log` / `fsck` in the result) and by Windows `tar.exe` (`node scripts/win-test.mjs --key zip-codec -- npx vitest run --project node src/cloud/zip/unpack.test.ts`) |
