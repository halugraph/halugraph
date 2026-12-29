/**
 * *(featured, spec §13.16 UI: Admin: the Featured works card)* The admin page's **Featured works** card
 * (`admin-featured`), under **Published sites** while the gateway sends `AdminSitesResponse.featured`.
 *
 * - **Header**: "N shown of M" (M = `max_featured`) and "K waiting for approval"; **Open <d>** (a new tab); the apex's
 *   state: "Shown at <d>", "Not shown — <d> redirects to <P>", "halugraph can't tell now — <d> answers 503", or the
 *   damaged `featured.json` with its fix.
 * - **Each pin** (`admin-featured-pin`, file order): a thumbnail from the card-picture route (the live build's — what
 *   Pin or Approve would put on the apex; its address names that build, so a republish loads the new picture) or "text
 *   card"; the position and **Hero** on place 1; the title (else the
 *   slug) linking to the work; "by <shown name> (<login>)" and the homepage (`homepageLabel`, `nofollow ugc`); the size,
 *   with "every visitor loads <size>" on a hero above 20 MiB; "Loads scripts from <hosts>"; who pinned and approved it,
 *   when; "Artist profile changed since approved"; a hidden pin's state (`FEATURED_STATE_TEXT`) and "unpinned at <time>
 *   unless that changes", or "waiting for approval: build <live> (approved: <approved>)" with **Approve**.
 * - **Buttons**: **Approve** (`changed`, and *(lead decision D1)* a shown pin whose artist profile changed since
 *   approved: `{approve: true, build}` with the live build shown; approving the build a pin holds renews its approval),
 *   **Move up**, **Move down**, **Move to…** (a position), **Make hero** (these send only `{at}`, in any state, and
 *   never approve), **Unpin** (asks nothing: the page's toast offers **Undo**, `UndoSnackbar`). Below 600 px they are
 *   icon buttons with names.
 * - **Search** over the served, unpinned works (login, slug, shown name, title), each with its thumbnail and **Pin**
 *   (the live build it shows); **Pin** is off (`aria-disabled`, still focusable) with the refusal sentence as its
 *   tooltip and description (`pinRefusal`: not served, opted out, featuring turned off, at the limit, `featured.json`
 *   damaged); next to it `FEATURED_TEXT.adminPinHelp`.
 * - **Clicks**: one request at a time (the page's and the card's), and the second click of a double click (`detail >
 *   1`) does nothing — after a fast answer the next pin's button is under the pointer. **Focus** stays on the action
 *   after its answer, else the pin's nearest action that is on (Unpin last, `focusPinAction`); after an Unpin it is on
 *   the toast's **Undo** (`UndoSnackbar`, which stays while focused), after Undo on the pin's **Unpin** again; after a
 *   search's Pin on the search field.
 *
 * Card texts (title, description) and profile texts (the shown name) are the gateway's cleaned values, shown isolated
 * (`<bdi>`). Every link opens in a new tab without opener or referrer. The actions are the page's (`onPin`, `onUnpin`).
 */
import { useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  Link,
  Snackbar,
  Stack,
  TextField,
  Tooltip,
  Typography,
  useMediaQuery,
  useTheme,
} from '@mui/material';
import ArrowDownward from '@mui/icons-material/ArrowDownward';
import ArrowUpward from '@mui/icons-material/ArrowUpward';
import CheckCircle from '@mui/icons-material/CheckCircleOutlined';
import FormatListNumbered from '@mui/icons-material/FormatListNumbered';
import PushPin from '@mui/icons-material/PushPinOutlined';
import Star from '@mui/icons-material/StarBorder';
import WarningAmber from '@mui/icons-material/WarningAmber';
import Close from '@mui/icons-material/Close';
import type { AdminFeatured, AdminFeaturedPin, AdminPinRequest, AdminSiteRow, FeaturedState } from '../shared/cloudApi';
import { FEATURED_REFUSAL_TEXT, FEATURED_STATE_TEXT, FEATURED_TEXT, homepageLabel } from '../shared/featured';
import { adminCardPictureUrl } from './api';
import { Section } from './components';
import { formatBytes, formatDateTime, formatRelative, safeSiteUrl } from './format';
import { DASH_LABELS } from './labels';
import { usePhone } from './phone/context';
import { Dialog } from './phone/Dialog';
import { say } from '../ui/brand';

/** A hero above this size gets the admin card's warning (spec §13.16: "every visitor loads <size>"). */
export const HERO_WARN_BYTES = 20 * 2 ** 20;
/** The search shows at most this many works. */
const SEARCH_SHOWN = 10;

/** The Featured works card's own sentences (spec §13.16 UI: Admin), quoted from the spec. */
export const FEATURED_CARD_TEXT = {
  summary: (shown: number, max: number, waiting: number) => `${shown} shown of ${max}${waiting > 0 ? ` · ${waiting} waiting for approval` : ''}`,
  open: (d: string) => `Open ${d}`,
  live: (d: string) => `Shown at ${d}`,
  redirects: (d: string, p: string) => `Not shown — ${d} redirects to ${p}`,
  unknown: (d: string) => say`halugraph can't tell now — ${d} answers 503`,
  damaged:
    "featured.json is damaged (cloud-featured-damaged): the apex redirects, and pins can't change until it is repaired; sites are served as usual. Restore featured.json, or delete it (every pin is lost) — see the operator runbook.",
  hero: 'Hero',
  textCard: 'text card',
  picture: (login: string, slug: string) => `Link-preview picture of ${login}/${slug}`,
  heavyHero: (size: string) => `every visitor loads ${size}`,
  scripts: (hosts: readonly string[]) => `Loads scripts from ${hosts.join(', ')}`,
  pinnedBy: (by: string, when: string) => `pinned by ${by} ${when}`,
  approvedBy: (by: string, when: string) => `approved by ${by} ${when}`,
  profileChanged: 'Artist profile changed since approved',
  unpinAt: (time: string) => `unpinned at ${time} unless that changes`,
  waiting: (live: string, approved: string) => `waiting for approval: build ${live} (approved: ${approved})`,
  nothing: 'Nothing is pinned.',
  pinHeading: 'Pin a published work',
  search: 'Find a published work',
  searchPlaceholder: 'login, project, name or title',
  noMatch: 'No published work matches.',
  more: (n: number) => `and ${n} more — narrow the search`,
  moveTitle: (login: string, slug: string) => `Move ${login}/${slug}`,
  position: (n: number) => `Position (1–${n})`,
  move: 'Move',
  cancel: 'Cancel',
  undo: 'Undo',
  unpinned: (login: string, slug: string) => `Unpinned ${login}/${slug}`,
  pinned: (login: string, slug: string) => `Pinned ${login}/${slug}`,
  pinnedAgain: (login: string, slug: string) => `Pinned ${login}/${slug} again`,
  approved: (compile: string, login: string, slug: string) => `Approved build ${compile} of ${login}/${slug}`,
  moved: (login: string, slug: string, at: number) => `Moved ${login}/${slug} to ${at}`,
  /** Pin's refusal while `featured.json` is damaged (the route answers 503 `featured-unavailable`). */
  pinDamaged: "featured.json is damaged — pins can't change until it is repaired",
} as const;

/**
 * A button that is off but stays focusable (`aria-disabled`): it looks like a disabled MUI button, and its click does
 * nothing (the caller checks). Used where the reason must stay reachable by keyboard (R4-9).
 */
export const REFUSED_SX = {
  color: 'action.disabled',
  borderColor: 'action.disabledBackground',
  cursor: 'default',
  '&:hover': { backgroundColor: 'transparent', borderColor: 'action.disabledBackground' },
} as const;

/** A click that is the second (or later) of a double click: ignored, the first one acted (R4-2, R4-3). */
export const repeatedClick = (e: Pick<MouseEvent, 'detail'>) => e.detail > 1;

/** A pin's key in the card (`data-pin`): `<userId>-<projectId>`. */
export const pinKey = (t: Pick<PinTarget, 'userId' | 'projectId'>) => `${t.userId}-${t.projectId}`;

/** The pin's actions in their order (`data-pin-action`). */
export const PIN_ACTIONS = ['approve', 'up', 'down', 'to', 'hero', 'unpin'] as const;
export type PinAction = (typeof PIN_ACTIONS)[number];

/**
 * After a pin action's answer: focus the pin's `action`, or — when it is off or gone now — its nearest action that is
 * on (the later ones first, then the earlier; **Unpin** only when nothing else is on). Only while the focus is lost
 * (on the body) or still on `from`, the element that started it: an admin who moved on keeps their place. Nothing
 * when the pin is gone.
 */
export function focusPinAction(root: ParentNode | null, pin: string, action: PinAction, from: Element | null): void {
  if (!root) return;
  const active = document.activeElement;
  if (active && active !== document.body && active !== from) return;
  const row = [...root.querySelectorAll<HTMLElement>('[data-pin]')].find((e) => e.dataset.pin === pin);
  if (!row) return;
  const buttons = [...row.querySelectorAll<HTMLButtonElement>('button[data-pin-action]')];
  const on = (k: string) => buttons.find((b) => b.dataset.pinAction === k && !b.disabled);
  const i = PIN_ACTIONS.indexOf(action);
  const order = [action, ...PIN_ACTIONS.slice(i + 1).filter((k) => k !== 'unpin'), ...PIN_ACTIONS.slice(0, i).reverse(), 'unpin'];
  for (const k of order) {
    const b = on(k);
    if (b) return b.focus();
  }
}

/** A work a pin action names. */
export interface PinTarget {
  userId: number;
  projectId: string;
  login: string;
  slug: string;
}

/** The apex's host, "halugraph.cc", from the Featured page's address. */
export function featuredDomain(f: Pick<AdminFeatured, 'url'>): string {
  try {
    return new URL(f.url).hostname;
  } catch {
    return '';
  }
}

/** `<P>`, where the apex redirects: the admin page's own host (it is served on `public_url`) with the apex's scheme. */
export function publicOriginOf(f: Pick<AdminFeatured, 'url'>, host: string): string {
  let scheme = 'https:';
  try {
    scheme = new URL(f.url).protocol;
  } catch {
    // not a URL: keep https
  }
  return `${scheme}//${host}`;
}

/** A Published sites row's state in the pins' vocabulary (a quarantined snapshot is not published). */
export function rowFeaturedState(state: AdminSiteRow['state']): FeaturedState | null {
  return state === 'served' ? null : state === 'quarantined' ? 'not-published' : state;
}

/**
 * Why a work cannot be pinned now (the route's refusal sentence, the Pin's tooltip and description), or null. While the
 * apex's state is `unknown` Pin stays on: the route answers what it can.
 */
export function pinRefusal(r: AdminSiteRow, f: AdminFeatured): string | null {
  if (f.storage === 'damaged') return FEATURED_CARD_TEXT.pinDamaged;
  const state = rowFeaturedState(r.state);
  if (state !== null) return FEATURED_REFUSAL_TEXT.notServed(state);
  if (r.noFeature) return FEATURED_REFUSAL_TEXT.optedOut(r.login);
  if (f.max <= 0) return FEATURED_REFUSAL_TEXT.turnedOff;
  if (f.pins.length >= f.max) return FEATURED_REFUSAL_TEXT.tooMany(f.pins.length, f.max);
  return null;
}

/** Search text: NFC, lower case, trimmed (no `localeCompare`). */
const fold = (s: string) => s.normalize('NFC').toLowerCase().trim();

/** "by <name> (<login>)", or "by <login>" when they are equal ignoring case (`artistByline`), the name isolated. */
function Byline({ name, login }: { name: string; login: string }) {
  if (name === '' || name.toLowerCase() === login.toLowerCase()) return <>by {login}</>;
  return (
    <>
      by <bdi>{name}</bdi> ({login})
    </>
  );
}

/** The live build's card picture (16:9, `cover`), or "text card". */
export function Thumbnail({ target, hasPicture, compile, dim = false, width = 112 }: { target: PinTarget; hasPicture: boolean; compile?: string; dim?: boolean; width?: number }) {
  const box = { width, aspectRatio: '16 / 9', flexShrink: 0, borderRadius: 1, overflow: 'hidden', border: 1, borderColor: 'divider', opacity: dim ? 0.55 : 1 } as const;
  if (!hasPicture) {
    return (
      <Box sx={{ ...box, display: 'grid', placeItems: 'center', bgcolor: (t) => t.palette.hlg.input }}>
        <Typography color="text.secondary" sx={{ fontSize: 11 }}>
          {FEATURED_CARD_TEXT.textCard}
        </Typography>
      </Box>
    );
  }
  return (
    <Box sx={box}>
      {/* the address names the build: a new build is a new address, so the browser never shows the old picture (it
          reuses an image already in the page for the same address, whatever the route's no-store) */}
      <Box
        component="img"
        src={adminCardPictureUrl(target.userId, target.projectId, compile)}
        alt={FEATURED_CARD_TEXT.picture(target.login, target.slug)}
        loading="lazy"
        sx={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
      />
    </Box>
  );
}

interface Action {
  key: PinAction;
  label: string;
  icon: ReactNode;
  disabled?: boolean;
  color?: 'primary' | 'error' | 'inherit';
  run(): void;
}

/** A pin's buttons: text buttons, or icon buttons with names below 600 px; in the phone form words, for there is no hover to name an icon. */
function Actions({ actions, who, narrow }: { actions: Action[]; who: string; narrow: boolean }) {
  const { phone } = usePhone();
  return (
    <Stack direction="row" sx={{ flexWrap: 'wrap', gap: 0.25, alignItems: 'center', justifyContent: { xs: 'flex-start', sm: 'flex-end' } }}>
      {actions.map((a) =>
        narrow && !phone ? (
          <Tooltip key={a.key} title={a.label}>
            <span>
              <IconButton size="small" data-pin-action={a.key} aria-label={`${a.label} ${who}`} disabled={a.disabled} color={a.color === 'inherit' ? 'default' : a.color} onClick={(e) => !repeatedClick(e) && a.run()}>
                {a.icon}
              </IconButton>
            </span>
          </Tooltip>
        ) : (
          <Button key={a.key} size="small" data-pin-action={a.key} aria-label={`${a.label} ${who}`} disabled={a.disabled} color={a.color ?? 'primary'} onClick={(e) => !repeatedClick(e) && a.run()} sx={{ minWidth: 0, px: 1, whiteSpace: 'nowrap' }}>
            {a.label}
          </Button>
        ),
      )}
    </Stack>
  );
}

function PinRow({
  pin,
  count,
  now,
  narrow,
  onPin,
  onUnpin,
  onMoveTo,
}: {
  pin: AdminFeaturedPin;
  count: number;
  now: number;
  narrow: boolean;
  onPin(req: AdminPinRequest, done: string, action: PinAction): void;
  onUnpin(): void;
  onMoveTo(): void;
}) {
  const who = `${pin.login}/${pin.slug}`;
  const url = safeSiteUrl(pin.url);
  const homepage = pin.homepage && /^https:\/\//i.test(pin.homepage) ? safeSiteUrl(pin.homepage) : null;
  const hero = pin.place === 1;
  const shown = pin.state === 'shown';
  const size = pin.bytes !== undefined ? formatBytes(pin.bytes) : null;
  const heavy = hero && pin.bytes !== undefined && pin.bytes > HERO_WARN_BYTES;
  const at = (n: number, action: PinAction) => () => onPin({ at: n }, FEATURED_CARD_TEXT.moved(pin.login, pin.slug, n), action);
  const actions: Action[] = [];
  // (lead decision D1) Approve for a build waiting for approval, and for a shown pin whose artist profile changed since
  // approved: the same request; approving the build it holds renews the approval and clears the note
  if ((pin.state === 'changed' || (shown && pin.profileChanged)) && pin.compile) {
    const build = pin.compile;
    actions.push({ key: 'approve', label: DASH_LABELS.approve, icon: <CheckCircle fontSize="small" />, run: () => onPin({ approve: true, build }, FEATURED_CARD_TEXT.approved(build, pin.login, pin.slug), 'approve') });
  }
  // off only where the action makes no sense; while a request runs the card ignores clicks instead, so the focused
  // button keeps the focus (R4-4)
  actions.push(
    { key: 'up', label: DASH_LABELS.moveUp, icon: <ArrowUpward fontSize="small" />, disabled: pin.position <= 1, color: 'inherit', run: at(pin.position - 1, 'up') },
    { key: 'down', label: DASH_LABELS.moveDown, icon: <ArrowDownward fontSize="small" />, disabled: pin.position >= count, color: 'inherit', run: at(pin.position + 1, 'down') },
    { key: 'to', label: DASH_LABELS.moveTo, icon: <FormatListNumbered fontSize="small" />, disabled: count <= 1, color: 'inherit', run: onMoveTo },
    { key: 'hero', label: DASH_LABELS.makeHero, icon: <Star fontSize="small" />, disabled: pin.position <= 1, color: 'inherit', run: at(1, 'hero') },
    { key: 'unpin', label: DASH_LABELS.unpin, icon: <Close fontSize="small" />, color: 'error', run: onUnpin },
  );
  const line = { fontSize: 12, overflowWrap: 'anywhere' } as const;
  return (
    <Box
      data-testid="admin-featured-pin"
      data-pin={pinKey(pin)}
      data-slug={pin.slug}
      data-login={pin.login}
      data-state={pin.state}
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: '80px minmax(0, 1fr)', sm: '112px minmax(0, 1fr) auto' },
        columnGap: 1.5,
        rowGap: 0.75,
        py: 1.25,
        borderBottom: 1,
        borderColor: 'divider',
        '&:last-of-type': { borderBottom: 0 },
      }}
    >
      <Thumbnail target={pin} hasPicture={pin.hasPicture} compile={pin.compile} dim={!shown} width={narrow ? 80 : 112} />
      <Box sx={{ minWidth: 0 }}>
        <Stack direction="row" sx={{ alignItems: 'center', minWidth: 0, flexWrap: 'wrap', columnGap: 0.75, rowGap: 0.25 }}>
          <Typography data-testid="admin-featured-position" color="text.secondary" sx={{ fontSize: 12, fontFamily: 'monospace', minWidth: '1.5em' }}>
            {pin.position}
          </Typography>
          {hero ? <Chip label={FEATURED_CARD_TEXT.hero} color="primary" size="small" sx={{ height: 18, fontSize: 11 }} /> : null}
          {url ? (
            <Link href={url} target="_blank" rel="noopener noreferrer" underline="hover" data-thumb="" sx={{ fontSize: 13.5, fontWeight: 600, minWidth: 0, overflowWrap: 'anywhere' }}>
              <bdi>{pin.title}</bdi>
            </Link>
          ) : (
            <Typography sx={{ fontSize: 13.5, fontWeight: 600, minWidth: 0, overflowWrap: 'anywhere' }}>
              <bdi>{pin.title}</bdi>
            </Typography>
          )}
        </Stack>
        <Typography color="text.secondary" sx={{ ...line, mt: 0.25 }}>
          <Byline name={pin.artist} login={pin.login} />
          {homepage ? (
            <>
              {' · '}
              <Link href={homepage} target="_blank" rel="noopener noreferrer nofollow ugc" underline="hover" sx={{ display: 'inline-block', maxWidth: '100%', overflowWrap: 'anywhere', verticalAlign: 'bottom' }}>
                {homepageLabel(homepage)}
              </Link>
            </>
          ) : null}
        </Typography>
        {pin.description ? (
          <Typography color="text.secondary" sx={{ ...line, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
            <bdi>{pin.description}</bdi>
          </Typography>
        ) : null}
        <Typography color="text.secondary" sx={line}>
          {size ? (
            <>
              {size}
              {heavy ? (
                <Box component="span" sx={{ color: 'warning.main', whiteSpace: 'nowrap' }}>
                  {' '}
                  <WarningAmber sx={{ fontSize: 14, verticalAlign: '-2px' }} aria-hidden="true" /> {FEATURED_CARD_TEXT.heavyHero(size)}
                </Box>
              ) : null}
              {' · '}
            </>
          ) : null}
          {FEATURED_CARD_TEXT.pinnedBy(pin.pinnedBy, formatRelative(pin.pinnedAt, now))}
          {pin.approvedBy && pin.approvedAt ? ` · ${FEATURED_CARD_TEXT.approvedBy(pin.approvedBy, formatRelative(pin.approvedAt, now))}` : ''}
        </Typography>
        {pin.scriptHosts && pin.scriptHosts.length > 0 ? (
          <Typography color="text.secondary" sx={line}>
            {FEATURED_CARD_TEXT.scripts(pin.scriptHosts)}
          </Typography>
        ) : null}
        {pin.profileChanged ? (
          <Typography sx={{ ...line, color: 'warning.main' }}>{FEATURED_CARD_TEXT.profileChanged}</Typography>
        ) : null}
        {pin.state === 'changed' ? (
          <Typography sx={{ ...line, color: 'warning.main' }}>{FEATURED_CARD_TEXT.waiting(pin.compile ?? '?', pin.approvedCompile)}</Typography>
        ) : pin.state !== 'shown' ? (
          <Typography sx={{ ...line, color: 'warning.main' }}>
            {say(FEATURED_STATE_TEXT[pin.state])}
            {pin.unpinAt ? ` · ${FEATURED_CARD_TEXT.unpinAt(formatDateTime(pin.unpinAt))}` : ''}
          </Typography>
        ) : null}
      </Box>
      <Box sx={{ gridColumn: { xs: '1 / -1', sm: 'auto' }, minWidth: 0 }}>
        <Actions actions={actions} who={who} narrow={narrow} />
      </Box>
    </Box>
  );
}

/** **Move to…**: a position 1…n, the pin's own one first (sending it again changes nothing, so Move is off). */
function MoveToDialog({ pin, count, onClose, onMove }: { pin: AdminFeaturedPin; count: number; onClose(): void; onMove(at: number): Promise<void> }) {
  const [value, setValue] = useState(String(pin.position));
  const [busy, setBusy] = useState(false);
  const n = /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  const ok = Number.isInteger(n) && n >= 1 && n <= count && n !== pin.position;
  const submit = async () => {
    if (!ok || busy) return;
    setBusy(true);
    try {
      await onMove(n);
    } finally {
      setBusy(false);
      onClose();
    }
  };
  const label = FEATURED_CARD_TEXT.position(count);
  return (
    <Dialog open onClose={busy ? undefined : onClose} aria-labelledby="featured-move-title" maxWidth="xs" fullWidth>
      <DialogTitle id="featured-move-title">{FEATURED_CARD_TEXT.moveTitle(pin.login, pin.slug)}</DialogTitle>
      <DialogContent>
        <TextField
          label={label}
          type="number"
          value={value}
          autoFocus
          fullWidth
          size="small"
          sx={{ mt: 1 }}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit();
          }}
          slotProps={{ htmlInput: { 'aria-label': label, min: 1, max: count, step: 1 } }}
        />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          {FEATURED_CARD_TEXT.cancel}
        </Button>
        <Button variant="contained" onClick={() => void submit()} disabled={!ok || busy}>
          {FEATURED_CARD_TEXT.move}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** One search result: thumbnail, title, the work, the artist, **Pin** (or, off but focusable, why not). */
function ResultRow({ row, refusal, narrow, onPin }: { row: AdminSiteRow; refusal: string | null; narrow: boolean; onPin(): void }) {
  const label = `${DASH_LABELS.pin} ${row.login}/${row.slug}`;
  const why = useId();
  const off = refusal !== null;
  return (
    <Box data-testid="admin-featured-result" data-slug={row.slug} data-login={row.login} sx={{ display: 'flex', alignItems: 'center', gap: 1.25, py: 0.75 }}>
      <Thumbnail target={row} hasPicture={row.hasPicture === true} compile={row.compile} width={narrow ? 64 : 80} />
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography sx={{ fontSize: 13, fontWeight: 600, overflowWrap: 'anywhere' }}>
          <bdi>{row.title ?? row.slug}</bdi>
        </Typography>
        <Typography color="text.secondary" sx={{ fontSize: 12, overflowWrap: 'anywhere' }}>
          <Box component="span" sx={{ fontFamily: 'monospace' }}>
            {row.login}/{row.slug}
          </Box>
          {' · '}
          <Byline name={row.artist ?? row.login} login={row.login} />
        </Typography>
      </Box>
      <Tooltip title={refusal ?? ''}>
        <Button
          size="small"
          variant="outlined"
          aria-label={label}
          aria-disabled={off || undefined}
          aria-describedby={off ? why : undefined}
          disableRipple={off}
          sx={off ? REFUSED_SX : undefined}
          onClick={(e) => !off && !repeatedClick(e) && onPin()}
          startIcon={narrow ? undefined : <PushPin fontSize="small" />}
        >
          {DASH_LABELS.pin}
        </Button>
      </Tooltip>
      {off ? (
        <span id={why} hidden>
          {refusal}
        </span>
      ) : null}
    </Box>
  );
}

export function FeaturedCard({
  featured,
  sites,
  now,
  publicHost,
  onPin,
  onUnpin,
  focusRequest = null,
}: {
  featured: AdminFeatured;
  /** The Published sites rows (the search's candidates). */
  sites: readonly AdminSiteRow[];
  now: number;
  /** The admin page's own host (`public_url`'s): `<P>`, where the apex redirects while it shows nothing. */
  publicHost: string;
  onPin(t: PinTarget, req: AdminPinRequest, done: string): Promise<void>;
  onUnpin(pin: AdminFeaturedPin): Promise<void>;
  /** The page's: focus this pin's action once the list shows it (after **Undo**: the pin's **Unpin**). */
  focusRequest?: FocusRequest | null;
}) {
  const theme = useTheme();
  const { phone } = usePhone();
  // the phone form has no breakpoints (phone/theme.ts)
  const narrow = useMediaQuery(theme.breakpoints.down('sm')) || phone;
  const [busy, setBusy] = useState(false);
  const busyNow = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  /** Where the focus goes once the answer is shown: a pin's action, or the search field (after its Pin). */
  const refocus = useRef<{ to: { pin: string; action: PinAction } | 'search'; from: Element | null } | null>(null);
  const [query, setQuery] = useState('');
  const [moving, setMoving] = useState<AdminFeaturedPin | null>(null);
  const d = featuredDomain(featured);
  const open = safeSiteUrl(featured.url);
  const count = featured.pins.length;
  const shown = featured.pins.filter((p) => p.state === 'shown' && p.place !== undefined).length;

  /** One request at a time; clicks meanwhile do nothing (the buttons stay on, so the focused one keeps the focus). */
  const run = async (fn: () => Promise<void>, focus?: { pin: string; action: PinAction } | 'search') => {
    if (busyNow.current) return;
    busyNow.current = true;
    setBusy(true);
    const from = document.activeElement;
    try {
      await fn();
    } finally {
      busyNow.current = false;
      if (focus) refocus.current = { to: focus, from };
      setBusy(false);
    }
  };

  // after the answer is on screen (the page's new list and `busy` off): put the focus back (R4-4)
  useEffect(() => {
    const r = refocus.current;
    if (!r || busy) return;
    refocus.current = null;
    if (r.to !== 'search') return focusPinAction(listRef.current, r.to.pin, r.to.action, r.from);
    const active = document.activeElement;
    if (!active || active === document.body || active === r.from) searchRef.current?.focus();
  });
  useEffect(() => {
    if (focusRequest) focusPinAction(listRef.current, focusRequest.pin, focusRequest.action, focusRequest.from);
  }, [focusRequest]);

  const candidates = sites.filter((r) => r.state === 'served' && r.featured === undefined);
  const q = fold(query);
  const matches = q === '' ? candidates : candidates.filter((r) => [r.login, r.slug, r.artist ?? '', r.title ?? ''].some((t) => fold(t).includes(q)));

  return (
    <Section
      title={DASH_LABELS.featuredWorks}
      subtitle={FEATURED_CARD_TEXT.summary(shown, featured.max, featured.waiting)}
      testId="admin-featured"
      actions={
        open ? (
          <Button size="small" href={open} target="_blank" rel="noopener noreferrer">
            {FEATURED_CARD_TEXT.open(d)}
          </Button>
        ) : undefined
      }
    >
      {featured.storage === 'damaged' ? (
        <Alert severity="error" sx={{ mb: 1.5 }}>
          {FEATURED_CARD_TEXT.damaged}
        </Alert>
      ) : featured.storage === 'unknown' ? (
        <Alert severity="warning" sx={{ mb: 1.5 }}>
          {FEATURED_CARD_TEXT.unknown(d)}
        </Alert>
      ) : (
        <Typography data-testid="admin-featured-state" sx={{ fontSize: 12.5, mb: 1, color: featured.live ? 'success.main' : 'text.secondary' }}>
          {featured.live ? FEATURED_CARD_TEXT.live(d) : FEATURED_CARD_TEXT.redirects(d, publicOriginOf(featured, publicHost))}
        </Typography>
      )}
      {count === 0 ? (
        <Typography color="text.secondary" sx={{ fontSize: 13, py: 1 }}>
          {FEATURED_CARD_TEXT.nothing}
        </Typography>
      ) : (
        <Box ref={listRef}>
          {featured.pins.map((pin) => (
            <PinRow
              key={pinKey(pin)}
              pin={pin}
              count={count}
              now={now}
              narrow={narrow}
              onPin={(req, done, action) => void run(() => onPin(pin, req, done), { pin: pinKey(pin), action })}
              onUnpin={() => void run(() => onUnpin(pin))}
              onMoveTo={() => !busyNow.current && setMoving(pin)}
            />
          ))}
        </Box>
      )}
      <Divider sx={{ my: 1.5 }} />
      <Typography component="h3" sx={{ fontSize: 13, fontWeight: 600, mb: 1 }}>
        {FEATURED_CARD_TEXT.pinHeading}
      </Typography>
      <TextField
        type="search"
        label={FEATURED_CARD_TEXT.search}
        placeholder={FEATURED_CARD_TEXT.searchPlaceholder}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        size="small"
        fullWidth
        inputRef={searchRef}
        slotProps={{ inputLabel: { shrink: true }, htmlInput: { 'aria-label': FEATURED_CARD_TEXT.search, spellCheck: false, autoComplete: 'off' } }}
      />
      <Typography color="text.secondary" sx={{ fontSize: 12, mt: 0.75 }}>
        {FEATURED_TEXT.adminPinHelp(d)}
      </Typography>
      <Box sx={{ mt: 0.5 }}>
        {matches.slice(0, SEARCH_SHOWN).map((r) => (
          <ResultRow
            key={`${r.userId}-${r.projectId}`}
            row={r}
            refusal={pinRefusal(r, featured)}
            narrow={narrow}
            onPin={() => void run(() => onPin(r, { build: r.compile }, FEATURED_CARD_TEXT.pinned(r.login, r.slug)), 'search')}
          />
        ))}
        {q !== '' && matches.length === 0 ? (
          <Typography color="text.secondary" sx={{ fontSize: 12.5, py: 1 }}>
            {FEATURED_CARD_TEXT.noMatch}
          </Typography>
        ) : null}
        {matches.length > SEARCH_SHOWN ? (
          <Typography color="text.secondary" sx={{ fontSize: 12, py: 0.5 }}>
            {FEATURED_CARD_TEXT.more(matches.length - SEARCH_SHOWN)}
          </Typography>
        ) : null}
      </Box>
      {moving ? (
        <MoveToDialog
          pin={moving}
          count={count}
          onClose={() => setMoving(null)}
          onMove={(at) => run(() => onPin(moving, { at }, FEATURED_CARD_TEXT.moved(moving.login, moving.slug, at)))}
        />
      ) : null}
    </Section>
  );
}

/** The page asks the card to focus a pin's action once its list shows it (`seq` makes each request new). */
export interface FocusRequest {
  pin: string;
  action: PinAction;
  /** The element that had the focus when it was asked for (the toast's **Undo**). */
  from: Element | null;
  seq: number;
}

/** What **Undo** after an Unpin does, and the toast that offers it. */
export interface UndoOffer {
  key: number;
  message: string;
  run(): void;
}

/**
 * The toast after an **Unpin** (spec §13.16: Unpin asks nothing, a toast offers **Undo**): bottom left, so the page's
 * own toast (bottom centre) never covers it. When the Unpin took the focus with it (the card's row is gone), **Undo**
 * takes it, so a keyboard user can reach it; the toast stays while it has the focus (MUI pauses its timer).
 */
export function UndoSnackbar({ offer, onClose }: { offer: UndoOffer | null; onClose(): void }) {
  const undoRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!offer) return;
    const active = document.activeElement;
    if (!active || active === document.body) undoRef.current?.focus();
  }, [offer]);
  return (
    <Snackbar
      key={offer?.key}
      open={offer !== null}
      autoHideDuration={10_000}
      onClose={(_e, reason) => {
        if (reason !== 'clickaway') onClose();
      }}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
    >
      {offer ? (
        <Alert
          severity="info"
          variant="filled"
          data-testid="featured-undo"
          action={
            <Button
              ref={undoRef}
              color="inherit"
              size="small"
              onClick={() => {
                onClose();
                offer.run();
              }}
            >
              {FEATURED_CARD_TEXT.undo}
            </Button>
          }
        >
          {offer.message}
        </Alert>
      ) : undefined}
    </Snackbar>
  );
}
