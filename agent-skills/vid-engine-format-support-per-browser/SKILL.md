---
name: vid-engine-format-support-per-browser
description: MUST load before diagnosing any exact-video-engine.js playback or decode failure — especially a clip that plays on desktop but fails on iPhone with a mid-playback "Decoder failure" — or any question about which codecs each backend (WebCodecs vs native <video>) can decode. Answer from the tested matrix here, not from code inspection.
---

# Decode support by backend

The engine has two backends behind one interface: `VideoEngine` (WebCodecs —
demuxes with mp4box, decodes every frame itself) and `NativeVideoEngine`
(`<video>` element — the browser decodes and presents). `createBestEngine()`
picks per clip. This skill records which real-world video formats each backend
can actually decode (tested 2026-07; the container rows through engine v2.1.0).

## Frame-exactness is decided by the index, not the decoder

Container indexing is codec-agnostic and separate from decoding:

- **mp4box indexes ISO-BMFF only** (MP4/M4V/MOV). It reads the sample table
  without touching encoded pixels, so 10-bit HEVC, Dolby Vision, and any other
  exotic codec parse fine. The index is handed to **whichever** backend plays,
  so the native engine stays frame-exact for any indexed clip.
- **Fragmented MP4** (`mvex`/`moof`, the DASH/CMAF shape) is indexed by feeding
  the whole file through mp4box so every fragment's samples land in the table —
  a full-file read with the same deadline/byte budget and progress reporting as
  the WebM scan, but a complete index (sample table included), so fragmented
  clips play through WebCodecs like classic ones.
- **WebM/Matroska** has a built-in indexer that (since v2.1.0) builds a FULL
  decode table — byte ranges and keyframe flags, not just timestamps — plus a
  decoderConfig from the track's CodecID/CodecPrivate, for H.264, HEVC, VP8, VP9
  and AV1. So WebM and MKV now reach the WebCodecs backend. A CodecID we cannot
  configure honestly yields no decoderConfig and keeps the frame-exact `<video>`
  tier, which Matroska always has — unlike AVI. Matroska stores H.264/HEVC
  length-prefixed with the parameter sets in CodecPrivate, so there is no Annex B
  conversion on this path.
- **Ogg/Theora** still indexes to timestamps only, so it never gets the WebCodecs
  backend — only frame-exact `<video>` playback. Nothing is lost: no browser's
  WebCodecs decodes Theora either.
- No index at all → the clip is REFUSED with a clear error ("index or refuse",
  see the README). There is no approximate mode: `declaredFrameRate` /
  `allowApproximate` no longer exist, and every engine `createBestEngine`
  returns has `frameIndexIsExact` true. An indexing pass that blows its budget
  refuses too; the IndexedDB index cache (`src/index-cache.js`) makes a
  finished full-file pass a once-per-clip cost.

So "can this backend decode it" (below) never affects whether frame numbers
are trustworthy — only which pixels-producing path is available.

## WebCodecs support is per-browser-engine, and the API lies

`VideoDecoder` capability differs by **browser engine**, not device: Chromium
(desktop Chrome/Edge) is the most complete, with software fallbacks; WebKit
(ALL iOS browsers, including Chrome-on-iOS, plus desktop Safari) is younger
and has holes its own feature detection does not report.

The dangerous class is the **dishonest yes**: WebKit answers
`isConfigSupported()` = true for a format whose hardware exists (it's the
iPhone's own camera format), decodes the first keyframe, then the decoder
dies once sustained decoding starts. `VideoEngine.load()` validates support
via `isConfigSupported` plus a decode of frame 0 — both pass — so
`createBestEngine`'s load-time fallback never fires, and the user gets a
hard mid-playback error. An **honest no** (rejection at load) is always safe:
`createBestEngine` silently swaps to the native engine.

## Two distinct iOS "Decoder failure" classes — don't conflate them

WebKit reports the same *"Decoder failure"* string for two different problems:

1. **Decoded-frame memory pressure** (any codec, big resolutions): iOS decodes
   into a bounded pool of surfaces, and an engine holding hundreds of
   megabytes of decoded frames exhausts it. This is why the frame cache is
   budgeted in BYTES, not frames (v1.6.0; see README "the ceiling is bytes").
   Fixed for reasonable clips since then; symptom before the fix was
   big-clips-only failure a second or two into playback.
2. **10-bit HEVC on WebKit** (this skill's matrix): still fails at v1.6.1,
   byte budget notwithstanding, on a 13-second 1080p clip whose 8-bit HEVC
   re-encode plays fine. Root cause is strongly suspected to be WebKit's
   WebCodecs plumbing for 10-bit output frames rather than memory (the
   engine's ImageBitmap cache costs the same bytes either way), but as of
   2026-07-13 that is not proven: the clean discriminating test — a
   small-resolution (e.g. 320×180) 10-bit HEVC clip, which removes memory
   from the equation — has not been run. If you run it, record the result
   here.

## The tested matrix

| Format | WebCodecs, WebKit/iOS | WebCodecs, Chromium desktop | Native `<video>` |
|---|---|---|---|
| H.264 8-bit (High/Main) | works | works | works |
| HEVC 8-bit | works | works where the platform decodes HEVC | works |
| **HEVC Main 10** (iPhone HDR default, with or without Dolby Vision profile 8) | **dishonest yes: claims support, decodes frame 0, dies mid-stream** | works | works, except in **old Firefox on macOS**: seeking kills it, and it can be garbled; looping fails in any Firefox (see below) |
| H.264 High 10 (no hardware decoder exists anywhere) | honest no at load → auto-fallback to native, invisible | works (software decode) | works (software decode) |
| VP8 and VP9 **in WebM** | works | works | works where the browser plays WebM |
| AV1 **in WebM** | honest no at load → falls to native, which also cannot decode it → clip refused | works | Chromium/Firefox play it; WebKit does not |
| H.264 8-bit **in MKV** | works (the ONLY way it plays there — WebKit demuxes no Matroska) | works | Chromium and Firefox play MKV; WebKit does not |
| HEVC 8-bit **in MKV** | same as HEVC in MP4 on the same browser — the container is not the variable (see below) | (Playwright's Chromium has no HEVC decoder at all) | Chromium/Firefox demux MKV but still need an HEVC decoder |
| H.264 8-bit **in AVI** (engine ships AVCC + `avcC`; see the AVI section) | works | works | AVI is WebCodecs-only — no native tier used |

Tested 2026-07-25 (engine v2.1.0, the Matroska sample table) on Playwright's
chromium/firefox/webkit, counter clip in each container, all 30 frames exact via
the `webcodecs` tier except where noted.

**HEVC on Playwright's WebKit fails in MP4 and MKV alike** — `isConfigSupported`
says yes, frame 0 decodes, frame 1 never arrives — for 8-bit Main, not just the
10-bit case below. Since the identical clip fails the identical way in both
containers, this is a property of that WebKit build's HEVC decoding, NOT of the
Matroska path; do not chase it as a container bug. It is also why the HEVC
Matroska fixture is a parser-only test rather than a browser walk.

**HEVC in Firefox on macOS** only ever gets the native tier, as Firefox's
WebCodecs honestly refuses it. Older versions then have two bugs that the
engine cannot route around. The fix is to update Firefox: version 162 has
neither.

- **Seeking an open-GOP clip (such as an iPhone HEVC clip) kills the
  `<video>`** in Firefox 136 and 151, at any bit depth, with
  `AppleVTDecoder::OnDecodeError:ffffbae2` (VideoToolbox's "reference
  missing"). Playing from the start works.
- **10-bit frames drawn to a canvas are garbled in Firefox 136** (green and
  purple, with the picture repeated side by side), so pixels read back are
  wrong too. Firefox 151 draws them correctly. Headless Firefox does not
  reproduce this one; test in a visible window.

**Looping on the native tier in Firefox**, up to and including 162, fails with
"container index disagrees". This is an engine bug: after the video loops,
Firefox's `mediaTime` keeps counting up instead of returning to zero, which
`_checkPresentedFrame` takes for a mismatch. Do not assume it restarts at
`video.duration`: an iPhone clip reporting 8 seconds restarted at 8.02.

## AVI-in-WebCodecs: WebKit needs AVCC, not Annex B (a second dishonest yes)

AVI (added v2.1.0) reaches the WebCodecs backend without mp4box — `src/avi.js`
parses the RIFF/`idx1`/OpenDML index itself and builds a full sample table plus a
`decoderConfig` — as does Matroska since v2.1.0. What is unique to AVI is that it is
**WebCodecs-only**: Chromium and Firefox refuse AVI through a `<video>` element
outright, so there is no reliable native tier, and `createBestEngine` never uses
one for AVI. (Matroska always has that tier, which is why an unconfigurable codec
refuses the clip in AVI and merely stays native in Matroska.)

ffmpeg writes H.264-in-AVI as an **Annex B** bitstream (NAL start codes, SPS/PPS
in-band on each keyframe). The naive config — the `avc1.PPCCLL` codec string with
**no `description`**, which is how WebCodecs signals Annex B input — decodes on
Chromium and Firefox but is a **dishonest yes on WebKit**: `isConfigSupported()`
returns `supported: true`, and then the actual decode of the first Annex B chunk
fails. (Confirmed 2026-07 on Playwright's Linux WebKit: `isConfigSupported` true,
`VideoDecoder.decode` errors.) This is the same shape as the 10-bit-HEVC dishonest
yes above — support-check passes, decode does not.

So `src/avi.js` does NOT feed Annex B. It configures the decoder in **AVCC mode**:
it builds an `avcC` `description` from the first keyframe's SPS and PPS
(`buildDecoderConfig`), and `VideoEngine` converts each frame's Annex B to
length-prefixed AVCC before decoding (`convertAnnexBToAvcc`, gated on the index's
`samplesAreAnnexB` flag). AVCC is the format every engine — Chromium, Firefox, and
WebKit/VideoToolbox — decodes natively, so this is the one path that works
everywhere and does not depend on any native AVI support.

Tested 2026-07 (engine v2.1.0), counter clip muxed to AVI (High 8-bit 4:2:0), both
idx1 and OpenDML index flavors, `mode: webcodecs`, all 30 frames exact, tier
`webcodecs` on all three:

| Config | Chromium | Firefox | WebKit (Playwright Linux) |
|---|---|---|---|
| Annex B H.264, **no** `description` | works | works | dishonest yes: `isConfigSupported` true, decode fails |
| **AVCC** H.264 + `avcC` `description` (what the engine ships) | **works** | **works** | **works** |

Not yet tested on a real iOS/macOS Safari device (only Playwright's WebKit, which
uses GStreamer, not VideoToolbox). AVCC is VideoToolbox's native H.264 form, so it
should work there too; confirm on a device if one is available and record it.

Aside worth knowing: Playwright's Linux WebKit `<video>` DOES play AVI (it has a
GStreamer AVI demuxer), which briefly masked the WebCodecs failure as a silent
native fallback. Real iOS almost certainly does not, which is exactly why the
engine relies on WebCodecs+AVCC and not on a native AVI tier.

Behind the HEVC Main 10 row: stripping the Dolby Vision RPUs alone does **not**
fix it; re-encoding to 8-bit HEVC **does** — so the trigger is 10-bit depth in
WebKit's WebCodecs path, not Dolby Vision and not the .MOV container (the
two-classes section above has the one alternative not yet ruled out). The same
phone plays the same file perfectly through `<video>` (AVFoundation), so the
hardware is fine and only the WebCodecs plumbing is not.

## Open-GOP streams: where a decode run may start

In an open-GOP stream (every iPhone HEVC clip; x264 `--open-gop`; many broadcast
and disc encodes) each keyframe after the first is a recovery point — an HEVC
CRA, or an H.264 non-IDR I frame — followed in decode order by "leading" frames
that display before it and predict from the previous group. Starting a run at
the recovery point can never produce those frames, so `_decodeRunStartFor`
starts a leading frame's run a group back, and the driver does not feed a run's
own keyframe's leading frames. What each decoder does when started at a
recovery point (tested 2026-10, raw `VideoDecoder`, engine v2.9.1 → fixes after):

| Started at a recovery point | Chromium / Chrome (macOS, hardware and `prefer-software`) | WebKit (Playwright) | Firefox |
|---|---|---|---|
| HEVC CRA (real iPhone 10-bit clip) | works; drops the RASL leading frames itself | not testable (no HEVC in Playwright WebKit) | not testable |
| H.264 non-IDR I, leading frames **fed** | dies (`EncodingError`) | dies (`Decoder failure`) | dies |
| H.264 non-IDR I, leading frames **skipped** | **still dies** at the first P frame | works | works |

Chromium's H.264 failure is not about prediction: x264's first P frame after
the recovery point carries reference-list edits and memory-management commands
naming pictures from the previous group, which WebKit and Gecko ignore and
Chromium rejects. Its `<video>` element fails the same cold seeks, so there is
no tier to route to. `h264RunsMustStartAtIdr('blink')` therefore makes H.264
runs on Blink start only at IDR frames, classified lazily from each keyframe's
first slice NAL. x264 writes an IDR only at the start of an encode, so on Chrome
a cold seek deep into such a clip decodes from the clip's start (the engine
warns once in the console when that run is over 300 frames).

Before the fix, the symptom was a frame number that changed while the picture
froze on the previous frame (`VideoEngine: cannot decode frame N; holding`) on
every browser, and on Chrome a fatal decoder error for any cold seek past the
first group of an open-GOP H.264 clip.

## Motion JPEG does not use a VideoDecoder at all

No browser engine ships an MJPEG `VideoDecoder`, and none is asked for. Since
v2.2 a clip whose frames are whole still images is decoded by
`src/image-frame-decoder.js`, which hands each frame's bytes to
`createImageBitmap` and wraps the result in a `VideoFrame`. It presents the
`VideoDecoder` interface exactly (configure/decode/flush/reset/close,
decodeQueueSize, output callback), so `VideoEngine`'s decode driver is unchanged
and such a clip still reports `tier: 'webcodecs'` — the tier names which ENGINE
owns the clock and the canvas, not which decoder it fed.

| Format | WebKit/iOS | Chromium desktop | Firefox | Native `<video>` |
|---|---|---|---|---|
| **MJPEG in AVI** (`MJPG` FourCC) | works | works | works | AVI has no native tier |
| **MJPEG in QuickTime** (`jpeg` sample entry) | works | works | works | not relied on |

Tested 2026-07-26 (engine v2.2), the 150x90 counter clip in both containers, all
30 frames exact on all three Playwright engines. `createImageBitmap` on a JPEG
blob is universal, so unlike every row in the matrix above there is no
per-browser variation to record here — which is the point of the approach.

Do NOT feed `mjpa`/`mjpb` (QuickTime Motion JPEG A and B) down this path: those
wrap their fields in extra framing rather than storing one plain JPEG per sample,
and both the AVI FourCC check and the ISOBMFF sample-entry check exclude them
deliberately. `engine.codecString` is `mjpeg` for clips on this path; WebCodecs
registers no codec string for Motion JPEG, so that marker is this library's own.

## GIF does not use a VideoDecoder either

No browser ships a GIF `VideoDecoder`, and no `<video>` element plays a GIF, so
since v2.10 `src/gif.js` decodes GIF in JavaScript — the LZW decompression and
the frame-over-frame compositing (transparency, the three disposal methods,
interlacing, local colour tables) — and hands the decode driver an RGBA
`VideoFrame` per frame. Like the Motion JPEG decoder it presents the
`VideoDecoder` interface, so the clip reports `tier: 'webcodecs'`. The only
platform feature it needs is the `VideoFrame` constructor taking an RGBA buffer.

| Format | WebKit/iOS | Chromium desktop | Firefox | Native `<video>` |
|---|---|---|---|---|
| **GIF** (patch frames with transparency, one keyframe) | works | works | works | none exists |
| **GIF** (every frame whole and opaque) | works | works | works | none exists |

Tested 2026-10-17 (engine v2.10 development), the 150x90 counter clip as both
GIF shapes, all 30 frames exact on all three Playwright engines.

## Practical guidance

- **Proactive routing (current):** `createBestEngine` now recognizes the confirmed
  dishonest-yes combination — WebKit + 10-bit HEVC — from the container's declared
  codec string and routes straight to the native `<video>` element BEFORE
  attempting WebCodecs, so the mid-stream crash never happens and the index keeps
  the native path frame-exact. It is `detectBrowserEngine()` (navigator.vendor ===
  'Apple Computer, Inc.' for all WebKit) + `isTenBitHevc()` (HEVC general_profile_idc
  2, or Dolby Vision dvh1/dvhe) in `src/decode-support.js`, wired into the ladder.
  The table is intentionally tight (a false positive gives up the owned clock), so
  the reactive fatal-fallback below is still the net for anything it does not name
  (e.g. Range-Extensions high-bit-depth HEVC, or a future WebKit regression). If you
  confirm another dishonest-yes combination, add it to `webCodecsMayFailMidStream`
  AND record it in the matrix above.
- Since v1.7.0, a mid-stream `VideoDecoder` death sets `engine.failed`, makes
  `ensureFrame()` reject promptly, and emits `errormessage` with
  `detail.fatal: true` plus diagnostics (`errorName`, `codec`, `frame`). The
  engine still does not swap itself — the HOST owns both surfaces — but both
  known consumers (movim-website's FramePlayer and SportViewer) respond to
  the fatal flag by rebuilding with `createBestEngine(source, { prefer:
  'native' })` at the same playhead. Both engines also expose `codecString`
  (the container-declared codec) so hosts can predict format trouble.
- movim-website additionally routes around the whole class server-side:
  `functions/remux.js` writes an 8-bit H.264 `playback` display copy for any
  upload whose pixel format is not 8-bit 4:2:0, and the frame player prefers
  the native engine outright on mobile (nothing there needs the WebCodecs
  owned clock). SportViewer keeps WebCodecs first — its mesh sync needs the
  owned playhead — and relies on the fatal fallback.
- To reproduce iOS WebKit decode bugs without a phone: desktop **Safari** is
  the same WebKit + VideoToolbox stack (Apple Silicon also has HEVC Main 10
  hardware) and gives you a full Web Inspector. The dishonest-yes class is not
  mobile-specific — it is WebKit-wide, so "works on desktop" only means
  "works on desktop *Chrome*".
- Bit depth is the common thread of trouble: no browser gets universal
  hardware 10-bit decode, so 10-bit clips always land on some fallback tier
  that varies per browser (software decode, native engine, or a crash).
  A consumer that controls uploads gets the best-tier playback everywhere by
  transcoding anything that is not 8-bit yuv420p to 8-bit H.264 server-side.
- When testing a suspect format, test the *whole stream*, not the first
  frame: the dishonest-yes class passes every load-time check and fails only
  seconds into playback.
