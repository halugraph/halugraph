/**
 * "Record audio" (spec §12): records the microphone with MediaRecorder (WebM/Opus where supported) while
 * a live level meter scrolls, stops by itself after MAX_RECORDING_SECONDS, then lets the artist listen,
 * name and describe the take (the agent cannot hear — the description is what it reads) and attach it
 * to the node. Nothing is uploaded until "Attach"; cancelling or closing releases the microphone.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, TextField, Typography } from '@mui/material';
import { alpha, keyframes } from '@mui/material/styles';
import MicIcon from '@mui/icons-material/Mic';
import ReplayIcon from '@mui/icons-material/Replay';
import StopIcon from '@mui/icons-material/Stop';
import { attachFiles } from '../../state/attachments';
import { formatClock, formatDuration } from '../model';
import { stopAudio } from '../../editors/graph/audioPlayback';
import { useExclusiveMedia } from '../exclusiveMedia';
import { captureFileName, extensionForMime, getUserMedia, levelOf, mediaErrorMessage, pickRecorderMime, stopStream } from './captureState';

/** Recordings stop by themselves after this long (keeps files and git history small). */
export const MAX_RECORDING_SECONDS = 5 * 60;
/** Level history bars in the meter. */
const METER_BARS = 48;
/** Meter / timer refresh interval (ms) — the audio thread keeps running between repaints. */
const METER_INTERVAL_MS = 50;

type Phase = 'starting' | 'recording' | 'review' | 'saving' | 'error';

interface Take {
  blob: Blob;
  url: string;
  mime: string;
  seconds: number;
}

const pulse = keyframes`
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
`;

type AudioContextCtor = new () => AudioContext;

function audioContextCtor(): AudioContextCtor | null {
  const w = globalThis as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

export interface AudioRecorderDialogProps {
  graph: string;
  nodeId: string;
  onClose(): void;
}

/** The recorder dialog (mounted while open). */
export function AudioRecorderDialog({ graph, nodeId, onClose }: AudioRecorderDialogProps) {
  const [phase, setPhase] = useState<Phase>('starting');
  const [error, setError] = useState('');
  const [levels, setLevels] = useState<number[]>(() => new Array<number>(METER_BARS).fill(0));
  const [elapsed, setElapsed] = useState(0);
  const [take, setTake] = useState<Take | null>(null);
  const [name, setName] = useState('recording');
  const [description, setDescription] = useState('');
  const [attempt, setAttempt] = useState(0);
  const stopRef = useRef<() => void>(() => {});
  const media = useExclusiveMedia();
  const titleId = useId();

  // One recording per attempt: start, meter, stop → review. Cleanup releases everything.
  useEffect(() => {
    let disposed = false;
    let stream: MediaStream | null = null;
    let recorder: MediaRecorder | null = null;
    let ctx: AudioContext | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    setPhase('starting');
    setElapsed(0);
    setLevels(new Array<number>(METER_BARS).fill(0));

    void (async () => {
      try {
        stream = await getUserMedia({ audio: true });
      } catch (e) {
        if (disposed) return;
        setError(mediaErrorMessage(e, 'microphone'));
        setPhase('error');
        return;
      }
      if (disposed) {
        stopStream(stream);
        return;
      }
      const Rec = (globalThis as unknown as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
      if (!Rec) {
        stopStream(stream);
        setError(mediaErrorMessage(Object.assign(new Error(''), { name: 'Unsupported' }), 'microphone'));
        setPhase('error');
        return;
      }
      const mime = pickRecorderMime((m) => typeof Rec.isTypeSupported === 'function' && Rec.isTypeSupported(m));
      try {
        recorder = new Rec(stream, mime ? { mimeType: mime } : undefined);
      } catch (e) {
        stopStream(stream);
        setError(mediaErrorMessage(e, 'microphone'));
        setPhase('error');
        return;
      }
      const chunks: Blob[] = [];
      const started = performance.now();
      let seconds = 0;
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };
      const rec = recorder;
      rec.onstop = () => {
        if (timer) clearInterval(timer);
        stopStream(stream);
        void ctx?.close().catch(() => {});
        if (disposed) return;
        const type = rec.mimeType || mime || 'audio/webm';
        const blob = new Blob(chunks, { type });
        setTake({ blob, url: URL.createObjectURL(blob), mime: type, seconds });
        setPhase('review');
      };
      stopRef.current = () => {
        if (rec.state !== 'inactive') rec.stop();
      };
      // Level meter (optional: without Web Audio the timer still runs).
      let analyser: AnalyserNode | null = null;
      const Ctx = audioContextCtor();
      if (Ctx) {
        try {
          ctx = new Ctx();
          analyser = ctx.createAnalyser();
          analyser.fftSize = 1024;
          ctx.createMediaStreamSource(stream).connect(analyser);
        } catch {
          analyser = null;
        }
      }
      const samples = new Float32Array(analyser?.fftSize ?? 0);
      // one sound at a time — and a playing attachment would bleed into the microphone
      stopAudio();
      rec.start(250);
      setPhase('recording');
      timer = setInterval(() => {
        seconds = (performance.now() - started) / 1000;
        setElapsed(seconds);
        if (analyser) {
          analyser.getFloatTimeDomainData(samples);
          const level = levelOf(samples);
          setLevels((prev) => [...prev.slice(1), level]);
        }
        if (seconds >= MAX_RECORDING_SECONDS && rec.state === 'recording') rec.stop();
      }, METER_INTERVAL_MS);
    })();

    return () => {
      disposed = true;
      stopRef.current = () => {};
      if (timer) clearInterval(timer);
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // already stopped
        }
      }
      stopStream(stream);
      void ctx?.close().catch(() => {});
    };
  }, [attempt]);

  // The preview URL lives as long as its take.
  useEffect(() => {
    if (!take) return;
    return () => URL.revokeObjectURL(take.url);
  }, [take]);

  const again = () => {
    setTake(null);
    setAttempt((n) => n + 1);
  };

  const attach = async () => {
    if (!take) return;
    setPhase('saving');
    const file = new File([take.blob], captureFileName(name, 'recording', extensionForMime(take.mime)), { type: take.mime });
    const added = await attachFiles(graph, nodeId, [file], description.trim() ? { description: description.trim() } : {});
    if (added.length > 0) onClose();
    else setPhase('review'); // the error was notified; keep the take
  };

  const recording = phase === 'recording';
  const peak = levels[levels.length - 1] ?? 0;

  return (
    <Dialog
      open
      maxWidth="xs"
      fullWidth
      aria-labelledby={titleId}
      data-testid="audio-recorder"
      data-phase={phase}
      onClose={(_e, reason) => {
        // a stray click next to the dialog must not throw a take away
        if (reason === 'backdropClick' && (phase === 'recording' || phase === 'review' || phase === 'saving')) return;
        if (phase !== 'saving') onClose();
      }}
      slotProps={{ transition: { timeout: { enter: 120, exit: 80 } } }}
    >
      <DialogTitle id={titleId} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <MicIcon sx={{ fontSize: 20, color: recording ? 'error.main' : 'text.secondary' }} />
        Record audio
        <Box component="span" sx={{ ml: 'auto', fontSize: 12, fontWeight: 400, color: 'text.secondary' }}>
          for <code>{nodeId}</code>
        </Box>
      </DialogTitle>
      <DialogContent>
        {phase === 'error' && <Alert severity="error">{error}</Alert>}
        {(phase === 'starting' || phase === 'recording') && (
          <Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
              <Box
                aria-hidden
                sx={{
                  width: 10,
                  height: 10,
                  borderRadius: '50%',
                  bgcolor: recording ? 'error.main' : 'text.disabled',
                  animation: recording ? `${pulse} 1.2s ease-in-out infinite` : 'none',
                  '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
                }}
              />
              <Typography variant="body2" sx={{ fontWeight: 600 }} role="status" aria-live="polite">
                {recording ? 'Recording…' : 'Waiting for the microphone…'}
              </Typography>
              <Typography variant="body2" sx={{ ml: 'auto', fontVariantNumeric: 'tabular-nums', color: 'text.secondary' }} data-testid="recording-time">
                {formatClock(elapsed)} / {formatClock(MAX_RECORDING_SECONDS)}
              </Typography>
            </Box>
            <Box
              role="meter"
              aria-label="Input level"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(peak * 100)}
              data-testid="level-meter"
              sx={(t) => ({
                height: 56,
                display: 'flex',
                alignItems: 'center',
                gap: '2px',
                px: 1,
                borderRadius: 1,
                bgcolor: alpha(t.palette.text.primary, 0.04),
                border: `1px solid ${t.palette.hlg.border}`,
              })}
            >
              {levels.map((l, i) => (
                <Box
                  key={i}
                  sx={(t) => ({
                    flex: 1,
                    minWidth: 2,
                    height: l < 0.02 ? '2px' : `${Math.max(6, l * 100)}%`,
                    borderRadius: 1,
                    bgcolor: l < 0.02 ? t.palette.action.disabled : l > 0.85 ? t.palette.error.main : l > 0.6 ? t.palette.warning.main : t.palette.success.main,
                    transition: 'height 60ms linear',
                  })}
                />
              ))}
            </Box>
            <Typography variant="caption" component="div" sx={{ color: 'text.secondary', mt: 0.75 }}>
              Recording stops by itself after {MAX_RECORDING_SECONDS / 60} minutes.
            </Typography>
          </Box>
        )}
        {(phase === 'review' || phase === 'saving') && take && (
          <Box>
            <Box component="audio" ref={media.ref} onPlay={media.onPlay} controls src={take.url} data-testid="take-preview" sx={{ width: '100%', mb: 1.5 }} />
            <TextField
              label="Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              fullWidth
              size="small"
              helperText={`Saved as ${captureFileName(name, 'recording', extensionForMime(take.mime))} · ${formatDuration(take.seconds)}`}
              slotProps={{ htmlInput: { 'data-native-undo': 'true', spellCheck: false } }}
              sx={{ mb: 1.5 }}
            />
            <TextField
              label="What is it? (the agent reads this — it cannot hear)"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              fullWidth
              multiline
              minRows={2}
              maxRows={6}
              size="small"
              autoFocus
              placeholder="e.g. A soft kick with a long tail — the beat should feel like this"
              slotProps={{ htmlInput: { 'data-native-undo': 'true' } }}
            />
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        {phase === 'error' && (
          <>
            <Button color="inherit" onClick={onClose}>
              Close
            </Button>
            <Button variant="contained" startIcon={<ReplayIcon />} onClick={again}>
              Try again
            </Button>
          </>
        )}
        {(phase === 'starting' || phase === 'recording') && (
          <>
            <Button color="inherit" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="contained" color="error" startIcon={<StopIcon />} disabled={!recording} autoFocus onClick={() => stopRef.current()}>
              Stop
            </Button>
          </>
        )}
        {(phase === 'review' || phase === 'saving') && (
          <>
            <Button color="inherit" onClick={onClose} disabled={phase === 'saving'}>
              Discard
            </Button>
            <Button color="inherit" startIcon={<ReplayIcon />} onClick={again} disabled={phase === 'saving'}>
              Record again
            </Button>
            <Button variant="contained" onClick={() => void attach()} disabled={phase === 'saving'}>
              {phase === 'saving' ? 'Attaching…' : 'Attach'}
            </Button>
          </>
        )}
      </DialogActions>
    </Dialog>
  );
}
