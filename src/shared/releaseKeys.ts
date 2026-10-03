/**
 * The release keys (spec §14.7, §14.8, §14.11; installers): the ed25519 public keys an installed copy trusts for
 * update manifests (`latest.json.sig`), and the gateway for the downloads it serves.
 *
 * Each entry is `{id, publicKey}`: `publicKey` is the base64 of the 32-byte raw key, `id` = `keyIdOf(publicKey)` (the
 * first 16 hex digits of its SHA-256; `src/shared/desktop.test.ts` checks every entry). The owner makes the key once
 * with `npm run sign-release -- --new-key` at a terminal, which prints the line to add here (spec §14.9). Until then
 * the list is empty: no manifest verifies, so the gateway serves no downloads and installed copies take no update.
 *
 * Rotating: a release signed with the old key whose list holds only the new one (spec §14.11). Tests never add keys
 * here: they pass test keys as arguments, or through `HALUGRAPH_UPDATE_KEYS` to a test-channel package.
 */
import type { ReleaseKey } from './desktop';

export const RELEASE_KEYS: readonly ReleaseKey[] = [
  { id: '6173ea065d7af2a0', publicKey: 'W3BMvZewT70/MeWfcNZgzKtKLgrgvrj0zMmyyYZwijY=' },
];
