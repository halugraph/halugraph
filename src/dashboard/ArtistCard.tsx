/**
 * *(featured, spec §13.16 Artist profile; UI: the dashboard)* The **Artist profile** card, under **Published sites**
 * while the site has a publish domain and the gateway sends `me.publish.artist`: how the publish domain shows the user.
 *
 * - **Artist name**: its placeholder is the name it falls back to (the GitHub name when it passes the rule, else the
 *   login); **Homepage** (`https://…`). Problems show inline as the user types, by the shared rules
 *   (`artistNameProblem`, `homepageProblem` — the gateway's 400 hints say the same). **Save** sends only the keys that
 *   changed (`POST /_/api/artist`), `null` for a cleared field; the gateway's normalised answer replaces the fields.
 * - **Don't feature my works**: a switch that saves on its own (`{noFeature}` only). Turning it on while works are
 *   featured or awaiting review asks first, with their count (`FEATURED_TEXT.optOutConfirm`).
 *
 * Errors show in the card (the gateway's message and hint). While a request runs Save is off, the fields are read-only
 * and the switch ignores changes (`aria-disabled`) — never `disabled`, which would drop the focus of a keyboard user
 * who saved with Enter or switched with Space (R4-5).
 */
import { useState } from 'react';
import { Box, Button, Divider, FormControlLabel, FormHelperText, Stack, Switch, TextField, Typography } from '@mui/material';
import type { CloudArtistRequest, CloudPublishInfo } from '../shared/cloudApi';
import { BRAND } from '../ui/brand';
import { FEATURED_TEXT, artistNameProblem, homepageProblem, normalizeArtistName, normalizeHomepage } from '../shared/featured';
import { ConfirmDialog, DialogError, Section } from './components';
import { useDashEnv } from './env';
import { DASH_LABELS } from './labels';
import { errorText, useToast } from './toast';

/** The card's own words (the rest are `DASH_LABELS` and `FEATURED_TEXT`). */
export const ARTIST_CARD_TEXT = {
  save: 'Save',
  saved: 'Artist profile saved',
  homepagePlaceholder: 'https://…',
  confirmTitle: `${DASH_LABELS.noFeature}`,
  turnOn: 'Turn on',
} as const;

type Busy = 'save' | 'switch' | null;
type Problem = { message: string; hint?: string } | null;

/** What a field sends: nothing (unchanged), a text, or `null` (cleared). */
function nextValue(typed: string, stored: string | undefined, normalize: (v: string) => string | null): string | null | undefined {
  if (typed.trim() === '') return stored !== undefined ? null : undefined;
  return normalize(typed) === stored ? undefined : typed;
}

export function ArtistCard({
  publish,
  login,
  githubName,
  onSaved,
}: {
  publish: CloudPublishInfo;
  login: string;
  /** The account's GitHub name (`me.user.name`), for the placeholder once an artist name is set. */
  githubName?: string;
  /** The gateway's answer: the user's publishing info with the new `artist`. */
  onSaved(info: CloudPublishInfo): void;
}) {
  const { api } = useDashEnv();
  const { toast } = useToast();
  const artist = publish.artist ?? { shownName: login, noFeature: false };
  const d = publish.domain;
  /** What the user typed; a field not typed in shows the stored value (and follows a refresh). */
  const [edits, setEdits] = useState<{ name?: string; homepage?: string }>({});
  const [busy, setBusy] = useState<Busy>(null);
  const [saveError, setSaveError] = useState<Problem>(null);
  const [switchError, setSwitchError] = useState<Problem>(null);
  const [confirm, setConfirm] = useState(false);

  const name = edits.name ?? artist.artistName ?? '';
  const homepage = edits.homepage ?? artist.homepage ?? '';
  const nameProblem = name.trim() === '' ? null : artistNameProblem(name, BRAND.names === null ? [] : [BRAND.name]);
  const homepageProblemText = homepage.trim() === '' ? null : homepageProblem(homepage);
  const fallback = artist.artistName === undefined ? artist.shownName : ((githubName !== undefined ? normalizeArtistName(githubName) : null) ?? login);
  const body: CloudArtistRequest = {};
  const nextName = nextValue(name, artist.artistName, normalizeArtistName);
  const nextHomepage = nextValue(homepage, artist.homepage, normalizeHomepage);
  if (nextName !== undefined) body.artistName = nextName;
  if (nextHomepage !== undefined) body.homepage = nextHomepage;
  const canSave = busy === null && Object.keys(body).length > 0 && nameProblem === null && homepageProblemText === null;
  /** Works shown on the Featured page or awaiting review: the opt-out takes them off. */
  const featuredCount = publish.sites.filter((x) => x.featured).length;

  const save = async () => {
    if (!canSave) return;
    setBusy('save');
    setSaveError(null);
    setSwitchError(null);
    try {
      onSaved(await api.setArtist(body));
      setEdits({});
      toast(ARTIST_CARD_TEXT.saved, 'success');
    } catch (e) {
      setSaveError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const saveSwitch = async (on: boolean) => {
    setBusy('switch');
    setSwitchError(null);
    setSaveError(null);
    try {
      onSaved(await api.setArtist({ noFeature: on }));
    } catch (e) {
      setSwitchError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const locked = busy !== null;
  return (
    <Section title={DASH_LABELS.artistProfile} testId="artist">
      <Stack spacing={1.75} sx={{ pt: 0.5 }}>
        <TextField
          label={DASH_LABELS.artistName}
          value={name}
          placeholder={fallback}
          size="small"
          fullWidth
          onChange={(e) => !locked && setEdits((x) => ({ ...x, name: e.target.value }))}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
          }}
          error={nameProblem !== null}
          helperText={nameProblem ?? FEATURED_TEXT.artistNameHelp(d)}
          slotProps={{ inputLabel: { shrink: true }, htmlInput: { 'aria-label': DASH_LABELS.artistName, maxLength: 400, dir: 'auto', autoComplete: 'off', readOnly: locked } }}
        />
        <TextField
          label={DASH_LABELS.homepage}
          value={homepage}
          placeholder={ARTIST_CARD_TEXT.homepagePlaceholder}
          size="small"
          fullWidth
          onChange={(e) => !locked && setEdits((x) => ({ ...x, homepage: e.target.value }))}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
          }}
          error={homepageProblemText !== null}
          helperText={homepageProblemText ?? FEATURED_TEXT.homepageHelp(login, d)}
          slotProps={{ inputLabel: { shrink: true }, htmlInput: { 'aria-label': DASH_LABELS.homepage, maxLength: 400, inputMode: 'url', spellCheck: false, autoCapitalize: 'none', autoComplete: 'url', readOnly: locked } }}
        />
        <Box>
          <Button variant="contained" size="small" onClick={() => void save()} disabled={!canSave}>
            {ARTIST_CARD_TEXT.save}
          </Button>
          <DialogError error={saveError} />
        </Box>
        <Divider />
        <Box data-testid="artist-no-feature">
          <FormControlLabel
            control={
              <Switch
                checked={artist.noFeature}
                onChange={(e) => {
                  if (locked) return; // controlled: it stays as it was
                  const on = e.target.checked;
                  if (on && featuredCount > 0) setConfirm(true);
                  else void saveSwitch(on);
                }}
                slotProps={{ input: { role: 'switch', 'aria-describedby': 'artist-no-feature-help', 'aria-disabled': locked || undefined } }}
              />
            }
            label={<Typography sx={{ fontSize: 13 }}>{DASH_LABELS.noFeature}</Typography>}
            sx={{ mr: 0 }}
          />
          <FormHelperText id="artist-no-feature-help" sx={{ mx: 0, mt: 0 }}>
            {FEATURED_TEXT.noFeatureHelp(d)}
          </FormHelperText>
          <DialogError error={switchError} />
        </Box>
      </Stack>
      <ConfirmDialog open={confirm} title={ARTIST_CARD_TEXT.confirmTitle} confirmLabel={ARTIST_CARD_TEXT.turnOn} danger onClose={() => setConfirm(false)} onConfirm={() => saveSwitch(true)}>
        <Typography sx={{ fontSize: 13 }}>{FEATURED_TEXT.optOutConfirm(featuredCount, d)}</Typography>
      </ConfirmDialog>
    </Section>
  );
}
