/**
 * *(featured, spec §13.16 Which pins are shown, What the view holds)* The featured view: what the publish domain's
 * apex shows now, decided in memory from `featured.json` (`SiteStore.featured()`), the owners' profiles, the ACL, the
 * site store's index and the per-version cards (`SiteCardSource`). The apex (featuredHost.ts), the routes and the
 * featured sweep read it; nothing here writes.
 *
 * * **The whole view** is `damaged` while `featured.json` is damaged (no pins), and `unknown` while the site store is
 *   not `ok` or the ACL never loaded valid (`acl.lastValid()` null): every pin is `unknown`, nothing is shown.
 * * **Each pin**: rules 1–5 are `featuredPinState` (siteRouting.ts) on its owner's profile (`users.get`: null → none,
 *   `project-gone`; a throw → unreadable, `unknown`), the ACL decision (*(spec §13.3 Sign-up with a CD-Key)* none,
 *   so `unknown`, while the accounts could not be read since the start and one may be what lets the owner in), the block and the
 *   live site of its project; a
 *   store that cannot answer for the owner makes it `unknown`. Rule 6 counts here: a `shown` pin with `featuredMax`
 *   shown pins before it is `over-limit`. Shown pins get places 1…n (1 = the hero); hidden ones keep no place.
 * * **Cards**: one `cards.getAll(<the shown builds>, FEATURED_CARD_BUDGET_MS)` per build; a card not ready is `{}` (a
 *   text card) for this build, and a late one (`onLate`) drops the memo, so the next `current()` has it. A failing
 *   cache gives text cards and a journal line (once per message).
 * * **Pictures** (`picture(name)`; `name` = `featuredPictureName`, `<32 hex of the manifest ETag>.<png|jpg|webp>`):
 *   the shown items' own, and for `RETIRED_KEEP_MS` (5 min) after a picture stops being shown, so a page already open
 *   does not lose it at once. A card whose picture has no such name is shown as a text card.
 * * **`key`**: the first 32 hex of a SHA-256 over what the page shows — the state and each item's place, project,
 *   login, slug, address, origin, shown name, homepage, publish time, title, description and picture (name, size,
 *   type, alt) — so it changes exactly when the page does (a hidden pin, a sighting or the clock never change it).
 * * **Memo**: `current()` is kept `FEATURED_VIEW_MEMO_MS` (1 s) on the injected clock and shared by concurrent callers;
 *   `invalidate()` (after this gateway's own writes, and a late card) makes the next call build anew; a build that
 *   began before an `invalidate()` never becomes the memo. A build never rejects: an unexpected error is an `unknown`
 *   view (journal).
 *
 * The pure core — `classifyFeatured` (the states and places) and `assembleFeatured` (items, hidden pins, pictures,
 * key) — takes the facts one build reads; `createFeaturedView` reads them. `featuredGraceMs(view)` is the sweep's
 * grace the view was made with (the admin card's `unpinAt`).
 */
import { createHash } from 'node:crypto';
import type { FeaturedState } from '../../shared/cloudApi';
import { artistOf, FEATURED_UNPIN_GRACE_MS, featuredMax } from '../../shared/featured';
import type {
  AclDecision,
  AclSource,
  Clock,
  FeaturedFileState,
  FeaturedHidden,
  FeaturedItem,
  FeaturedPicture,
  FeaturedPin,
  FeaturedView,
  FeaturedViewSource,
  SiteCard,
  SiteCardImage,
  SiteCardSource,
  SiteRecord,
  SiteStore,
  UserProfile,
  UserSites,
  UserStore,
} from '../contracts';
import { entryFingerprintIn } from '../auth/acl';
import { featuredPinState } from './siteRouting';
import { siteOrigin, type PublishingConfig } from './siteViews';

/** How long a picture that stopped being shown is still answered (spec §13.16 What the view holds). */
export const RETIRED_KEEP_MS = 5 * 60_000;
/** `current()` is rebuilt at most this often (unless invalidated). */
export const FEATURED_VIEW_MEMO_MS = 1_000;
/** A build waits this long in all for the cards it needs. */
export const FEATURED_CARD_BUDGET_MS = 2_000;
/** Where the apex answers the pictures (`FeaturedItem.picture`). */
export const FEATURED_PICTURE_PREFIX = '/_/featured/';

const PICTURE_EXT: Readonly<Record<SiteCardImage['mime'], string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const ETAG_RE = /^"([0-9a-f]{32})"$/;

/** `<32 hex of the ETag>.<png|jpg|webp>`, the name `/_/featured/` answers a picture under; null for anything else. */
export function featuredPictureName(image: Pick<SiteCardImage, 'etag' | 'mime'>): string | null {
  const m = ETAG_RE.exec(String(image.etag));
  const ext = Object.prototype.hasOwnProperty.call(PICTURE_EXT, image.mime) ? PICTURE_EXT[image.mime] : undefined;
  return m && ext ? `${m[1]}.${ext}` : null;
}

// ---------------------------------------------------------------------------------------------- the pure core

/** What one build knows of a pin's owner. */
export interface FeaturedOwner {
  /** null: no profile; undefined: it could not be read. */
  profile: UserProfile | null | undefined;
  /** The owner's sites; null: the store could not answer. */
  sites: UserSites | null;
  /** The ACL decision; null without a profile or a valid ACL, or while the accounts are not known and may decide. */
  decision: AclDecision | null;
}

/** The facts one build reads. */
export interface FeaturedFacts {
  config: PublishingConfig;
  file: FeaturedFileState;
  /** `sites.state() === 'ok'`. */
  storeOk: boolean;
  /** `acl.lastValid() !== null`. */
  aclOk: boolean;
  /** By user id (every owner of a pin). */
  owners: ReadonlyMap<number, FeaturedOwner>;
}

/** A pin with its state, and its place while shown. */
export interface ClassifiedPin {
  position: number;
  pin: FeaturedPin;
  state: 'shown' | FeaturedState;
  place?: number;
  profile?: UserProfile;
  site?: SiteRecord;
  login?: string;
  slug?: string;
}

export interface FeaturedClassified {
  config: PublishingConfig;
  state: FeaturedView['state'];
  pins: number;
  entries: readonly ClassifiedPin[];
}

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** The state and place of every pin (spec §13.16 "Which pins are shown", rules 1–6). */
export function classifyFeatured(f: FeaturedFacts): FeaturedClassified {
  if (f.file.state === 'damaged') return { config: f.config, state: 'damaged', pins: 0, entries: [] };
  const whole: FeaturedView['state'] = f.storeOk && f.aclOk ? 'ok' : 'unknown';
  const max = featuredMax(f.config.publish);
  let shown = 0;
  const entries = f.file.pins.map((pin, i): ClassifiedPin => {
    const owner = f.owners.get(pin.userId);
    const profile = owner?.profile;
    const site = owner?.sites?.sites.find((s) => s.projectId === pin.projectId) ?? null;
    const login = profile?.login ?? (owner?.sites?.login || undefined);
    const slug = profile && own(profile.projects, pin.projectId) ? profile.projects[pin.projectId].slug : site?.slug;
    let state: ClassifiedPin['state'];
    if (whole !== 'ok' || !owner || owner.sites === null) state = 'unknown';
    else {
      state = featuredPinState({ publish: f.config.publish, decision: owner.decision, profile, blocked: owner.sites.block !== null, pin, site });
      if (state === 'shown' && shown >= max) state = 'over-limit';
    }
    const e: ClassifiedPin = { position: i + 1, pin, state };
    if (state === 'shown') e.place = ++shown;
    if (profile) e.profile = profile;
    if (site) e.site = site;
    if (login !== undefined) e.login = login;
    if (slug !== undefined) e.slug = slug;
    return e;
  });
  return { config: f.config, state: whole, pins: f.file.pins.length, entries };
}

/** The view without its picture lookup: the items, the hidden pins, the pictures shown, the key. */
export type AssembledFeatured = Omit<FeaturedView, 'picture'> & { pictures: ReadonlyMap<string, FeaturedPicture> };

/** Items, hidden pins, pictures and key from the classified pins and the cards ready now (absent: a text card). */
export function assembleFeatured(c: FeaturedClassified, cards: ReadonlyMap<string, SiteCard>): AssembledFeatured {
  const items: FeaturedItem[] = [];
  const hidden: FeaturedHidden[] = [];
  const pictures = new Map<string, FeaturedPicture>();
  const shown: unknown[] = [];
  // the artist once per owner (a user may have several works on the page)
  const artists = new Map<UserProfile, ReturnType<typeof artistOf>>();
  for (const e of c.entries) {
    if (e.state !== 'shown' || !e.site || !e.profile || e.place === undefined) {
      const h: FeaturedHidden = { position: e.position, pin: e.pin, state: e.state === 'shown' ? 'unknown' : e.state };
      if (e.login !== undefined) h.login = e.login;
      if (e.slug !== undefined) h.slug = e.slug;
      if (e.site) h.site = e.site;
      hidden.push(h);
      continue;
    }
    const site = e.site;
    const login = e.profile.login;
    const slug = e.slug ?? site.slug;
    let artist = artists.get(e.profile);
    if (!artist) artists.set(e.profile, (artist = artistOf(e.profile)));
    const origin = siteOrigin(c.config, login);
    let card: SiteCard = cards.get(site.version) ?? {};
    const name = card.image ? featuredPictureName(card.image) : null;
    if (card.image && name === null) {
      // a picture /_/featured/ could not answer: a text card
      const { image: _image, ...rest } = card;
      card = rest;
    }
    const item: FeaturedItem = { place: e.place, position: e.position, pin: e.pin, login, slug, url: `${origin}/${slug}/`, origin, artist: artist.shownName, site, card };
    if (artist.homepage !== undefined) item.homepage = artist.homepage;
    if (name !== null && card.image) {
      item.picture = `${FEATURED_PICTURE_PREFIX}${name}`;
      pictures.set(name, { version: site.version, index: card.image.index, size: card.image.size, etag: card.image.etag, mime: card.image.mime });
    }
    items.push(item);
    const img = card.image;
    shown.push([item.place, e.pin.projectId, login, slug, item.url, origin, item.artist, item.homepage ?? null, site.publishedAt, card.title ?? null, card.description ?? null, img ? [name, img.width, img.height, img.mime, img.alt ?? null] : null]);
  }
  const key = createHash('sha256').update(JSON.stringify([c.state, shown])).digest('hex').slice(0, 32);
  return { state: c.state, key, items, hidden, pins: c.pins, pictures };
}

// ---------------------------------------------------------------------------------------------- the source

export interface FeaturedViewOptions {
  config: PublishingConfig;
  sites: SiteStore;
  cards: SiteCardSource;
  users: Pick<UserStore, 'get'>;
  acl: Pick<AclSource, 'decide' | 'lastValid'>;
  clock: Clock;
  log: (line: string) => void;
  /** The featured sweep's grace (default `FEATURED_UNPIN_GRACE_MS`): `featuredGraceMs(view)`. */
  graceMs?: number;
}

export interface FeaturedViewHandle extends FeaturedViewSource {
  /** Stop listening for late cards (the gateway's close). */
  close(): void;
}

const GRACE = new WeakMap<object, number>();

/** The grace the view's sweep waits on a graced state (the admin card's `unpinAt`), else the default. */
export function featuredGraceMs(source: FeaturedViewSource | null | undefined): number {
  return (source ? GRACE.get(source) : undefined) ?? FEATURED_UNPIN_GRACE_MS;
}

export function createFeaturedView(o: FeaturedViewOptions): FeaturedViewHandle {
  /** Bumped by `invalidate()`: a build of an older generation never becomes the memo. */
  let gen = 0;
  let memo: { view: FeaturedView; at: number; gen: number } | null = null;
  let building: { gen: number; promise: Promise<FeaturedView> } | null = null;
  /** The pictures of the newest applied build, and those retired since, with the time they stop being answered. */
  let applied = -1;
  let shownPictures: ReadonlyMap<string, FeaturedPicture> = new Map();
  const retired = new Map<string, { picture: FeaturedPicture; until: number }>();
  let lastCardError = '';

  const retiredPicture = (name: string): FeaturedPicture | null => {
    const r = retired.get(name);
    return r && o.clock.now() < r.until ? r.picture : null;
  };

  function applyPictures(next: ReadonlyMap<string, FeaturedPicture>, now: number): void {
    for (const [name, picture] of shownPictures) if (!next.has(name)) retired.set(name, { picture, until: now + RETIRED_KEEP_MS });
    for (const name of next.keys()) retired.delete(name);
    for (const [name, r] of retired) if (r.until <= now) retired.delete(name);
    shownPictures = next;
  }

  async function facts(): Promise<FeaturedFacts> {
    let file: FeaturedFileState = { state: 'ok', pins: [] };
    let storeOk = true;
    try {
      if (typeof o.sites.featured === 'function') file = o.sites.featured();
      storeOk = o.sites.state() === 'ok';
    } catch (e) {
      o.log(`gateway: featured: the site store could not answer: ${(e as Error).message}`);
      file = { state: 'ok', pins: [] };
      storeOk = false;
    }
    const aclOk = o.acl.lastValid() !== null;
    const owners = new Map<number, FeaturedOwner>();
    const ids = [...new Set(file.pins.map((p) => p.userId))];
    await Promise.all(
      ids.map(async (id) => {
        let profile: UserProfile | null | undefined;
        try {
          profile = await o.users.get(id);
        } catch {
          profile = undefined; // a profile that cannot be read (reported by the user store's listings)
        }
        let sites: UserSites | null;
        try {
          sites = o.sites.ofUser(id);
        } catch {
          sites = null;
        }
        let decision: AclDecision | null = null;
        // the accounts could never be read and one may be what lets the owner in: that cannot tell, which is not "denied"
        const lv = o.acl.lastValid();
        const known = !lv?.accountsUnknown || (profile && entryFingerprintIn(lv, { id: profile.id, login: profile.login }) !== undefined);
        if (profile && aclOk && known) {
          try {
            decision = o.acl.decide({ id: profile.id, login: profile.login, ...(profile.name !== undefined ? { name: profile.name } : {}), ...(profile.avatarUrl !== undefined ? { avatarUrl: profile.avatarUrl } : {}) });
          } catch {
            decision = null;
          }
        }
        owners.set(id, { profile, sites, decision });
      }),
    );
    return { config: o.config, file, storeOk, aclOk, owners };
  }

  async function build(myGen: number): Promise<FeaturedView> {
    let a: AssembledFeatured;
    try {
      const c = classifyFeatured(await facts());
      const versions = c.entries.filter((e) => e.state === 'shown' && e.site).map((e) => e.site!.version);
      let cards: ReadonlyMap<string, SiteCard> = new Map();
      if (versions.length > 0) {
        try {
          cards = await o.cards.getAll(versions, FEATURED_CARD_BUDGET_MS);
          lastCardError = '';
        } catch (e) {
          const message = (e as Error).message;
          if (message !== lastCardError) o.log(`gateway: featured: the cards could not be read (text cards for now): ${message}`);
          lastCardError = message;
        }
      }
      a = assembleFeatured(c, cards);
    } catch (e) {
      o.log(`gateway: featured: the view could not be built: ${(e as Error).message}`);
      a = assembleFeatured({ config: o.config, state: 'unknown', pins: 0, entries: [] }, new Map());
    }
    if (myGen >= applied) {
      applied = myGen;
      applyPictures(a.pictures, o.clock.now());
    }
    const pictures = a.pictures;
    const { pictures: _pictures, ...rest } = a;
    return { ...rest, picture: (name: string) => pictures.get(name) ?? retiredPicture(name) };
  }

  const invalidate = () => {
    gen++;
  };
  const unsubscribe = o.cards.onLate(() => invalidate());

  const handle: FeaturedViewHandle = {
    current() {
      const now = o.clock.now();
      if (memo && memo.gen === gen && now - memo.at < FEATURED_VIEW_MEMO_MS) return Promise.resolve(memo.view);
      if (building && building.gen === gen) return building.promise;
      const myGen = gen;
      const promise = build(myGen).then((view) => {
        if (myGen === gen) memo = { view, at: now, gen: myGen };
        return view;
      });
      building = { gen: myGen, promise };
      void promise.finally(() => {
        if (building?.promise === promise) building = null;
      });
      return promise;
    },
    invalidate,
    close() {
      unsubscribe();
    },
  };
  GRACE.set(handle, o.graceMs ?? FEATURED_UNPIN_GRACE_MS);
  return handle;
}
