/**
 * "Take photo" (spec §12): a live webcam preview, a shutter button (Space / Enter), a review with
 * "Retake", and "Attach" — a JPEG attached to the node (a reference unless the node type embeds images).
 * Several cameras → a switch button. The camera is released when the dialog closes or the photo is taken.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, TextField, Tooltip } from '@mui/material';
import CameraswitchIcon from '@mui/icons-material/Cameraswitch';
import PhotoCameraOutlinedIcon from '@mui/icons-material/PhotoCameraOutlined';
import ReplayIcon from '@mui/icons-material/Replay';
import { attachFiles } from '../../state/attachments';
import { captureFileName, getUserMedia, mediaErrorMessage, stopStream } from './captureState';

type Phase = 'starting' | 'live' | 'review' | 'saving' | 'error';

/** JPEG quality of photos. */
const JPEG_QUALITY = 0.9;

export interface PhotoDialogProps {
  graph: string;
  nodeId: string;
  onClose(): void;
}

/** The webcam dialog (mounted while open). */
export function PhotoDialog({ graph, nodeId, onClose }: PhotoDialogProps) {
  const [phase, setPhase] = useState<Phase>('starting');
  const [error, setError] = useState('');
  const [photo, setPhoto] = useState<{ blob: Blob; url: string } | null>(null);
  const [name, setName] = useState('photo');
  const [description, setDescription] = useState('');
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [camera, setCamera] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const titleId = useId();

  // Live preview (re-started for "Retake", "Try again" and a camera switch).
  useEffect(() => {
    if (photo) return;
    let disposed = false;
    setPhase('starting');
    void (async () => {
      let stream: MediaStream;
      try {
        stream = await getUserMedia({ video: camera ? { deviceId: { exact: camera } } : { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      } catch (e) {
        if (disposed) return;
        setError(mediaErrorMessage(e, 'camera'));
        setPhase('error');
        return;
      }
      if (disposed) {
        stopStream(stream);
        return;
      }
      streamRef.current = stream;
      const v = videoRef.current;
      if (v) {
        v.srcObject = stream;
        await v.play().catch(() => {});
      }
      if (disposed) return;
      setPhase('live');
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (!disposed) setCameras(devices.filter((d) => d.kind === 'videoinput'));
      } catch {
        // no device list: no switch button
      }
    })();
    return () => {
      disposed = true;
      stopStream(streamRef.current);
      streamRef.current = null;
    };
  }, [attempt, camera, photo]);

  useEffect(() => {
    if (!photo) return;
    return () => URL.revokeObjectURL(photo.url);
  }, [photo]);

  const shoot = () => {
    const v = videoRef.current;
    if (!v || phase !== 'live' || !v.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    canvas.getContext('2d')?.drawImage(v, 0, 0);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        stopStream(streamRef.current);
        streamRef.current = null;
        setPhoto({ blob, url: URL.createObjectURL(blob) });
        setPhase('review');
      },
      'image/jpeg',
      JPEG_QUALITY,
    );
  };

  const retake = () => {
    setPhoto(null);
    setAttempt((n) => n + 1);
  };

  const switchCamera = () => {
    if (cameras.length < 2) return;
    const i = cameras.findIndex((c) => c.deviceId === camera);
    setCamera(cameras[(i + 1) % cameras.length].deviceId);
  };

  const attach = async () => {
    if (!photo) return;
    setPhase('saving');
    const file = new File([photo.blob], captureFileName(name, 'photo', 'jpg'), { type: 'image/jpeg' });
    const added = await attachFiles(graph, nodeId, [file], description.trim() ? { description: description.trim() } : {});
    if (added.length > 0) onClose();
    else setPhase('review');
  };

  const live = phase === 'starting' || phase === 'live';

  return (
    <Dialog
      open
      maxWidth="sm"
      fullWidth
      aria-labelledby={titleId}
      data-testid="photo-capture"
      data-phase={phase}
      onClose={(_e, reason) => {
        if (reason === 'backdropClick' && (phase === 'review' || phase === 'saving')) return;
        if (phase !== 'saving') onClose();
      }}
      slotProps={{ transition: { timeout: { enter: 120, exit: 80 } } }}
    >
      <DialogTitle id={titleId} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <PhotoCameraOutlinedIcon sx={{ fontSize: 20, color: 'text.secondary' }} />
        Take photo
        <Box component="span" sx={{ ml: 'auto', fontSize: 12, fontWeight: 400, color: 'text.secondary' }}>
          for <code>{nodeId}</code>
        </Box>
      </DialogTitle>
      <DialogContent>
        {phase === 'error' && <Alert severity="error">{error}</Alert>}
        {phase !== 'error' && (
          <Box
            sx={{
              position: 'relative',
              width: '100%',
              aspectRatio: '16 / 9',
              bgcolor: '#000',
              borderRadius: 1,
              overflow: 'hidden',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Box
              component="video"
              ref={videoRef}
              muted
              playsInline
              aria-label="Camera preview"
              data-testid="camera-preview"
              sx={{ width: '100%', height: '100%', objectFit: 'contain', display: live ? 'block' : 'none' }}
            />
            {photo && <Box component="img" src={photo.url} alt="The photo" data-testid="photo-preview" sx={{ width: '100%', height: '100%', objectFit: 'contain' }} />}
            {phase === 'starting' && <CircularProgress size={28} aria-label="Starting the camera" sx={{ position: 'absolute', color: '#fff' }} />}
            {phase === 'live' && cameras.length > 1 && (
              <Tooltip title="Switch camera">
                <IconButton aria-label="Switch camera" onClick={switchCamera} sx={{ position: 'absolute', top: 8, right: 8, color: '#fff', bgcolor: 'rgba(0,0,0,0.45)', '&:hover': { bgcolor: 'rgba(0,0,0,0.65)' } }}>
                  <CameraswitchIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            )}
          </Box>
        )}
        {(phase === 'review' || phase === 'saving') && (
          <Box sx={{ mt: 1.5, display: 'grid', gap: 1.5 }}>
            <TextField
              label="Name"
              size="small"
              value={name}
              onChange={(e) => setName(e.target.value)}
              helperText={`Saved as ${captureFileName(name, 'photo', 'jpg')}`}
              slotProps={{ htmlInput: { 'data-native-undo': 'true', spellCheck: false } }}
            />
            <TextField
              label="What does it show? (optional)"
              size="small"
              multiline
              minRows={2}
              maxRows={6}
              autoFocus
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="e.g. The colours of the poster — use them for the whole app"
              slotProps={{ htmlInput: { 'data-native-undo': 'true' } }}
            />
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        {phase === 'error' ? (
          <>
            <Button color="inherit" onClick={onClose}>
              Close
            </Button>
            <Button variant="contained" startIcon={<ReplayIcon />} onClick={retake}>
              Try again
            </Button>
          </>
        ) : live ? (
          <>
            <Button color="inherit" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="contained" startIcon={<PhotoCameraOutlinedIcon />} disabled={phase !== 'live'} autoFocus onClick={shoot}>
              Take photo
            </Button>
          </>
        ) : (
          <>
            <Button color="inherit" onClick={onClose} disabled={phase === 'saving'}>
              Discard
            </Button>
            <Button color="inherit" startIcon={<ReplayIcon />} onClick={retake} disabled={phase === 'saving'}>
              Retake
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
