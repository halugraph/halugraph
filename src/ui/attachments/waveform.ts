/**
 * Mini waveforms for audio attachments (Inspector rows, viewer): the peaks of a decoded file, cached
 * per asset path — assets are content-addressed, so a path always means the same bytes.
 * Needs fetch + (webkit)AudioContext; without them (jsdom, old browsers) `useWaveform` stays null and
 * the UI shows an icon instead.
 */
import { useEffect, useState } from 'react';

/** Bars per mini waveform. */
export const WAVEFORM_BARS = 32;
/** Files above this are not decoded for a thumbnail (memory / time); they get the icon. */
export const WAVEFORM_MAX_BYTES = 25 * 1024 * 1024;

const cache = new Map<string, Promise<number[] | null>>();

/**
 * Peak amplitude (0…1, normalized to the loudest bar) of `bars` equal slices of the channel data
 * (all channels mixed by max). Empty input → all zeros.
 */
export function computePeaks(channels: readonly Float32Array[], bars: number = WAVEFORM_BARS): number[] {
  const n = Math.max(0, ...channels.map((c) => c.length));
  const out = new Array<number>(bars).fill(0);
  if (n === 0 || bars <= 0) return out;
  for (let b = 0; b < bars; b++) {
    const start = Math.floor((b * n) / bars);
    const end = Math.max(start + 1, Math.floor(((b + 1) * n) / bars));
    let peak = 0;
    // stride keeps long files cheap: ~256 samples per bar are plenty for a 40 px thumbnail
    const step = Math.max(1, Math.floor((end - start) / 256));
    for (const ch of channels) {
      for (let i = start; i < end && i < ch.length; i += step) {
        const v = Math.abs(ch[i]);
        if (v > peak) peak = v;
      }
    }
    out[b] = peak;
  }
  const max = Math.max(...out);
  return max > 0 ? out.map((v) => v / max) : out;
}

type AudioContextCtor = new () => BaseAudioContext & { close?: () => Promise<void> };

function audioContextCtor(): AudioContextCtor | null {
  const w = globalThis as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

async function decodePeaks(url: string): Promise<number[] | null> {
  const Ctor = audioContextCtor();
  if (!Ctor || typeof fetch !== 'function') return null;
  const res = await fetch(url);
  if (!res.ok) return null;
  const size = Number(res.headers.get('content-length') ?? '0');
  if (size > WAVEFORM_MAX_BYTES) return null;
  const bytes = await res.arrayBuffer();
  const ctx = new Ctor();
  try {
    const buf = await ctx.decodeAudioData(bytes);
    const channels = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));
    return computePeaks(channels);
  } finally {
    void ctx.close?.().catch(() => {});
  }
}

/** Peaks for an asset (cached per file); failures resolve null. */
export function waveformPeaks(file: string, url: string): Promise<number[] | null> {
  let p = cache.get(file);
  if (!p) {
    p = decodePeaks(url).catch(() => null);
    cache.set(file, p);
  }
  return p;
}

/** The waveform of an audio asset, or null while decoding / when it cannot be decoded. */
export function useWaveform(file: string, url: string, enabled = true): number[] | null {
  const [peaks, setPeaks] = useState<{ file: string; peaks: number[] | null } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void waveformPeaks(file, url).then((p) => {
      if (live) setPeaks({ file, peaks: p });
    });
    return () => {
      live = false;
    };
  }, [file, url, enabled]);
  return peaks && peaks.file === file ? peaks.peaks : null;
}

/** Test helper. */
export function clearWaveformCacheForTests(): void {
  cache.clear();
}
