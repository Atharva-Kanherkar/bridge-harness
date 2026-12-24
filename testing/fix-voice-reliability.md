# fix-voice-reliability: Test contract

Dictation must not lose speech because something was slow, interrupted or restarted.
This supersedes `fix-voice-flow-polish.md` where they disagree: recognized words are now
kept after a failure, and a backlog no longer cancels a take.

## Functional Behavior

### Delivery
- D1. Start, append, stop and cancel use connections no other request uses. A busy app cannot delay or refuse audio.
- D2. Audio that waits (slow engine, slow request, frozen window, slow model load) is held for the whole take, never cancelled for being late.
- D3. Waiting audio is sent in order, joined into pieces of at most 1 second.

### Ending a take
- E1. A take finishes, with a notice, at 2 minutes of audio. It never reaches the engine's 130 s or the 4 MiB failure limit.
- E2. When a take fails after words were recognized, those words go into the draft and the error says so. Escape, a changed draft and another chat still insert nothing.
- E3. If the microphone disconnects or is interrupted after audio was captured, the take finishes with that audio.
- E4. A failed or slow microphone release loses at most the last frame, never the take.
- E5. Losing window focus while holding, a covered window, and controls leaving the screen finish the take and release the microphone.
- E6. A release before the microphone opened, and a microphone that sent nothing, are explained instead of silently ignored.

### Time limits
- T1. Waiting for microphone permission does not use up the model's load time.
- T2. Each inner limit is shorter than the one around it: helper, service, window.
- T3. Model load does not count against the take. Local and cloud takes end after 60 s without audio or 10 minutes in total, always with an error event.
- T4. A final transcript is delivered even if it arrives after the take's deadline.

### Local engine
- L1. If the engine crashes or hangs, it is restarted once and the captured audio replayed. A second failure reports an error.
- L2. Cancelling between chunks keeps the loaded model; cancelling during inference still kills it.
- L3. A partial transcript cut inside a character is shown without it instead of failing the take.
- L4. Helper error codes are logged. No audio or transcript is ever logged.
- L5. A stalled download fails after 60 s without data, and a failed download leaves no partial file.

### Cloud
- C1. A closed or lost connection reports the provider and reason.
- C2. Finishing waits up to 15 s for the last words. An unfinished transcript is reported as such, not presented as complete.
- C3. One upload that fails on the network, a 429 or a 5xx is retried once. A 4xx is not.
- C4. A new take waits briefly for the previous one to release.

### Audio
- A1. Sound above 8 kHz does not fold into the speech band when downsampling. Output is the same for any buffer split.

### Settings
- S1. If voice settings cannot be read at launch, they are read again, so a cloud user is not left on local.

## Unit Tests
- `voiceDictation.test.ts`: D2, D3, E1 to E4, E6, T1.
- `voiceCapture.test.ts`: E3 (interrupted context, muted track), A1.
- `useVoiceDictation.test.tsx`, `ComposerPill.test.tsx`: E5.
- `useVoiceConfig.test.tsx`: S1.
- `voice/local/tests.rs`: L1, T3, T4.
- `voice/sherpa.rs`: L2, L3, L5.
- `voice/cloud.rs`: C1, C2, C3, T3.
- `daemon_host.rs`: D1.

## Integration / Functional Tests
- Full Frontend, Rust (Linux) and Rust (macOS) jobs on GitHub Actions.

## Smoke Tests
- The installed helper and model transcribe the same synthetic speech in 80 ms and 1 s pieces.

## E2E Tests
- The real controller, driven by simulated stalls, on `main` and on this branch.
- A real microphone in the packaged app needs a person; report it as not run.

## Manual / cURL Tests
- Dictate while the app is refreshing usage and Git state. Cover the window mid-take. Unplug a headset mid-take.
