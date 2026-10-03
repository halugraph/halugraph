/**
 * *(M7, zip; spec §13.11 Project archives, D19)* Test oracle: Python's `zipfile` reads an archive's **structure**
 * (`ZipInfo`: names, flags, `create_system`, `external_attr`, methods, sizes, CRCs) and `testzip()` checks every CRC.
 * Never used to unpack (its `extractall` drops exec bits and writes links as files): see `unpackOracle.ts`.
 * Test-only (imported by `*.test.ts`).
 */
import { execFileSync } from 'node:child_process';
import { pythonCommand } from '../../server/testSpawn';

export interface PyZipInfo {
  filename: string;
  flag_bits: number;
  create_system: number;
  create_version: number;
  extract_version: number;
  external_attr: number;
  compress_type: number;
  file_size: number;
  compress_size: number;
  CRC: number;
  header_offset: number;
  /** The central record's extra field, hex. */
  extra: string;
  date_time: number[];
  is_dir: boolean;
}

export interface PyZipReport {
  /** Absent with `summary`. */
  entries?: PyZipInfo[];
  count: number;
  /** `testzip()`: the first bad entry's name, or null. */
  testzip: string | null;
  /** Python's own reading of the end records: whether it found the zip64 end record. */
  zip64: boolean;
  /** Set when Python refused the archive (`BadZipFile`, …); the other fields are then empty. */
  error?: string;
}

const SCRIPT = String.raw`
import json, sys, zipfile
path, summary = sys.argv[1], sys.argv[2] == '1'
out = {'count': 0, 'testzip': None, 'zip64': False}
try:
    with open(path, 'rb') as f:
        rec = zipfile._EndRecData(f)
        out['zip64'] = bool(rec) and rec[zipfile._ECD_SIGNATURE] == zipfile.stringEndArchive64
    with zipfile.ZipFile(path) as z:
        infos = z.infolist()
        out['count'] = len(infos)
        if not summary:
            out['entries'] = [dict(filename=i.filename, flag_bits=i.flag_bits, create_system=i.create_system,
                create_version=i.create_version, extract_version=i.extract_version, external_attr=i.external_attr,
                compress_type=i.compress_type, file_size=i.file_size, compress_size=i.compress_size, CRC=i.CRC,
                header_offset=i.header_offset, extra=i.extra.hex(), date_time=list(i.date_time), is_dir=i.is_dir())
                for i in infos]
        out['testzip'] = z.testzip()
except Exception as e:
    out['error'] = type(e).__name__ + ': ' + str(e)
sys.stdout.write(json.dumps(out))
`;

/** Python's `zipfile` view of `file`. `summary`: counts only (large archives). */
export function pythonZipInfo(file: string, o: { summary?: boolean } = {}): PyZipReport {
  const out = execFileSync(pythonCommand(), ['-c', SCRIPT, file, o.summary ? '1' : '0'], { maxBuffer: 512 * 1024 * 1024, encoding: 'utf8' });
  return JSON.parse(out) as PyZipReport;
}
