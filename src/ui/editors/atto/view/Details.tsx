/** The selected thing in words: a card in the corner of the drawing, or what is in the sheet of a phone. */
import { Box, Button, ButtonBase, IconButton, MenuItem, Select, Typography } from '@mui/material';
import CloseOutlined from '@mui/icons-material/CloseOutlined';
import { monoFont } from '../../../theme';
import type { AttoUseChoice } from '../../../../shared/atto/viewContract';
import type { Told, Way } from './tell';
import type { Opener } from './model';
import { WORDS, plural } from './words';

export interface DetailsProps {
  told: Told;
  phone: boolean;
  onGo(path: string[]): void;
  onOpen(opener: Opener): void;
  onTab(tab: NonNullable<Told['tab']>): void;
  onTree(path: string[]): void;
  onChoose(key: string, use: AttoUseChoice): void;
  onClose(): void;
}

function Ways({ label, ways, onGo }: { label: string; ways: Way[]; onGo(path: string[]): void }) {
  if (ways.length === 0) return null;
  return (
    <Box sx={{ mt: 0.5 }}>
      <Typography component="span" sx={{ fontSize: 12, color: 'text.secondary' }}>
        {label}
      </Typography>
      {ways.map((w, i) => (
        <ButtonBase key={i} onClick={() => onGo(w.path)} sx={{ display: 'block', width: '100%', textAlign: 'left', fontFamily: monoFont, fontSize: 12, px: 0.75, py: 0.375, borderRadius: 0.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', '&:hover, &:focus-visible': { bgcolor: 'action.hover' } }}>
          {w.text}
        </ButtonBase>
      ))}
    </Box>
  );
}

export function DetailsHead({ told }: { told: Told }) {
  return (
    <Box sx={{ minWidth: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 1 }}>
      <Box component="span" sx={{ fontFamily: monoFont, fontWeight: 700, fontSize: 13, overflowWrap: 'anywhere', maxHeight: 96, overflow: 'auto' }}>
        {told.title}
      </Box>
      {told.type && (
        <Box component="span" sx={{ color: 'text.secondary', fontSize: 12.5 }}>
          {told.type}
        </Box>
      )}
    </Box>
  );
}

export function DetailsBody({ told, phone, onGo, onOpen, onTab, onTree, onChoose }: DetailsProps) {
  const size = phone ? 'medium' : 'small';
  return (
    <Box sx={{ fontSize: phone ? 14 : 12.5, overflowWrap: 'anywhere', '& p': { m: 0, mt: 0.5 } }}>
      {told.change && (
        <Box component="p" sx={{ color: 'warning.main', fontWeight: 600 }}>
          {told.change}
        </Box>
      )}
      {told.errors.map((e, i) => (
        <Box key={i} sx={{ mt: 0.75, pl: 1, borderLeft: 3, borderColor: 'error.main' }}>
          <Box sx={{ color: 'error.main', fontWeight: 600 }}>{e.text}</Box>
          <p>{e.help}</p>
          <Ways label="because of" ways={e.causes} onGo={onGo} />
          <Ways label="on the way from" ways={e.trail} onGo={onGo} />
        </Box>
      ))}
      {told.needs.length > 0 && (
        <Box sx={{ mt: 0.75 }}>
          <Typography component="span" sx={{ fontSize: 12, color: 'text.secondary' }}>
            {`${told.title} needs`}
          </Typography>
          {told.needs.map((n, i) => (
            <Box key={i}>
              <p>{n.text}</p>
              {n.way.map((w, k) => (
                <ButtonBase key={k} onClick={() => onGo(w.path)} sx={{ display: 'block', textAlign: 'left', maxWidth: '100%', fontFamily: monoFont, fontSize: 11.5, color: 'text.secondary', px: 0.75, borderRadius: 0.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', '&:hover, &:focus-visible': { bgcolor: 'action.hover', color: 'text.primary' } }}>
                  {k < n.way.length - 1 ? 'through ' : ''}
                  {w.text}
                </ButtonBase>
              ))}
            </Box>
          ))}
        </Box>
      )}
      {told.lines.map((l, i) => (
        <p key={i}>{l}</p>
      ))}
      {phone && told.choice && (
        <Box sx={{ mt: 1.5, display: 'flex', alignItems: 'center', gap: 1 }}>
          <span>{WORDS.showTypes}</span>
          <Select
            size="small"
            value={told.choice.current.kind === 'any' ? '' : told.choice.current.use}
            displayEmpty
            onChange={(e) => onChoose(told.choice!.key, e.target.value === '' ? { kind: 'any' } : { kind: 'use', use: e.target.value })}
            inputProps={{ 'aria-label': WORDS.showTypes }}
          >
            <MenuItem value="">{WORDS.anyType}</MenuItem>
            {told.choice.uses.map((u) => (
              <MenuItem key={u.key} value={u.key}>
                {u.text}, {plural(u.from, 'place')}
              </MenuItem>
            ))}
          </Select>
        </Box>
      )}
      {(told.openers.length > 0 || told.tab || told.tree) && (
        <Box sx={{ mt: 1, display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
          {told.openers.map((o) => (
            <Button key={o.key} size={size} variant="outlined" onClick={() => onOpen(o)}>
              {o.open ? `Close ${o.name}` : `Open ${o.name} here`}
            </Button>
          ))}
          {told.tab && (
            <Button size={size} variant="outlined" onClick={() => onTab(told.tab!)}>
              {WORDS.openTab}
            </Button>
          )}
          {told.tree && (
            <Button size={size} onClick={() => onTree(told.tree!.path)}>
              {told.tree.shown ? WORDS.asText : WORDS.asTree}
            </Button>
          )}
        </Box>
      )}
    </Box>
  );
}

/** On a desktop: below the text, where it hides nothing; without the text a card in the corner of the drawing. */
export function DetailsCard({ floating, ...props }: DetailsProps & { floating: boolean }) {
  return (
    <Box
      role="region"
      aria-label="Selected"
      data-testid="atto-details"
      sx={(t) => ({
        overflow: 'auto', p: 1.25, pt: 0.75, flex: 'none', bgcolor: 'hlg.widget',
        ...(floating
          ? { position: 'absolute', right: 12, bottom: 12, width: 360, maxWidth: 'calc(100% - 70px)', maxHeight: '46%', border: `1px solid ${t.palette.hlg.widgetBorder}`, borderRadius: '8px', boxShadow: t.palette.mode === 'dark' ? '0 6px 20px rgba(0,0,0,.45)' : '0 6px 20px rgba(0,0,0,.12)' }
          : { maxHeight: '50%', borderTop: `1px solid ${t.palette.hlg.border}` }),
      })}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
        <DetailsHead told={props.told} />
        <IconButton size="small" aria-label="Close the details" onClick={props.onClose} sx={{ mr: -0.5 }}>
          <CloseOutlined sx={{ fontSize: 15 }} />
        </IconButton>
      </Box>
      <DetailsBody {...props} />
    </Box>
  );
}
