/**
 * *(spec §13.3 Sign-up with a CD-Key)* What the gateway tells the signed-out pages about the sign-up: `<meta name="halugraph-signup"
 * content="open|closed" data-storage-gb="5">` (`src/cloud/gateway/site.ts` `signupMeta`), on `/_/signin` and `/_/signup` only.
 */
import { SIGNUP_META_NAME } from '../shared/cloudApi';

export interface SignupInfo {
  open: boolean;
  /** The storage of a new account in GB; null when the page does not say. */
  storageGb: number | null;
}

/** The page's sign-up information; null: this site has no sign-up. */
export function readSignupInfo(doc: Document = document): SignupInfo | null {
  const meta = doc.querySelector(`meta[name="${SIGNUP_META_NAME}"]`);
  const content = meta?.getAttribute('content');
  if (!meta || (content !== 'open' && content !== 'closed')) return null;
  const gb = Number(meta.getAttribute('data-storage-gb') ?? '');
  return { open: content === 'open', storageGb: Number.isInteger(gb) && gb > 0 ? gb : null };
}
