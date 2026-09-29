/**
 * Form fields of the node type editor's "Appearance" section: color (swatches + hex + system
 * picker), icon (name with live preview and a searchable list) and category (existing categories
 * or a new one).
 */
import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import { Autocomplete, Box, IconButton, InputAdornment, TextField, Tooltip, Typography, createFilterOptions } from '@mui/material';
import { alpha } from '@mui/material/styles';
import CloseIcon from '@mui/icons-material/Close';
import ColorizeOutlined from '@mui/icons-material/ColorizeOutlined';
import CheckIcon from '@mui/icons-material/Check';
import { useBeforeSave } from '../../state/useBeforeSave';
import { monoFont } from '../../theme';
import { COLOR_PALETTE, cssColorToHex, normalizeColorInput, readableTextOn } from './model';
import { ICON_NAMES, IconByName, canonicalIconName, isKnownIcon } from './nodeIcons';

const inputSx = { '& input': { fontSize: 13 } };

// ---------------------------------------------------------------------------
// Color
// ---------------------------------------------------------------------------

export interface ColorFieldProps {
  /** Current color (undefined = default). */
  value: string | undefined;
  /** Color shown when unset (e.g. the category color). */
  fallback: string;
  onChange(value: string): void;
}

/** `#rrggbb` for the native color input (it only understands that form). */
function toNativeHex(color: string): string {
  return cssColorToHex(color) ?? '#7e57c2';
}

/** Swatch palette + hex input (committed on Enter / blur / before a Save) + the system color picker. */
export function ColorField({ value, fallback, onChange }: ColorFieldProps) {
  const [draft, setDraft] = useState(value ?? '');
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  useEffect(() => {
    setDraft(value ?? '');
    setError(null);
  }, [value]);

  const commit = () => {
    const res = normalizeColorInput(draft);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setError(null);
    setDraft(res.value);
    if (res.value !== (value ?? '')) onChange(res.value);
  };
  // Save / Compile (Ctrl+S works while typing) apply a typed color first.
  useBeforeSave(commit, draft !== (value ?? ''));
  const current = value?.toLowerCase();
  const shown = value || fallback;

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      <TextField
        id={`${id}-hex`}
        label="Color"
        value={draft}
        placeholder="Default"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e: KeyboardEvent) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            setDraft(value ?? '');
            setError(null);
          }
        }}
        error={!!error}
        helperText={error ?? (value ? undefined : 'Unset — the category color is used')}
        sx={{ ...inputSx, maxWidth: 260, '& input': { fontFamily: monoFont, fontSize: 12.5 } }}
        slotProps={{
          inputLabel: { shrink: true },
          input: {
            startAdornment: (
              <InputAdornment position="start">
                <Box
                  aria-hidden
                  sx={(t) => ({ width: 16, height: 16, borderRadius: 0.5, bgcolor: shown, border: `1px solid ${alpha(t.palette.text.primary, 0.2)}` })}
                />
              </InputAdornment>
            ),
            endAdornment: value ? (
              <InputAdornment position="end">
                <IconButton aria-label="Reset color to default" edge="end" onClick={() => onChange('')} sx={{ p: 0.25 }}>
                  <CloseIcon sx={{ fontSize: 15 }} />
                </IconButton>
              </InputAdornment>
            ) : undefined,
          },
        }}
      />
      <Box role="group" aria-label="Color swatches" sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, alignItems: 'center' }}>
        {COLOR_PALETTE.map((c) => {
          const selected = current === c.value;
          return (
            <Tooltip key={c.value} title={`${c.label} ${c.value}`} enterDelay={300}>
              <Box
                component="button"
                type="button"
                aria-label={`${c.label} ${c.value}`}
                aria-pressed={selected}
                onClick={() => onChange(c.value)}
                sx={(t) => ({
                  width: 22,
                  height: 22,
                  p: 0,
                  borderRadius: '50%',
                  cursor: 'pointer',
                  bgcolor: c.value,
                  border: `1px solid ${alpha(t.palette.text.primary, 0.18)}`,
                  outline: selected ? `2px solid ${t.palette.text.primary}` : 'none',
                  outlineOffset: 2,
                  display: 'grid',
                  placeItems: 'center',
                  color: readableTextOn(c.value),
                  transition: 'transform 0.1s',
                  '&:hover': { transform: 'scale(1.12)' },
                  '&:focus-visible': { outline: `2px solid ${t.palette.primary.main}`, outlineOffset: 2 },
                })}
              >
                {selected && <CheckIcon sx={{ fontSize: 14 }} />}
              </Box>
            </Tooltip>
          );
        })}
        <Tooltip title="Pick any color…" enterDelay={300}>
          <Box
            component="label"
            htmlFor={`${id}-native`}
            sx={(t) => ({
              position: 'relative',
              width: 22,
              height: 22,
              borderRadius: '50%',
              cursor: 'pointer',
              display: 'grid',
              placeItems: 'center',
              border: `1px dashed ${alpha(t.palette.text.primary, 0.4)}`,
              color: 'text.secondary',
              '&:hover': { color: 'text.primary', borderColor: t.palette.text.primary },
              '&:focus-within': { outline: `2px solid ${t.palette.primary.main}`, outlineOffset: 2 },
            })}
          >
            <ColorizeOutlined sx={{ fontSize: 13 }} />
            <Box
              component="input"
              id={`${id}-native`}
              type="color"
              aria-label="Pick a custom color"
              value={toNativeHex(shown)}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value.toLowerCase())}
              sx={{ position: 'absolute', inset: 0, opacity: 0, width: '100%', height: '100%', cursor: 'pointer', p: 0, border: 0 }}
            />
          </Box>
        </Tooltip>
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Icon
// ---------------------------------------------------------------------------

const iconFilter = createFilterOptions<string>({ limit: 80, stringify: (s) => `${s} ${s.replace(/_/g, ' ')}` });

export interface IconFieldProps {
  value: string | undefined;
  onChange(value: string): void;
}

/** Icon name with a preview; suggestions from the known icons, any name allowed. */
export function IconField({ value, onChange }: IconFieldProps) {
  const text = value ?? '';
  const known = text.trim() === '' || isKnownIcon(text);
  return (
    <Autocomplete<string, false, false, true>
      freeSolo
      options={ICON_NAMES as string[]}
      filterOptions={iconFilter}
      value={null}
      inputValue={text}
      onInputChange={(_, v) => onChange(v)}
      onBlur={() => {
        const canon = canonicalIconName(text);
        if (canon !== text && isKnownIcon(canon)) onChange(canon);
      }}
      renderOption={(props, option) => {
        const { key, ...rest } = props;
        return (
          <Box component="li" key={key} {...rest} sx={{ display: 'flex', gap: 1.25, alignItems: 'center', fontSize: 12.5 }}>
            <IconByName name={option} sx={{ fontSize: 18, color: 'text.secondary' }} />
            <Box component="span" sx={{ fontFamily: monoFont, fontSize: 12 }}>
              {option}
            </Box>
          </Box>
        );
      }}
      renderInput={(params) => (
        <TextField
          {...params}
          label="Icon"
          placeholder="e.g. graphic_eq"
          helperText={known ? 'A Material icon name' : 'Unknown icon — the name is kept, a default icon is shown'}
          sx={{ ...inputSx, '& input': { fontFamily: monoFont, fontSize: 12.5 } }}
          slotProps={{
            ...params.slotProps,
            inputLabel: { ...params.slotProps.inputLabel, shrink: true },
            input: {
              ...params.slotProps.input,
              startAdornment: (
                <InputAdornment position="start" sx={{ ml: 0.5 }}>
                  <IconByName name={text} sx={{ fontSize: 18, color: known ? 'text.primary' : 'text.disabled' }} />
                </InputAdornment>
              ),
            },
          }}
        />
      )}
      slotProps={{ listbox: { sx: { maxHeight: 320 } } }}
    />
  );
}

// ---------------------------------------------------------------------------
// Category
// ---------------------------------------------------------------------------

export interface CategoryFieldProps {
  value: string | undefined;
  /** Category used when unset (from the folder). */
  fallback: string;
  options: string[];
  onChange(value: string): void;
}

/** Category: pick an existing one or type a new one; empty = the folder's default. */
export function CategoryField({ value, fallback, options, onChange }: CategoryFieldProps) {
  return (
    <Autocomplete<string, false, false, true>
      freeSolo
      options={options}
      value={null}
      inputValue={value ?? ''}
      onInputChange={(_, v) => onChange(v)}
      renderInput={(params) => (
        <TextField
          {...params}
          label="Category"
          placeholder={`${fallback} (from the folder)`}
          helperText="Groups the node in the Library"
          sx={inputSx}
          slotProps={{ ...params.slotProps, inputLabel: { ...params.slotProps.inputLabel, shrink: true } }}
        />
      )}
      renderOption={(props, option) => {
        const { key, ...rest } = props;
        return (
          <Box component="li" key={key} {...rest} sx={{ fontSize: 12.5 }}>
            <Typography variant="body2" component="span">
              {option}
            </Typography>
          </Box>
        );
      }}
    />
  );
}
