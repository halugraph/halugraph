---
name: hlg-web-midi
description: "Web MIDI in a halugraph app: permissions per browser, ports and hot-plug, note, CC, pitch-bend and clock messages, timed output, no stuck notes. Use when a module calls requestMIDIAccess (midi/*)."
---

# Web MIDI in a halugraph app

The node types say **what** a module does (midi/midi-in, midi/midi-out); this skill is **how** to make it
work with real devices in every browser. `process/compile.md` (its §7 and §8) and the node types win where
this skill differs; say so in `plan.md`.

## Access and permission

- Feature-detect: `'requestMIDIAccess' in navigator`. Safari has no Web MIDI: show a `hlg-message`
  ("MIDI needs Chrome, Edge or Firefox") and report it with `ctx.error`, as the node types say.
- **Every browser that has it asks first.** Chromium shows a permission prompt for any MIDI access (since
  version 124, for every user since 125; before, only for SysEx); Firefox asks the user to install a small
  "site permission" add-on. Request in `start()` after a gesture, with a sentence that says why:
  `await ctx.app.requireUserGesture({ text: 'Click to connect your MIDI devices' })` — one gesture serves
  every node that waits for it (the sound's overlay too).
- `navigator.requestMIDIAccess()` without SysEx. Ask for `{ sysex: true }` only when the action needs SysEx
  (patch dumps, device setup): it is a second, scarier prompt.
- Denied (`NotAllowedError` / `SecurityError`) or dismissed: a `hlg-message` saying how to allow MIDI in
  the address bar, never a blank control. The preview's frame allows `midi`; a published page asks on
  its own address.

## Inputs, outputs and hot-plug

```ts
// start(), after the gesture; `message` is the node's hlg-message element, `device` the action's name or ''
const access = await navigator.requestMIDIAccess();
const bound = new WeakMap<MIDIInput, () => void>();      // port object → removes its listener
const bind = (): void => {
  for (const input of access.inputs.values()) {
    // browsers keep unplugged ports listed: bind only connected ones, and each port object once
    if (input.state !== 'connected' || bound.has(input)) continue;
    if (device && !input.name?.toLowerCase().includes(device)) continue;
    bound.set(input, ctx.listen(input, 'midimessage', onMessage));
    // a listener alone does not open the port everywhere; on Windows a device can be busy elsewhere
    void input.open().catch(() => { message.textContent = `${input.name ?? 'A MIDI device'} is in use by another program`; });
  }
};
bind();
ctx.listen(access, 'statechange', (e) => {
  const port = e.port;
  if (port instanceof MIDIInput && port.state === 'disconnected') {
    bound.get(port)?.();
    bound.delete(port);
  }
  bind();                                                // a device plugged in later works without a reload
});
```

- Port names differ per operating system and driver ("Launchkey Mini MK3 MIDI 1", "LKMK3 MIDI"): match a
  name the action gives case-insensitively and partially, and fall back to all ports.
- Without the `state` check, every unplug and replug of one device adds a listener, and each note then
  arrives once more per replug.

## Messages

`event.data` is a `Uint8Array` (or `null` in TypeScript's types: check it). Each event holds one complete
message; channels are 0–15 on the wire (shown as 1–16).

| status byte | message | data |
|---|---|---|
| `0x90 \| ch` | note on (velocity 0 = **note off**) | note 0–127, velocity 0–127 |
| `0x80 \| ch` | note off | note, release velocity |
| `0xB0 \| ch` | control change | controller, value 0–127 (CC 64 = sustain pedal, ≥ 64 down) |
| `0xE0 \| ch` | pitch bend | 14 bits: `(d2 << 7) \| d1`, centre 8192 → `(v - 8192) / 8192` in −1..1 |
| `0xD0 \| ch` / `0xA0 \| ch` | channel / key aftertouch | pressure (key: note, pressure) |
| `0xC0 \| ch` | program change | program (one data byte) |
| `0xF8` `0xFA` `0xFB` `0xFC` | clock (24 per quarter note), start, continue, stop | none |
| `0xFE` | active sensing | none: ignore it |

- `const type = data[0] & 0xf0, ch = data[0] & 0x0f` for channel messages; system messages (`≥ 0xF0`) have
  no channel and can arrive between any two others.
- Tempo from clock: BPM = `60000 / (24 * interval)` with `interval` the mean time between `0xF8` messages
  in milliseconds (`event.timeStamp`), averaged over the last 24–48 ticks; the first ticks after a start
  are unsteady.
- Held notes: keep a set per channel, so a gate stays open while any key is down (midi/midi-in: last-note
  priority).

## Output on time, no stuck notes

- `output.send(bytes)` sends now; `output.send(bytes, timestamp)` sends at a `performance.now()` time.
  To play in step with sound scheduled on the audio clock (hlg-web-audio), convert:
  `const { contextTime, performanceTime } = audio.getOutputTimestamp();`
  `const at = (performanceTime ?? performance.now()) + ((audioTime - (contextTime ?? audio.currentTime)) * 1000);`
- Messages handed to `send` with a timestamp cannot be taken back (Chromium has no `MIDIOutput.clear()`):
  schedule at most about 100 ms ahead, and remember the latest timestamp you used.
- Every note on gets its note off: schedule it when you send the note on (the action's duration,
  midi/midi-out's default 250 ms), and track the notes in flight.
- In `dispose()` and when an output disappears: call `output.clear?.()` where it exists, then send CC 123
  (all notes off), CC 120 (all sound off) and a note off for each note in flight (some synths ignore
  CC 123) on every channel you used — once now and once stamped 1 ms after the latest timestamp you
  scheduled, so a note on still in the queue cannot outlive the panic.
- Values from the graph are 0..1 or 0..127 (the node types say which); clamp and round before sending:
  a byte above 127 is a status byte and corrupts the stream.

## Checking it (Step 11)

Test browsers have no MIDI devices. Grant the permission (`browser.newContext({ permissions: ['midi'] })`)
and assert the no-device state the page shows, or that the node emitted nothing; where no MIDI exists,
assert the friendly message. Never leave a check waiting for a device.
