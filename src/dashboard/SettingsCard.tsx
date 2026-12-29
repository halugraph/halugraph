/**
 * *(mobile first, spec §13.6)* The **Settings** card: the **Phone layout** choice that this browser shares with the editor
 * (`shared/phoneLayout.ts`). It is in both forms of the page, so a choice can always be taken back. **Allow zoom** (`shared/pageZoom.ts`) is below it. In the phone form the card
 * also has the way to the admin page and **Sign out**, which the top bar has no room for. A choice that changes the form keeps the
 * setting in sight, and {@link PhoneLayoutButton} leads to it where a phone shows the desktop form.
 */
import { useEffect, useId, useRef } from 'react';
import { Button, FormControl, FormControlLabel, FormHelperText, FormLabel, IconButton, Radio, RadioGroup, Stack, Switch, Tooltip } from '@mui/material';
import AdminPanel from '@mui/icons-material/AdminPanelSettingsOutlined';
import PhoneIphone from '@mui/icons-material/PhoneIphoneOutlined';
import { ALLOW_ZOOM_TEXT } from '../shared/pageZoom';
import { PHONE_LAYOUTS, PHONE_LAYOUT_TEXT, phoneForm, type PhoneLayout } from '../shared/phoneLayout';
import { Section } from './components';
import { DASH_LABELS } from './labels';
import { usePhone } from './phone/context';
import { ADMIN_PATH } from './route';

const SETTING = 'phone-layout-setting';

/** Bring the setting into sight, its chosen radio with the focus. */
function showSetting(): void {
  const setting = document.querySelector<HTMLElement>(`[data-testid="${SETTING}"]`);
  setting?.scrollIntoView?.({ block: 'center' });
  setting?.querySelector<HTMLElement>('input:checked')?.focus({ preventScroll: true });
}

/** In the top bar of the desktop form while the window looks like a phone's: **Never** must be easy to take back, as in the editor. */
export function PhoneLayoutButton() {
  const { refused } = usePhone();
  if (!refused) return null;
  return (
    <Tooltip title={PHONE_LAYOUT_TEXT.title}>
      <IconButton aria-label={PHONE_LAYOUT_TEXT.title} data-testid="phone-layout-button" onClick={showSetting} sx={{ minWidth: 44, minHeight: 44 }}>
        <PhoneIphone fontSize="small" />
      </IconButton>
    </Tooltip>
  );
}

/** `onChoose` runs at a choice: the page keeps this card in sight when its form changes. */
export function SettingsCard({ admin, onSignOut, onChoose }: { admin: boolean; onSignOut: () => void; onChoose: () => void }) {
  const { phone, choice, choose, allowZoom, setAllowZoom } = usePhone();
  const id = useId();
  const chose = useRef(false);
  useEffect(() => {
    if (!chose.current) return;
    chose.current = false;
    showSetting();
    // the phone form's own history entry goes with it, and the browser then scrolls to where that one was
    const again = () => requestAnimationFrame(showSetting);
    window.addEventListener('popstate', again, { once: true });
    const timer = setTimeout(() => window.removeEventListener('popstate', again), 500);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('popstate', again);
    };
  }, [phone]);
  return (
    <Section title={DASH_LABELS.settings} testId="settings">
      <FormControl fullWidth data-testid={SETTING}>
        <FormLabel id={id} sx={{ fontSize: 13, color: 'text.primary', '&.Mui-focused': { color: 'text.primary' } }}>
          {PHONE_LAYOUT_TEXT.title}
        </FormLabel>
        <RadioGroup
          row={!phone}
          aria-labelledby={id}
          value={choice}
          onChange={(e) => {
            onChoose();
            const next = e.target.value as PhoneLayout;
            chose.current = phoneForm(next, window) !== phone;
            choose(next);
          }}
          sx={phone ? { mx: -0.5 } : { columnGap: 1 }}
        >
          {PHONE_LAYOUTS.map((c) => (
            <FormControlLabel key={c} value={c} control={<Radio size="small" />} label={PHONE_LAYOUT_TEXT.options[c]} sx={{ mr: 0, ml: phone ? 0 : '-9px', '& .MuiFormControlLabel-label': { fontSize: phone ? 15 : 13 } }} />
          ))}
        </RadioGroup>
        <FormHelperText sx={{ mx: 0, mt: 0 }}>{PHONE_LAYOUT_TEXT.help}</FormHelperText>
      </FormControl>
      <FormControlLabel
        control={<Switch size={phone ? 'medium' : 'small'} checked={allowZoom} onChange={(e) => setAllowZoom(e.target.checked)} slotProps={{ input: { 'aria-describedby': `${id}-zoom` } }} />}
        label={ALLOW_ZOOM_TEXT.title}
        sx={{ mt: 1, mr: 0, ml: phone ? '-8px' : '-6px', '& .MuiFormControlLabel-label': { fontSize: phone ? 15 : 13 } }}
      />
      <FormHelperText id={`${id}-zoom`} sx={{ mx: 0, mt: 0 }}>
        {ALLOW_ZOOM_TEXT.help}
      </FormHelperText>
      {phone ? (
        <Stack direction="row" spacing={1} sx={{ mt: 2 }}>
          {admin ? (
            <Button variant="outlined" color="inherit" startIcon={<AdminPanel fontSize="small" />} href={ADMIN_PATH} sx={{ flex: 1, borderColor: 'divider' }}>
              Admin
            </Button>
          ) : null}
          <Button variant="outlined" color="inherit" onClick={onSignOut} sx={{ flex: 1, borderColor: 'divider' }}>
            {DASH_LABELS.signOut}
          </Button>
        </Stack>
      ) : null}
    </Section>
  );
}
