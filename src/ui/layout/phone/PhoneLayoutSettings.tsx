/**
 * *(mobile first)* The two switches the editor shares with the dashboard: **Phone layout** (`shared/phoneLayout.ts`) and
 * **Allow zoom** (`shared/pageZoom.ts`). Here for the More screen, and as a dialog that View → Phone layout… opens in every
 * other arrangement, so nobody is stuck in one.
 */
import { useId } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControl, FormControlLabel, FormHelperText, FormLabel, IconButton, Radio, RadioGroup, Switch, Tooltip, useMediaQuery } from '@mui/material';
import PhoneIphoneOutlined from '@mui/icons-material/PhoneIphoneOutlined';
import { ALLOW_ZOOM_TEXT } from '../../../shared/pageZoom';
import { PHONE_LAYOUTS, PHONE_LAYOUT_TEXT, looksLikePhone, type PhoneLayout } from '../../../shared/phoneLayout';
import { useUi } from '../../state/ui';
import { useView } from '../../state/view';

export function PhoneLayoutSettings({ titled = true }: { /** The dialog has the title already. */ titled?: boolean }) {
  const choice = useView((s) => s.phoneLayout);
  const allowZoom = useView((s) => s.allowZoom);
  const id = useId();
  return (
    <Box>
      <FormControl fullWidth>
        {titled && (
          <FormLabel id={id} sx={{ fontSize: 14, fontWeight: 600, color: 'text.primary', '&.Mui-focused': { color: 'text.primary' } }}>
            {PHONE_LAYOUT_TEXT.title}
          </FormLabel>
        )}
        <RadioGroup row {...(titled ? { 'aria-labelledby': id } : { 'aria-label': PHONE_LAYOUT_TEXT.title })} value={choice} onChange={(e) => useView.getState().choosePhoneLayout(e.target.value as PhoneLayout)} sx={{ columnGap: 1 }}>
          {PHONE_LAYOUTS.map((c) => (
            <FormControlLabel key={c} value={c} control={<Radio size="small" />} label={PHONE_LAYOUT_TEXT.options[c]} sx={{ mr: 0, ml: '-9px' }} />
          ))}
        </RadioGroup>
        <FormHelperText sx={{ mx: 0, mt: 0 }}>{PHONE_LAYOUT_TEXT.help}</FormHelperText>
      </FormControl>
      <FormControlLabel
        control={<Switch size="small" checked={allowZoom} onChange={(e) => useView.getState().setAllowZoom(e.target.checked)} slotProps={{ input: { 'aria-describedby': `${id}-zoom` } }} />}
        label={ALLOW_ZOOM_TEXT.title}
        sx={{ mt: 1, mr: 0, ml: '-6px' }}
      />
      <FormHelperText id={`${id}-zoom`} sx={{ mx: 0, mt: 0 }}>
        {ALLOW_ZOOM_TEXT.help}
      </FormHelperText>
    </Box>
  );
}

/** View → Phone layout… (`useUi().overlay`). */
export function PhoneLayoutDialog() {
  const open = useUi((s) => s.overlay === 'phoneLayout');
  const close = useUi((s) => s.closeOverlay);
  const id = useId();
  return (
    <Dialog open={open} onClose={close} maxWidth="xs" fullWidth aria-labelledby={id}>
      <DialogTitle id={id}>{PHONE_LAYOUT_TEXT.title}</DialogTitle>
      <DialogContent>
        <PhoneLayoutSettings titled={false} />
      </DialogContent>
      <DialogActions>
        <Button variant="contained" onClick={close}>
          Done
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** In the bars of the other arrangements, where the window looks like a phone's and the choice is **Never**: their menus may not fit. */
export function PhoneLayoutButton() {
  useMediaQuery('(max-width: 767.98px)', { noSsr: true }); // looks again when the window crosses it
  const needed = useView((s) => s.phoneLayout === 'never') && looksLikePhone(window);
  if (!needed) return null;
  return (
    <Tooltip title={`${PHONE_LAYOUT_TEXT.title}…`}>
      <IconButton aria-label={PHONE_LAYOUT_TEXT.title} data-testid="phone-layout-button" onClick={() => useUi.getState().openOverlay('phoneLayout')} sx={{ minWidth: 32, minHeight: 32, flexShrink: 0 }}>
        <PhoneIphoneOutlined sx={{ fontSize: 18 }} />
      </IconButton>
    </Tooltip>
  );
}
