// GENERATED FILE. Do not edit directly: the source lives in src/, and
// `node build.mjs` writes this file from it. The build only removes the
// module import/export syntax, so every other line here IS the source.
// ==================================================================
// exact-video-engine.js — frame-perfect video playback for the browser.
// https://github.com/jasper-tms/exact-video-engine.js
//
// Why this exists: a native <video> playing via play() stochastically drops a
// frame near the start (Chrome's compositor swallows ~one inter-frame interval
// as the media clock spins up) and its currentTime->frame mapping drifts on
// non-integer / variable-frame-rate clips.
//
// Two engines, one surface. Both expose the same members (play/pause,
// currentFrame, currentFrameFloat, seekToFrame, ...) so a host can hold either
// one in the same variable and never branch on which it got:
//
//   VideoEngine        demuxes the container with mp4box.js, decodes every
//                      frame itself with a WebCodecs VideoDecoder, and presents
//                      onto a canvas on a clock it owns. Nothing is handed to a
//                      compositor, so no startup frame is dropped, and because
//                      the host reads the playhead from the same object that
//                      paints the pixels, a synchronized overlay cannot drift.
//                      It is authoritative: we DECIDE which frame is on screen.
//
//   NativeVideoEngine  plays through a real <video> element (hardware overlay,
//                      battery-friendly, plays containers and codecs WebCodecs
//                      cannot, and is the only path with audio). It is
//                      observational: we can only LEARN which frame the browser
//                      chose to present, which it reports through
//                      requestVideoFrameCallback.
//
// The integer frame index is the source of truth in both. What separates them
// is not the timestamps — requestVideoFrameCallback's `mediaTime` IS the
// presented frame's exact presentation timestamp — but the mapping from a
// timestamp to a frame *index*, which needs the table of every frame's PTS. A
// <video> element never exposes that table, so we read it out of the container
// ourselves, without decoding a single frame: from the moov for MP4 (mp4box),
// the moof fragments for fragmented MP4, the clusters for WebM, the pages for
// Ogg, and the idx1 / OpenDML index for AVI. Either way the same table goes to
// whichever engine ends up playing
// (see ContainerIndex), and a full-file pass worth caching lands in IndexedDB
// so it is paid once per clip (see index-cache). That is what makes the
// <video> path frame-exact on variable-frame-rate clips rather than merely
// close.
//
// createBestEngine() picks the best available combination for a given clip and
// browser, choosing between two exact tiers and otherwise refusing:
//
//   1. container index + WebCodecs   exact index, exact decode, owned clock
//                                    (MP4, AVI, and WebM/MKV whose codec we can
//                                    configure; Ogg's index carries timestamps
//                                    but no sample table to decode from)
//   2. container index + <video>     exact index, browser decode + presentation
//                                    (MP4, WebM/MKV, Ogg), read out through the
//                                    presented-frame clock (requestVideoFrameCallback)
//
// AVI is the one container that lives ONLY in tier 1: browsers do not reliably
// play AVI through a <video> element (Chromium and Firefox refuse it outright), so
// AVI gets no tier-2 fallback. That is why an AVI whose codec WebCodecs cannot
// decode is refused rather than handed to a <video> element that would (on most
// browsers) reject it too, while a Matroska track we cannot configure simply
// stays on tier 2. AVI's H.264 is stored Annex B but decoded in AVCC mode:
// WebKit's WebCodecs claims to support Annex B and then fails the decode, so the
// sample table's bytes are converted to length-prefixed AVCC (see src/avi.js) —
// the one form every engine decodes. Matroska needs none of that: it stores
// H.264 and HEVC length-prefixed already, with the parameter sets in
// CodecPrivate.
//
// There is no third tier. A clip whose container we cannot index, or a native-path
// browser with no requestVideoFrameCallback (so no exact presented-frame clock),
// is refused with a clear error rather than played with guessed frame numbers.
// This engine is the *exact* one: an engine it hands back always reports true
// frame indices, never inferred ones.
//
// That rule holds at the level of the frame, not the file, and the difference
// matters once an index can be published while it is still being built (see
// createBestEngine's playWhileIndexing, and the certified-prefix note in
// container-index):
//
//   Every frame number this library reports is exact and PERMANENT. The set of
//   frames it is willing to report grows.
//
// So display indices are append-only and immutable. A frame is published only
// once no frame still to be read can present before it, because a host may
// already have written an annotation against frame 412 — and 412 coming to mean
// a different picture later would be exactly the silent off-by-one this library
// exists to prevent, worse than refusing the clip outright.
//
// Decode (engine 1) is windowed by GOP (group of pictures: a keyframe plus the
// frames that depend on it). To show a frame we decode just its GOP, cache the
// results as ImageBitmaps, and evict distant GOPs, so memory stays flat
// regardless of clip length (handles multi-minute clips).
//
// Classic (non-module) script whose host-facing globals are UrlRangeReader,
// FileRangeReader, ContainerIndex, VideoEngine, NativeVideoEngine,
// createBestEngine, formatProgress (see createBestEngine's onProgress), and
// isAnimatedGif, so both module and non-module host pages can use it.
// mp4box.js (the `MP4Box` / `DataStream` globals) should be loaded first to
// index MP4s; WebM, Ogg, AVI and GIF indexing are built in and need nothing. Without
// mp4box an MP4 cannot be indexed and is refused, while WebM and Ogg still get
// tier 2.
//
// Neither engine touches the host page's DOM beyond the canvas or <video> it is
// given. Errors surface as an 'errormessage' CustomEvent whose detail.message
// is a human-readable string, or null when a previous error should be cleared;
// the host owns rendering (and translating) that message.
// ==================================================================

// ==================================================================
// unplayable-clip — why a clip could not be played, in a form a host can act on.
//
// Every runtime failure in this library already reports itself twice: an
// 'errormessage' event carries detail.message for a human AND structured fields
// (fatal, errorName, codec, frame) for the program deciding what to do about it.
// Load-time failures did not. They threw plain Errors, so a host had the message
// string and nothing else — and the string was sometimes 'native <video> load
// failed', which tells nobody anything.
//
// That asymmetry mattered most in the case it served worst. When a clip's codec
// is one this browser cannot decode, `createBestEngine` knows precisely that:
// which codec, that the container indexed perfectly, how many frames it holds,
// that WebCodecs rejected it, and that the <video> element then failed too. All
// of it was thrown away and replaced with five words.
//
// So load failures now throw an UnplayableClipError: the same message a host
// could always show, plus the fields it would otherwise have to parse back out
// of English. The message is composed from what the ENGINE reasoned — the codec
// off the index, which tiers were tried — never from the browser's own error
// text, which is not comparable across engines and is sometimes empty. On the
// same undecodable file Chromium says 'DEMUXER_ERROR_NO_SUPPORTED_STREAMS',
// Firefox says nothing usable, and WebKit does not fail at all. What the browser
// did say is attached as a diagnostic field, to be logged and not parsed.
//
// UnplayableClipError extends Error, so `catch (e) { show(e.message) }` keeps
// working unchanged. The fields are additions, not a migration.
// ==================================================================

// Why a clip was refused. A closed set, because a host switching on it should be
// able to know it has covered every case.
//
//   'container-not-indexable'   the bytes are not a container we can read a
//                               per-frame timestamp table out of (or the file is
//                               damaged, or an indexing budget ran out). No
//                               engine can be returned; the codec is unknown.
//   'codec-not-decodable'       the container is fine and the index is complete,
//                               but no tier in this browser can decode what is
//                               inside it. This is the one worth telling a user
//                               about by name: re-encoding fixes it, and nothing
//                               else will.
//   'no-fallback-element'       the WebCodecs tier was unavailable or refused,
//                               and no <video> element was supplied to fall back
//                               to. A host bug rather than a bad clip.
//   'no-presented-frame-clock'  the clip must play on the <video> element and
//                               this browser has no requestVideoFrameCallback,
//                               so which frame is on screen is unknowable.
//   'timeline-unmappable'       the element's timeline cannot be mapped to the
//                               index frame-for-frame on this browser (a trimming
//                               edit list on Gecko or WebKit), so frame numbers
//                               would be silently shifted.
//   'decode-failed'             the container indexed, the codec is one this
//                               browser can decode, and decoding failed anyway —
//                               damaged or truncated frame data, most often.
//                               Deliberately separate from 'codec-not-decodable':
//                               the two want opposite advice, and guessing wrong
//                               sends someone to re-encode a file whose codec was
//                               never the problem.
//   'source-not-readable'       the browser could not read the File's bytes at
//                               all: it was moved or deleted (sourceErrorName
//                               'NotFoundError'), or the operating system blocked
//                               the read (a link into a protected folder, most
//                               often). Nothing about the clip itself is known.
const UNPLAYABLE_REASONS = [
  'container-not-indexable',
  'codec-not-decodable',
  'decode-failed',
  'no-fallback-element',
  'no-presented-frame-clock',
  'timeline-unmappable',
  'source-not-readable',
];

class UnplayableClipError extends Error {
  // `detail` carries whichever of these are known: reason, codec, codecName,
  // containerFormat, numFrames, triedWebCodecs, webCodecsMessage,
  // nativeErrorCode, nativeErrorMessage, suggestion, sourceErrorName,
  // sourceErrorMessage. Unknown fields are left
  // absent rather than set to null, so `'codec' in error` means what it says.
  constructor(message, detail = {}) {
    super(message);
    this.name = 'UnplayableClipError';
    Object.assign(this, detail);
  }
}

// A codec string as a person would name it. Falls back to the string itself,
// which is better than nothing and never wrong — a codec we have no friendly
// name for is one whose registered string is the only name it has.
//
// Keyed on the four-character code, so `avc1.640028` and `avc1.42E01E` both come
// back as H.264 without the table having to know every profile.
const CODEC_NAMES = {
  avc1: 'H.264', avc3: 'H.264', avc2: 'H.264', avc4: 'H.264',
  hvc1: 'HEVC (H.265)', hev1: 'HEVC (H.265)',
  dvh1: 'Dolby Vision', dvhe: 'Dolby Vision', dav1: 'Dolby Vision',
  vvc1: 'VVC (H.266)', vvi1: 'VVC (H.266)',
  vp08: 'VP8', vp8: 'VP8', vp09: 'VP9', vp9: 'VP9',
  av01: 'AV1',
  mp4v: 'MPEG-4 Part 2',
  mjpeg: 'Motion JPEG',
  gif: 'GIF',
  theora: 'Theora',
};

function describeCodec(codecString) {
  if (!codecString) return null;
  const fourCharacterCode = String(codecString).split('.')[0].toLowerCase();
  return CODEC_NAMES[fourCharacterCode] || String(codecString);
}

// Both names in one phrase, for a message a person reads: "MPEG-4 Part 2
// (mp4v.20.1)". Collapses to one when there is no friendly name to add.
function namePlusCodecString(codecString) {
  const name = describeCodec(codecString);
  if (!name) return 'an unknown codec';
  return (name === codecString) ? codecString : `${name} (${codecString})`;
}

// What a host should tell someone holding a clip this browser cannot decode.
// Re-encoding is the only fix — a browser will not grow a decoder — so the
// message says so plainly and gives the command rather than gesturing at it.
function reEncodeSuggestion() {
  return 'Re-encoding to H.264 will play everywhere: '
    + 'ffmpeg -i in.mp4 -c:v libx264 -crf 18 out.mp4';
}
// ==================================================================
// decode-support — which (browser engine, codec) pairs WebCodecs lies about.
//
// WebCodecs decode support tracks the BROWSER ENGINE, not the device, and its
// feature detection is not always honest. The dangerous class is the "dishonest
// yes": WebKit (desktop Safari and every iOS browser — they are all WebKit
// underneath) answers VideoDecoder.isConfigSupported() = true for 10-bit HEVC
// (the iPhone's own HDR camera format), decodes the first keyframe, and then the
// decoder dies once sustained decoding starts. That death lands AFTER load()
// resolved — past createBestEngine's load-time fallback — so the user sees the
// clip play for a second or two and then stop.
//
// The reactive net for this (v1.7.0) is engine.failed + a fatal errormessage a
// host can rebuild from. This module is the PROACTIVE half: recognize the
// combination up front and route straight to the <video> element, which decodes
// the same clip fine (it uses the platform's own AVFoundation path, not
// WebCodecs). No crash, no flash, and the container index still makes the native
// path frame-exact.
//
// The matrix here is empirical (real-device testing; see the
// vid-engine-format-support-per-browser agent skill). It is deliberately TIGHT — a false positive needlessly gives up
// the WebCodecs owned-clock path — so it names only combinations confirmed to
// crash, and the reactive net still backs up anything it misses.
// ==================================================================

// The browser's underlying engine, inferred from navigator. WebCodecs bugs live
// in the engine, so this — not the device or the browser brand — is what decides
// whether a decode config can be trusted.
//
//   'webkit'  desktop Safari AND all iOS browsers (Chrome/Firefox/Edge on iOS
//             are WebKit-backed by platform mandate). navigator.vendor is
//             'Apple Computer, Inc.' for every one of them.
//   'blink'   Chrome/Edge/Brave/Opera off iOS. navigator.vendor is 'Google Inc.'
//   'gecko'   Firefox off iOS. navigator.vendor is '' (fall back to the UA).
//   'unknown' anything we cannot place; treated as trustworthy (no routing).
function detectBrowserEngine(nav) {
  const navigatorObject = nav
    || (typeof navigator !== 'undefined' ? navigator : null);
  if (!navigatorObject) return 'unknown';
  const vendor = navigatorObject.vendor || '';
  if (vendor === 'Apple Computer, Inc.') return 'webkit';
  if (vendor === 'Google Inc.') return 'blink';
  const userAgent = navigatorObject.userAgent || '';
  if (/firefox|gecko\//i.test(userAgent)) return 'gecko';
  return 'unknown';
}

// Is this codec string 10-bit HEVC — the format WebKit's WebCodecs accepts and
// then fails on? Covers HEVC Main 10 (general_profile_idc 2, the iPhone HDR
// default) declared as hvc1/hev1, and Dolby Vision (dvh1/dvhe), which is
// HEVC-based and always at least 10-bit. Range-Extensions profiles that reach
// 10-bit through a different profile idc are exotic and not matched from the
// codec string alone; the reactive fatal-fallback still covers those.
function isTenBitHevc(codecString) {
  if (!codecString) return false;
  const parts = String(codecString).split('.');
  const fourCharCode = parts[0].toLowerCase();
  // Dolby Vision (HEVC-based) is always >= 10-bit.
  if (fourCharCode === 'dvhe' || fourCharCode === 'dvh1') return true;
  if (fourCharCode === 'hvc1' || fourCharCode === 'hev1') {
    // hvc1.<profile>.<compat>.<tier><level>.<constraints...>; the profile field
    // may carry a one-letter profile-space prefix (A/B/C) before the number.
    const profileField = (parts[1] || '').replace(/^[ABC]/i, '');
    return parseInt(profileField, 10) === 2;   // 2 == HEVC Main 10
  }
  return false;
}

// Should createBestEngine skip the WebCodecs engine for this (codec, engine)
// pair because WebCodecs would accept it and then die mid-stream? True only for
// the confirmed dishonest-yes combinations; everything else goes down the normal
// ladder (try WebCodecs, fall back on an honest rejection).
function webCodecsMayFailMidStream(codecString, browserEngine) {
  return browserEngine === 'webkit' && isTenBitHevc(codecString);
}

// Is this codec string H.264 (avc1, or avc3 with in-band parameter sets)?
function isH264(codecString) {
  return /^avc[13]\./i.test(codecString || '');
}

// Must an H.264 decode run on this browser engine begin at an IDR frame, rather
// than at any keyframe the container marks? An open-GOP H.264 stream (x264's
// --open-gop, many broadcast and disc encodes) marks non-IDR I frames as
// keyframes: recovery points, which the spec lets a decoder start from. Blink's
// decoder (hardware and software alike) does not: the P frames after such an I
// frame carry reference-list and memory-management commands that name pictures
// from the previous group, and it fails fatally on them, where WebKit and Gecko
// ignore them and decode correctly. Its <video> element fails the same seek too,
// so there is no tier to route to; the only exact answer there is to decode
// forward from the nearest IDR frame, however far back it is.
function h264RunsMustStartAtIdr(browserEngine) {
  return browserEngine === 'blink';
}

// Does this H.264 access unit, in length-prefixed (AVCC) form, hold an IDR
// picture? Decided by its first slice NAL unit (type 5 IDR, 1 to 4 non-IDR),
// skipping the access unit delimiters, parameter sets and SEI that may precede
// it. An access unit with no slice at all claims nothing, so it counts as IDR,
// which leaves the engine starting runs where it always did.
function h264AccessUnitIsIdr(bytes, lengthSize) {
  let position = 0;
  while (position + lengthSize < bytes.length) {
    let nalLength = 0;
    for (let b = 0; b < lengthSize; b++) nalLength = nalLength * 256 + bytes[position + b];
    const nalType = bytes[position + lengthSize] & 0x1F;
    if (nalType === 5) return true;
    if (nalType >= 1 && nalType <= 4) return false;
    position += lengthSize + nalLength;
  }
  return true;
}
// Random-access byte readers used to feed mp4box (the moov index) and to fetch
// encoded samples per GOP on demand — only the bytes actually needed are read.
// URLs go over HTTP Range (the server must answer 206); local Files use
// File.slice.
class UrlRangeReader {
  // Opening a clip is a chain of dependent reads -- learn the size, sniff the
  // container, find the moov, read the frame -- and each one costs a full round
  // trip. Against a bucket 400 ms away (Firebase Storage, measured), eight round
  // trips is four seconds of an empty pane, however few bytes they carry: the
  // first two reads of the old chain asked for ONE byte and FOUR bytes.
  //
  // So the first read is speculative and generous. It answers the size (every
  // 206 names it in Content-Range), the magic number, and, for a faststart clip,
  // the whole moov -- from one round trip instead of three. And a clip small
  // enough to be worth having outright is then fetched outright, rather than
  // groped through a range at a time: a scrub through it would read most of it
  // anyway, and each range is another 400 ms.
  static HEAD_BYTES = 1 << 18;       // 256 KB: enough for a faststart moov
  static WHOLE_FILE_MAX = 8 << 20;   // 8 MB: below this, just take the file

  constructor(url) {
    this.url = url;
    this.size = 0;
    this._cache = null;    // bytes [0, _cache.length) of the file, or null

    // The server's content validator (strong ETag, else Last-Modified, else
    // null), captured from the first response in init(). The index cache keys
    // on it: a byte-offset index is only reusable if the bytes it was built
    // against are byte-for-byte the same, and this header is what promises that.
    // null means the server gave us nothing to trust, so the cache must not
    // store or reuse an index for this URL. See src/index-cache.js.
    this.entityValidator = null;
  }

  async init() {
    const head = await this._fetchRange(0, UrlRangeReader.HEAD_BYTES - 1);
    this._cache = new Uint8Array(head.body);
    this.entityValidator = head.entityValidator;

    if (head.totalSize) this.size = head.totalSize;
    else this.size = this._cache.length;   // a 200: the whole file is in hand

    if (this.size <= this._cache.length) return;
    if (this.size > UrlRangeReader.WHOLE_FILE_MAX) return;

    const rest = await this._fetchRange(this._cache.length, this.size - 1);
    const whole = new Uint8Array(this.size);
    whole.set(this._cache, 0);
    whole.set(new Uint8Array(rest.body), this._cache.length);
    this._cache = whole;
  }

  async read(start, endInclusive) {
    if (this._cache && endInclusive < this._cache.length) {
      // slice() copies, which is what callers want: mp4box takes ownership of
      // the buffers it is appended, and would otherwise be handed a view onto
      // the cache it could detach.
      return this._cache.slice(start, endInclusive + 1).buffer;
    }
    return (await this._fetchRange(start, endInclusive)).body;
  }

  async _fetchRange(start, endInclusive) {
    const response = await fetch(this.url,
      { headers: { Range: `bytes=${start}-${endInclusive}` } });
    if (response.status !== 206 && response.status !== 200) {
      throw new Error(`range read ${response.status}`);
    }
    // A 206 names the file's total size in Content-Range ("bytes 0-99/12345");
    // a 200 means the server ignored Range and sent everything, so what arrived
    // IS the file. Either way we now know how big it is, with no probe request.
    const contentRange = response.headers.get('Content-Range');
    const totalSize = contentRange
      ? parseInt(contentRange.split('/')[1], 10) : 0;
    return {
      body: await response.arrayBuffer(),
      totalSize,
      entityValidator: this._entityValidatorOf(response.headers),
    };
  }

  // The strongest content validator the response headers offer, for the index
  // cache to key on: a strong ETag if there is one, else Last-Modified, else
  // null.
  //
  // A WEAK ETag (one prefixed 'W/') is deliberately skipped. A weak validator
  // promises only that two representations are semantically equivalent — same
  // pixels, perhaps re-muxed — but our index is a table of byte offsets, so it
  // is correct only against byte-for-byte identical content. Semantic sameness
  // is not enough; we need byte identity, which only a strong validator asserts.
  //
  // NOTE on CORS: a cross-origin response exposes ETag and Last-Modified to
  // JavaScript only when the server lists them in Access-Control-Expose-Headers.
  // An unexposed header reads here as absent, so we return null and simply do
  // not cache — which is the safe direction (rebuild rather than risk a stale
  // index), never a wrong one.
  _entityValidatorOf(headers) {
    const etag = headers.get('ETag');
    if (etag && !etag.startsWith('W/')) return etag;
    return headers.get('Last-Modified') || null;
  }
}

class FileRangeReader {
  constructor(file) { this.file = file; this.size = file.size; }
  async init() {}
  async read(start, endInclusive) {
    return await this.file.slice(start, endInclusive + 1).arrayBuffer();
  }
}

// A source is a URL string (server must answer HTTP Range with 206) or a
// File/Blob (browsed local clip).
function createRangeReader(source) {
  return (typeof source === 'string')
    ? new UrlRangeReader(source) : new FileRangeReader(source);
}

// ==================================================================
// Read priority — keep a bulk scan out of the way of a read someone is waiting on.
//
// Once an index can be published in certified prefixes, two readers are on the
// same source at the same time: the sequential pass streaming the rest of the
// container, and the decoder fetching the bytes of a frame near the playhead.
// They never want the same bytes — the playhead trails the scanner, so whatever
// the decoder asks for went past the scanner long ago — which is why there is no
// shared chunk cache here. Caching would miss every time.
//
// What they do compete for is bandwidth, and they are not equally urgent: a
// viewer is waiting on the decoder's read, and nobody is waiting on the scan's.
// So the scan asks here before taking its next chunk, and waits while any urgent
// read is outstanding. That is the whole mechanism: no queue, no cancellation,
// no priorities beyond "someone is waiting" and "nobody is".
//
// Deliberately a module-level counter rather than an object threaded through
// every call: the thing being shared is the network, which is global, and a host
// playing two clips at once wants the same courtesy between them.
// ==================================================================

// How many latency-critical reads are in flight right now.
let priorityReadsInFlight = 0;
// Resolvers for scans parked in awaitPriorityReadsQuiet, released together when
// the last urgent read lands.
let quietWaiters = [];
// A scan is never parked longer than this, however busy the playhead is. A host
// that scrubs continuously would otherwise starve the pass forever, and an index
// that never finishes is worse than one that shares the pipe.
const MAXIMUM_YIELD_MILLISECONDS = 250;

// Bracket a read the user is waiting on. Always pair these — a `finally` — or a
// failed read leaves the scan parked until the timeout above rescues it.
function beginPriorityRead() {
  priorityReadsInFlight += 1;
}

function endPriorityRead() {
  priorityReadsInFlight = Math.max(0, priorityReadsInFlight - 1);
  if (priorityReadsInFlight === 0 && quietWaiters.length) {
    const waiting = quietWaiters;
    quietWaiters = [];
    for (const resolve of waiting) resolve();
  }
}

// Wait for the urgent reads to land, up to MAXIMUM_YIELD_MILLISECONDS. Resolves
// immediately — without touching the event loop — when there are none, so a scan
// with no engine alongside it pays nothing for this call.
function awaitPriorityReadsQuiet() {
  if (priorityReadsInFlight === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, MAXIMUM_YIELD_MILLISECONDS);
    quietWaiters.push(finish);
  });
}
// ==================================================================
// Index cache — repeat loads of the same clip, without re-parsing it.
//
// Building an index for a container with no central sample table — WebM,
// fragmented MP4, Ogg — means reading the whole file and walking it end to end
// (see readMatroskaFrameTable). No frame is decoded, but every byte still has
// to go past us, which is disk-speed for a local File and network-speed for a
// URL. That cost is paid on every single load of the clip, and for a long clip
// over a slow link it is the difference between an instant open and a visible
// wait. So we keep the finished index in IndexedDB and hand it back next time.
//
// THE SHARP EDGE, and the reason this file is written the way it is: a stale
// cached index is not a slow index, it is a WRONG index. It is a table of
// per-frame presentation times and byte offsets; reuse it against even slightly
// different bytes and every frame number it reports can be off by one — the
// exact silent error the "index or refuse" plan exists to eliminate. So the
// cache is not allowed to guess. It reuses an entry only when the source's
// content validator (a strong ETag / Last-Modified for a URL, or a File's
// (name, size, lastModified) triple) proves the bytes are the same ones the
// index was built from. When that proof is missing or weak, the correct answer
// is a MISS: rebuild from scratch. deriveIndexCacheKey returning null means
// exactly that — "do not look up, and do not store" — never "probably fine".
//
// The cache is an accelerator, never a dependency. Every entry point here
// swallows its own failures and degrades to "rebuild the index," which is
// always safe: IndexedDB may be undefined (this module runs in plain Node too),
// disabled (private browsing), full, or blocked mid-upgrade, and none of that
// may ever surface to the caller as an error. When in doubt, rebuild.
// ==================================================================

// Bump this on ANY change to the serialized payload's shape (a renamed field, a
// new required field, a changed representation) — or to what a given container's
// payload MEANS. A stored payload whose schemaVersion does not match is treated
// as a miss, so an old entry from a previous build can never be hydrated into a
// struct it no longer fits.
//
// 2: Matroska indexes gained a sample table and a decoderConfig. Version 1
//    entries for a WebM/MKV are structurally valid but semantically stale — they
//    carry timestamps alone, which would pin a cached clip to the <video> tier
//    forever while a freshly built index of the same file plays through
//    WebCodecs. A miss and a rebuild is the honest answer.
// 3: indexes gained pixelAspectRatio. A version 2 entry for an anamorphic clip
//    has no record of its pixel shape, and hydrating it would quietly present
//    the clip stretched until the entry happened to be evicted.
const INDEX_CACHE_SCHEMA_VERSION = 3;

const DATABASE_NAME = 'exact-video-engine-index-cache';
const DATABASE_VERSION = 1;
const OBJECT_STORE_NAME = 'container-indexes';

// A deliberately simple bound standing in for a real quota policy. The plan
// leaves eviction open (LRU? size cap? quota-aware?); until it is decided we
// keep at most this many entries and drop the least-recently-used past it. A
// multi-hour index is megabytes, so this is a coarse guard against unbounded
// growth, not a tuned cache — and since a missed entry only costs a rebuild,
// evicting too eagerly is never a correctness problem.
const MAXIMUM_ENTRIES = 40;

// The key must be derivable without re-reading the content — otherwise the
// cache saves nothing, because computing the key would cost the same read the
// index does. So it is built entirely from cheap identity metadata the reader
// already has in hand after init().
//
// Returns a stable string identity for the source, or null when the source has
// no trustworthy identity. null is load-bearing in BOTH directions: a null key
// means do not look the cache up (there is nothing safe to look up by) AND do
// not store into it (a future load could collide on a weak key and reuse the
// wrong index). Callers treat null as an unconditional miss-and-do-not-store.
function deriveIndexCacheKey(source, reader) {
  // A local File carries its own strong identity: the browser gives us the
  // name, the byte size, and the last-modified time, and the trio changes
  // whenever the file's bytes could have. A bare Blob (no name, no
  // lastModified) has no such stable identity across loads — two unrelated
  // Blobs of the same size would collide — so it gets no key and is never
  // cached.
  if (source && typeof source === 'object' && typeof source.size === 'number') {
    const hasFileIdentity = typeof source.name === 'string'
      && source.name.length > 0
      && typeof source.lastModified === 'number';
    if (!hasFileIdentity) return null;
    return `file:${source.name}:${source.size}:${source.lastModified}`;
  }

  // A URL is identified by its address, its byte length, and the server's
  // content validator (a strong ETag or Last-Modified — see
  // UrlRangeReader.entityValidator, which already skips weak ETags and
  // unexposed cross-origin headers). No validator means the server gave us
  // nothing to prove the bytes are unchanged, so we refuse to cache rather than
  // risk reusing a stale index: null, a miss.
  if (typeof source === 'string') {
    const validator = reader && reader.entityValidator;
    if (!validator) return null;
    return `url:${source}:${reader.size}:${validator}`;
  }

  return null;
}

// --- IndexedDB, wrapped in promises -------------------------------------------
//
// IndexedDB is an event-based API (requests fire onsuccess/onerror, the open
// request also fires onupgradeneeded/onblocked). These helpers wrap the few
// shapes we need into promises so the logic below reads top to bottom. Each
// rejects rather than throws synchronously, and every caller turns a rejection
// into a miss — the cache never lets an IndexedDB failure escape.

// Open (and, on first use, create) the database. Rejects if IndexedDB is
// missing, if the open errors, or if the upgrade is blocked by another tab
// holding an older version open.
function openDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('indexedDB is not available'));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(OBJECT_STORE_NAME)) {
        database.createObjectStore(OBJECT_STORE_NAME, { keyPath: 'cacheKey' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexedDB open failed'));
    request.onblocked = () => reject(new Error('indexedDB open blocked'));
  });
}

// Resolve when a request succeeds, reject when it errors — the atom the
// store/get/delete/getAll helpers below are all built from.
function awaitRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexedDB request failed'));
  });
}

// Resolve when a transaction commits, reject if it aborts or errors. A
// transaction is not a request — it fires oncomplete, not onsuccess — so
// awaiting one (e.g. after firing several deletes into it) needs its own shape.
function awaitTransaction(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('indexedDB transaction failed'));
    transaction.onabort = () => reject(transaction.error || new Error('indexedDB transaction aborted'));
  });
}

// Look up a source's cached index payload, or null.
//
// A hit returns the stored payload only when its schemaVersion matches this
// build's; a version mismatch is a miss (see INDEX_CACHE_SCHEMA_VERSION). Any
// failure at all — no IndexedDB, open error, blocked upgrade, read error —
// resolves to null and never throws, because a failed lookup must be
// indistinguishable from an absent entry: both mean "rebuild."
//
// On a hit we bump the record's lastUsedAtMilliseconds so eviction can favour
// recently-used clips, but that write is fire-and-forget: the payload we are
// about to return is already in hand, and a failed bookkeeping write must not
// turn a good hit into a miss.
async function loadCachedIndexPayload(cacheKey) {
  if (!cacheKey) return null;
  let database = null;
  try {
    database = await openDatabase();
    const transaction = database.transaction(OBJECT_STORE_NAME, 'readonly');
    const store = transaction.objectStore(OBJECT_STORE_NAME);
    const record = await awaitRequest(store.get(cacheKey));
    if (!record || !record.payload
        || record.payload.schemaVersion !== INDEX_CACHE_SCHEMA_VERSION) {
      return null;
    }
    touchRecord(cacheKey).catch(() => {});   // fire-and-forget; failures ignored
    return record.payload;
  } catch (error) {
    return null;
  } finally {
    if (database) database.close();
  }
}

// Rewrite a record's lastUsedAtMilliseconds to now. Best-effort bookkeeping for
// eviction ordering; callers ignore whether it succeeds.
async function touchRecord(cacheKey) {
  let database = null;
  try {
    database = await openDatabase();
    const transaction = database.transaction(OBJECT_STORE_NAME, 'readwrite');
    const store = transaction.objectStore(OBJECT_STORE_NAME);
    const record = await awaitRequest(store.get(cacheKey));
    if (record) {
      record.lastUsedAtMilliseconds = Date.now();
      await awaitRequest(store.put(record));
    }
  } finally {
    if (database) database.close();
  }
}

// Store a built index payload for a source, best-effort. Never throws: a failed
// write (quota exceeded, IndexedDB disabled, transaction error) only means the
// next load rebuilds, which is always safe. After writing we prune to
// MAXIMUM_ENTRIES, dropping the least-recently-used — likewise best-effort.
async function storeCachedIndexPayload(cacheKey, payload) {
  if (!cacheKey || !payload) return;
  let database = null;
  try {
    database = await openDatabase();
    const transaction = database.transaction(OBJECT_STORE_NAME, 'readwrite');
    const store = transaction.objectStore(OBJECT_STORE_NAME);
    await awaitRequest(store.put({
      cacheKey,
      lastUsedAtMilliseconds: Date.now(),
      payload,
    }));
  } catch (error) {
    return;   // a store that fails just means the next load rebuilds
  } finally {
    if (database) database.close();
  }
  await pruneToLimit().catch(() => {});   // best-effort; a full store still works
}

// Keep the store at or below MAXIMUM_ENTRIES by deleting the oldest-used
// records. Reads every record's lastUsedAtMilliseconds, sorts, and deletes the
// excess from the front. Best-effort: any failure leaves the store as-is (an
// over-full cache is a space concern, never a correctness one).
async function pruneToLimit() {
  let database = null;
  try {
    database = await openDatabase();
    const readTransaction = database.transaction(OBJECT_STORE_NAME, 'readonly');
    const readStore = readTransaction.objectStore(OBJECT_STORE_NAME);
    const records = await awaitRequest(readStore.getAll());
    if (!records || records.length <= MAXIMUM_ENTRIES) return;

    records.sort((a, b) =>
      (a.lastUsedAtMilliseconds || 0) - (b.lastUsedAtMilliseconds || 0));
    const doomed = records.slice(0, records.length - MAXIMUM_ENTRIES);

    const writeTransaction = database.transaction(OBJECT_STORE_NAME, 'readwrite');
    const writeStore = writeTransaction.objectStore(OBJECT_STORE_NAME);
    for (const record of doomed) writeStore.delete(record.cacheKey);
    await awaitTransaction(writeTransaction);
  } finally {
    if (database) database.close();
  }
}

// --- serialization ------------------------------------------------------------
//
// The payload is a plain, structured-cloneable snapshot of a ContainerIndex —
// everything both engines need to run without the container, and nothing that
// cannot survive IndexedDB's structured clone. Typed arrays (Float64Array,
// Int32Array, Uint8Array) clone as-is, so they are stored directly with no
// conversion to and from plain arrays. The reader is not stored (it is a live
// object bound to a URL or File, rebuilt per load), and neither is
// microsToDisplay — a Map keyed on values derived from the sample table, which
// hydrateContainerIndex reconstructs rather than serialize a redundant copy.

// Snapshot a built ContainerIndex into a storable payload.
function serializeContainerIndex(index) {
  const decoderConfig = index.decoderConfig ? {
    codec: index.decoderConfig.codec,
    codedWidth: index.decoderConfig.codedWidth,
    codedHeight: index.decoderConfig.codedHeight,
    // The avcC/hvcC bytes, a Uint8Array (or undefined for codecs that carry no
    // description); a Uint8Array survives structured clone unchanged.
    description: index.decoderConfig.description,
    optimizeForLatency: index.decoderConfig.optimizeForLatency,
  } : null;

  return {
    schemaVersion: INDEX_CACHE_SCHEMA_VERSION,
    containerFormat: index.containerFormat,
    timescale: index.timescale,
    // Display-order tables (typed arrays, stored as-is).
    presentationTimes: index.presentationTimes,
    frameDurations: index.frameDurations,
    displayToDecode: index.displayToDecode,
    // Decode-order sample table: an array of small plain objects
    // ({offset, size, isSync, cts, duration}), or null for an index that has
    // timestamps but no sample table (Ogg). Stored as-is either way.
    samples: index.samples,
    keyframeDecodeIndices: index.keyframeDecodeIndices,
    decoderConfig,
    rotation: index.rotation,
    videoWidth: index.videoWidth,
    videoHeight: index.videoHeight,
    pixelAspectRatio: index.pixelAspectRatio,
    numFrames: index.numFrames,
    duration: index.duration,
    trimmedByEditList: index.trimmedByEditList,
    // Whether the sample bytes are Annex B (AVI's H.264) and need converting to
    // AVCC in the decode path. False for every other container we index —
    // ISOBMFF and Matroska both store length-prefixed samples.
    samplesAreAnnexB: index.samplesAreAnnexB,
  };
}

// Assign a payload back onto a freshly constructed (empty) ContainerIndex.
//
// The target is duck-typed: we assign its fields directly rather than import
// ContainerIndex, because container-index.js imports THIS module and importing
// it back would be a cycle. So the contract is "an object with the same fields
// the constructor lays out."
//
// Returns false without touching the target when the payload is falsy or its
// schemaVersion does not match this build — the caller then rebuilds. On
// success every field is restored, microsToDisplay is rebuilt from the sample
// table (see below), and it returns true.
function hydrateContainerIndex(index, payload) {
  if (!payload || payload.schemaVersion !== INDEX_CACHE_SCHEMA_VERSION) return false;

  index.containerFormat = payload.containerFormat;
  index.timescale = payload.timescale;
  index.presentationTimes = payload.presentationTimes;
  index.frameDurations = payload.frameDurations;
  index.displayToDecode = payload.displayToDecode;
  index.samples = payload.samples;
  index.keyframeDecodeIndices = payload.keyframeDecodeIndices;
  index.decoderConfig = payload.decoderConfig;
  index.rotation = payload.rotation;
  index.videoWidth = payload.videoWidth;
  index.videoHeight = payload.videoHeight;
  index.pixelAspectRatio = payload.pixelAspectRatio;
  index.numFrames = payload.numFrames;
  index.duration = payload.duration;
  index.trimmedByEditList = !!payload.trimmedByEditList;
  index.samplesAreAnnexB = !!payload.samplesAreAnnexB;

  // microsToDisplay is rebuilt, not stored: it is a Map from a sample's
  // composition time (in whole microseconds) to its display index, and it only
  // exists for an ISOBMFF index that has a sample table. Rebuild it exactly as
  // container-index.js's _buildTables does — key Math.round(cts * 1e6 /
  // timescale), value the display index — so a hydrated index answers
  // microsToDisplay lookups identically to a freshly-built one. An index with no
  // sample table (Ogg) keeps microsToDisplay null, matching the freshly-built
  // shape.
  if (payload.samples && payload.displayToDecode) {
    const microsToDisplay = new Map();
    for (let displayIndex = 0; displayIndex < payload.displayToDecode.length; displayIndex++) {
      const decodeIndex = payload.displayToDecode[displayIndex];
      const sample = payload.samples[decodeIndex];
      microsToDisplay.set(
        Math.round(sample.cts * 1e6 / payload.timescale), displayIndex);
    }
    index.microsToDisplay = microsToDisplay;
  } else {
    index.microsToDisplay = null;
  }

  return true;
}
// A decoder for containers whose "video codec" is really a run of still images.
//
// Motion JPEG is a sequence of complete JPEG images, one per frame, and it is
// what a great deal of real footage actually is: webcams, machine-vision and
// microscope cameras, older camcorders, and much of what sits in a `.avi` on a
// lab drive.
//
// No browser ships an MJPEG `VideoDecoder`, and none is needed. Every browser
// has a JPEG decoder, the container index already gives each frame an exact byte
// range and an exact presentation time, and `createImageBitmap` turns one
// frame's bytes into something a `VideoFrame` can be built from.
//
// So this class is a `VideoDecoder` in shape — same constructor, same
// `configure` / `decode` / `flush` / `reset` / `close`, same `decodeQueueSize`
// and `output` callback — and the engine's decode driver uses it without knowing
// the difference. Keep it that way: the driver's hard parts (keyframe runs,
// read-ahead windows, the byte-budgeted frame cache) are about WHICH frames to
// decode, so a codec that changes only HOW belongs behind this interface rather
// than in a branch through the driver.
//
// Two things follow from every frame being independent. `bitmapForFrame()` on
// frame 40000 costs one frame's work rather than a group of pictures', because
// there is no keyframe to walk forward from; and nothing reorders, so a
// progressively built index certifies a frame as soon as it is read.
//
// `createImageBitmap` rather than `ImageDecoder`: ImageDecoder would save a copy
// and is the better fit on paper, but it is not in Safari, and a second code
// path that only some browsers take is a second code path to be wrong in. A JPEG
// frame is small and this is one decode per displayed frame either way.

// The codec string this engine uses for Motion JPEG. WebCodecs registers no
// string for it — there is no `VideoDecoder` to name — so this is our own
// marker, carried on decoderConfig.codec and exposed as engine.codecString the
// same as any other. Anything reading that field should treat it as "frames are
// whole JPEG images" and nothing more.
const MOTION_JPEG_CODEC = 'mjpeg';

// Does this codec string mean "each sample is a complete still image", and so
// belong to ImageFrameDecoder rather than to a VideoDecoder?
function isImageFrameCodec(codec) {
  return codec === MOTION_JPEG_CODEC;
}

// Can this browser decode image frames at all? The `VideoDecoder` a caller would
// otherwise have feature-detected is not involved, so it is the wrong question
// to ask: what this path needs is a JPEG decoder and the `VideoFrame`
// constructor. Both are present wherever WebCodecs is, and `VideoFrame` can be
// present where `VideoDecoder` is not much use.
function canDecodeImageFrames() {
  return typeof createImageBitmap === 'function' && typeof VideoFrame !== 'undefined';
}

class ImageFrameDecoder {
  constructor({ output, error }) {
    this._output = output;
    this._onError = error;
    this.state = 'unconfigured';   // 'unconfigured' | 'configured' | 'closed'
    // How many frames have been handed over and not yet emitted. The decode
    // driver throttles on this exactly as it does for a VideoDecoder.
    this.decodeQueueSize = 0;
    // Decoding is serialized through this chain rather than run concurrently, so
    // frames come out in the order they went in. A VideoDecoder's output order is
    // part of its contract and the driver's bookkeeping leans on it; N concurrent
    // createImageBitmap calls would not keep that promise.
    this._chain = Promise.resolve();
    // Bumped by reset() and close(), so work already queued against a previous
    // configuration is dropped rather than emitted into the new one.
    this._generation = 0;
  }

  // Nothing to set up: a JPEG frame carries its own dimensions and colour
  // information. The configuration is accepted so callers need no special case,
  // and its codec is checked so a wrong one fails here rather than silently
  // decoding something else.
  configure(config) {
    if (this.state === 'closed') throw new Error('ImageFrameDecoder is closed');
    if (!config || !isImageFrameCodec(config.codec)) {
      throw new TypeError(
        `ImageFrameDecoder cannot decode '${config && config.codec}'`);
    }
    this.state = 'configured';
  }

  decode(chunk) {
    if (this.state !== 'configured') {
      throw new Error('ImageFrameDecoder is not configured');
    }
    // Copy the bytes out now: the caller is free to reuse or detach the chunk the
    // moment decode() returns, and this frame may not be touched for a while.
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    const { timestamp, duration } = chunk;
    const generation = this._generation;

    this.decodeQueueSize += 1;
    this._chain = this._chain
      .then(() => this._decodeOne(bytes, timestamp, duration, generation))
      .then(() => { this.decodeQueueSize -= 1; },
        () => { this.decodeQueueSize -= 1; });
  }

  async _decodeOne(bytes, timestamp, duration, generation) {
    if (generation !== this._generation || this.state !== 'configured') return;
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      // The engine may have reset or closed us while that was in flight.
      if (generation !== this._generation || this.state !== 'configured') return;
      // VideoFrame copies the image, so the bitmap can go straight after.
      this._output(new VideoFrame(bitmap, { timestamp, duration }));
    } catch (error) {
      // A frame that will not decode is fatal in the same way a VideoDecoder
      // error is: the engine marks itself failed and tells the host, rather than
      // showing the wrong picture or hanging on a frame that is never coming.
      this.state = 'closed';
      this._onError(error);
    } finally {
      if (bitmap) bitmap.close();
    }
  }

  // Every frame handed over so far has been emitted once this resolves.
  async flush() {
    await this._chain;
  }

  // Drop everything queued. There is no decoder state to rebuild — the next
  // decode() stands alone, which is the whole point of this format.
  reset() {
    this._generation += 1;
    this._chain = Promise.resolve();
    this.decodeQueueSize = 0;
    this.state = 'unconfigured';
  }

  close() {
    this._generation += 1;
    this._chain = Promise.resolve();
    this.decodeQueueSize = 0;
    this.state = 'closed';
  }
}
// How far a codec is allowed to reorder frames, read out of the bitstream's own
// sequence parameter set.
//
// WHY THIS EXISTS. A container that stores frames in decode order cannot publish
// a frame's display number until it knows that no frame still unread can present
// before it. Matroska proves almost nothing about that on its own: a block's
// timestamp is its cluster's plus a SIGNED 16-BIT offset, so the only bound the
// container itself gives is that window — 32768 ticks, 32.8 seconds at the
// default 1 ms timestamp scale. Waiting out 32.8 seconds of content before
// naming a single frame is correct and nearly useless.
//
// The bitstream is far less coy. H.264's `max_num_reorder_frames` and HEVC's
// `sps_max_num_reorder_pics` state exactly this quantity, in frames:
//
//   the greatest number of frames that may precede a frame in decode order and
//   follow it in presentation order
//
// Typical real-world values are 0 (no B-frames at all), 1, or 2 — so a bound of
// a handful of frames replaces a bound of half a minute.
//
// WHY IT IS A FACT AND NOT A GUESS. This is not an observation about how muxers
// usually behave, which is the kind of thing this library refuses to lean on. It
// is a field the encoder wrote into the stream describing the stream, in the
// same setup record whose profile and level we already trust to build the codec
// string a decoder is configured from. A stream that violates it is malformed,
// and the certified-prefix invariant in container-index.js catches that case
// outright rather than silently mis-numbering frames.
//
// Where H.264 omits the field — it lives in the optional VUI, and plenty of
// encoders write no VUI at all — the specification says to infer it, and the
// inference is itself a hard limit rather than a habit: a conforming stream can
// never reorder by more than its level's decoded-picture-buffer capacity. So
// there is an answer for every readable H.264 stream, and `null` is reserved for
// a record we genuinely cannot parse.

// Ceiling on decoded-picture-buffer size, in macroblocks, per H.264 level
// (ITU-T H.264 Table A-1). A level bounds the DPB in macroblocks rather than in
// frames, so the frame count depends on the picture size as well.
const H264_MAX_DECODED_PICTURE_BUFFER_MACROBLOCKS = new Map([
  [10, 396], [11, 900], [12, 2376], [13, 2376],
  [20, 2376], [21, 4752], [22, 8100],
  [30, 8100], [31, 18000], [32, 20480],
  [40, 32768], [41, 32768], [42, 34816],
  [50, 110400], [51, 184320], [52, 184320],
  [60, 696320], [61, 696320], [62, 696320],
]);

// The profiles for which constraint_set3_flag means "this stream does not
// reorder at all" (H.264 §E.2.1, the max_num_reorder_frames inference).
const H264_CONSTRAINED_PROFILES = new Set([44, 86, 100, 110, 122, 244]);

// The profiles whose sequence parameter set carries the chroma format, bit
// depths and scaling matrices that Baseline and Main do not (H.264 §7.3.2.1.1).
const H264_PROFILES_WITH_CHROMA_FORMAT = new Set([
  100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135,
]);

// The NAL unit type of an HEVC sequence parameter set (ITU-T H.265 Table 7-1).
const HEVC_SEQUENCE_PARAMETER_SET_NAL_TYPE = 33;

// The greatest number of frames that may precede a frame in decode order and
// follow it in presentation order, read from a codec setup record, or null when
// the record cannot be read.
//
// setupRecordKind is 'avcC' or 'hvcC'; setupRecordBytes is that record's body —
// the bytes Matroska stores in CodecPrivate and an MP4 stores in the box of the
// same name. Any other codec returns null: there is no such declaration in a VP8
// or VP9 stream (neither reorders, which callers establish another way) and none
// in an AV1 sequence header either.
function declaredFrameReorderDepth(setupRecordKind, setupRecordBytes) {
  if (!setupRecordBytes || !setupRecordBytes.length) return null;
  try {
    if (setupRecordKind === 'avcC') return h264ReorderDepth(setupRecordBytes);
    if (setupRecordKind === 'hvcC') return hevcReorderDepth(setupRecordBytes);
  } catch (parseError) {
    // A record we cannot walk tells us nothing, and guessing at a reorder bound
    // is precisely the thing that would corrupt frame numbers. The caller falls
    // back to whatever its container proves on its own.
    return null;
  }
  return null;
}

// The same bound, for a WebCodecs decoder configuration: the codec string says
// which kind of setup record the description is. An `avc3`/`hev1` stream keeps
// its parameter sets in-band, so its description is usually empty and the
// answer null.
function decoderConfigFrameReorderDepth(codec, description) {
  if (!codec || !description) return null;
  const bytes = description instanceof Uint8Array ? description
    : ArrayBuffer.isView(description)
      ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
      : new Uint8Array(description);
  if (/^avc[13]/.test(codec)) return declaredFrameReorderDepth('avcC', bytes);
  if (/^(hvc1|hev1)/.test(codec)) return declaredFrameReorderDepth('hvcC', bytes);
  return null;
}

// ==================================================================
// H.264
// ==================================================================

// avcC (ISO 14496-15 §5.3.3.1): a fixed 6-byte head, then a count of sequence
// parameter sets and each one's length and bytes.
function h264ReorderDepth(avcC) {
  if (avcC.length < 8) return null;
  const sequenceParameterSetCount = avcC[5] & 0x1F;
  if (!sequenceParameterSetCount) return null;
  const length = (avcC[6] << 8) | avcC[7];
  if (avcC.length < 8 + length || length < 2) return null;
  // Skip the one-byte NAL header; what follows is the sequence parameter set.
  const rawByteSequence =
    removeEmulationPrevention(avcC.subarray(9, 8 + length));
  return h264ReorderDepthFromSequenceParameterSet(rawByteSequence);
}

// Walk an H.264 sequence parameter set (ITU-T H.264 §7.3.2.1.1) as far as the
// VUI's max_num_reorder_frames, or to the end if the stream carries no VUI —
// in which case the specification's own inference applies (§E.2.1).
//
// Every field before the one we want has to be read rather than skipped: they
// are variable-length, so there is no seeking past them.
function h264ReorderDepthFromSequenceParameterSet(rawByteSequence) {
  const bits = new BitstreamReader(rawByteSequence);
  const profileIdc = bits.readBits(8);
  const constraintFlags = bits.readBits(8);
  const constraintSet3Flag = (constraintFlags >> 4) & 1;
  const levelIdc = bits.readBits(8);
  bits.readUnsignedExpGolomb();                       // seq_parameter_set_id

  let chromaFormatIdc = 1;
  if (H264_PROFILES_WITH_CHROMA_FORMAT.has(profileIdc)) {
    chromaFormatIdc = bits.readUnsignedExpGolomb();
    if (chromaFormatIdc === 3) bits.readBits(1);      // separate_colour_plane_flag
    bits.readUnsignedExpGolomb();                     // bit_depth_luma_minus8
    bits.readUnsignedExpGolomb();                     // bit_depth_chroma_minus8
    bits.readBits(1);                        // qpprime_y_zero_transform_bypass
    if (bits.readBits(1)) {                  // seq_scaling_matrix_present_flag
      const listCount = (chromaFormatIdc !== 3) ? 8 : 12;
      for (let i = 0; i < listCount; i++) {
        if (bits.readBits(1)) skipScalingList(bits, i < 6 ? 16 : 64);
      }
    }
  }

  bits.readUnsignedExpGolomb();                       // log2_max_frame_num_minus4
  const pictureOrderCountType = bits.readUnsignedExpGolomb();
  if (pictureOrderCountType === 0) {
    bits.readUnsignedExpGolomb();               // log2_max_pic_order_cnt_lsb_minus4
  } else if (pictureOrderCountType === 1) {
    bits.readBits(1);                           // delta_pic_order_always_zero_flag
    bits.readSignedExpGolomb();                 // offset_for_non_ref_pic
    bits.readSignedExpGolomb();                 // offset_for_top_to_bottom_field
    const cycleLength = bits.readUnsignedExpGolomb();
    for (let i = 0; i < cycleLength; i++) bits.readSignedExpGolomb();
  }

  bits.readUnsignedExpGolomb();                       // max_num_ref_frames
  bits.readBits(1);                        // gaps_in_frame_num_value_allowed_flag
  const pictureWidthInMacroblocks = bits.readUnsignedExpGolomb() + 1;
  const pictureHeightInMapUnits = bits.readUnsignedExpGolomb() + 1;
  const frameMacroblocksOnlyFlag = bits.readBits(1);
  if (!frameMacroblocksOnlyFlag) bits.readBits(1);   // mb_adaptive_frame_field_flag
  bits.readBits(1);                                  // direct_8x8_inference_flag
  if (bits.readBits(1)) {                            // frame_cropping_flag
    for (let i = 0; i < 4; i++) bits.readUnsignedExpGolomb();
  }

  // A frame is two field-heights tall unless the stream is frames-only.
  const frameHeightInMacroblocks =
    (2 - frameMacroblocksOnlyFlag) * pictureHeightInMapUnits;

  // Everything this field counts is measured in FRAMES. A field-coded stream
  // can put two fields where a caller counts one picture, so the bound would no
  // longer line up with what the caller is counting. Rather than reason about
  // which of those two a container's frames are, decline: an unknown bound
  // costs a caller its tighter watermark, and a wrong one costs it correctness.
  if (!frameMacroblocksOnlyFlag) return null;

  if (bits.readBits(1)) {                     // vui_parameters_present_flag
    const declared = h264ReorderDepthFromVideoUsability(bits);
    if (declared !== null) return declared;
  }

  // No VUI, or a VUI that stops before the bitstream restrictions: fall back to
  // the inference the specification itself defines.
  if (H264_CONSTRAINED_PROFILES.has(profileIdc) && constraintSet3Flag) return 0;
  return h264MaximumDecodedPictureBufferFrames(
    profileIdc, constraintSet3Flag, levelIdc,
    pictureWidthInMacroblocks, frameHeightInMacroblocks);
}

// The VUI (H.264 Annex E), read only as far as bitstream_restriction_flag.
// Returns the declared value, or null when the stream declares no restrictions.
function h264ReorderDepthFromVideoUsability(bits) {
  if (bits.readBits(1)) {                     // aspect_ratio_info_present_flag
    const aspectRatioIdc = bits.readBits(8);
    if (aspectRatioIdc === 255) bits.readBits(32);      // sar_width, sar_height
  }
  if (bits.readBits(1)) bits.readBits(1);     // overscan_info / overscan_appropriate
  if (bits.readBits(1)) {                     // video_signal_type_present_flag
    bits.readBits(4);                         // video_format, video_full_range_flag
    if (bits.readBits(1)) bits.readBits(24);  // the three colour description bytes
  }
  if (bits.readBits(1)) {                     // chroma_loc_info_present_flag
    bits.readUnsignedExpGolomb();
    bits.readUnsignedExpGolomb();
  }
  if (bits.readBits(1)) {                     // timing_info_present_flag
    bits.readBits(32);                        // num_units_in_tick
    bits.readBits(32);                        // time_scale
    bits.readBits(1);                         // fixed_frame_rate_flag
  }
  const nalHypotheticalReferenceDecoder = bits.readBits(1);
  if (nalHypotheticalReferenceDecoder) skipHypotheticalReferenceDecoder(bits);
  const videoCodingHypotheticalReferenceDecoder = bits.readBits(1);
  if (videoCodingHypotheticalReferenceDecoder) skipHypotheticalReferenceDecoder(bits);
  if (nalHypotheticalReferenceDecoder || videoCodingHypotheticalReferenceDecoder) {
    bits.readBits(1);                         // low_delay_hrd_flag
  }
  bits.readBits(1);                           // pic_struct_present_flag
  if (!bits.readBits(1)) return null;         // bitstream_restriction_flag

  bits.readBits(1);              // motion_vectors_over_pic_boundaries_flag
  bits.readUnsignedExpGolomb();  // max_bytes_per_pic_denom
  bits.readUnsignedExpGolomb();  // max_bits_per_mb_denom
  bits.readUnsignedExpGolomb();  // log2_max_mv_length_horizontal
  bits.readUnsignedExpGolomb();  // log2_max_mv_length_vertical
  return bits.readUnsignedExpGolomb();               // max_num_reorder_frames
}

function skipHypotheticalReferenceDecoder(bits) {
  const codedPictureBufferCount = bits.readUnsignedExpGolomb() + 1;
  bits.readBits(8);                           // bit_rate_scale, cpb_size_scale
  for (let i = 0; i < codedPictureBufferCount; i++) {
    bits.readUnsignedExpGolomb();             // bit_rate_value_minus1
    bits.readUnsignedExpGolomb();             // cpb_size_value_minus1
    bits.readBits(1);                         // cbr_flag
  }
  bits.readBits(20);      // the four delay-length fields, five bits each
}

function skipScalingList(bits, entryCount) {
  let lastScale = 8;
  let nextScale = 8;
  for (let i = 0; i < entryCount; i++) {
    if (nextScale !== 0) {
      const deltaScale = bits.readSignedExpGolomb();
      nextScale = (lastScale + deltaScale + 256) % 256;
    }
    if (nextScale !== 0) lastScale = nextScale;
  }
}

// How many frames this stream's level lets the decoded picture buffer hold
// (H.264 §A.3.1). A stream can never reorder by more than this, so it is a
// legitimate — if loose — bound where the encoder declared none.
function h264MaximumDecodedPictureBufferFrames(
  profileIdc, constraintSet3Flag, levelIdc,
  pictureWidthInMacroblocks, frameHeightInMacroblocks
) {
  // Level 1b is written as level_idc 11 with constraint_set3_flag set, on the
  // profiles where that flag is not the "no reordering" signal handled above.
  const isLevel1b = levelIdc === 11 && constraintSet3Flag
    && (profileIdc === 66 || profileIdc === 77 || profileIdc === 88);
  const macroblocks = isLevel1b
    ? 396 : H264_MAX_DECODED_PICTURE_BUFFER_MACROBLOCKS.get(levelIdc);
  if (!macroblocks) return null;
  const macroblocksPerFrame = pictureWidthInMacroblocks * frameHeightInMacroblocks;
  if (!macroblocksPerFrame) return null;
  return Math.min(Math.floor(macroblocks / macroblocksPerFrame), 16);
}

// ==================================================================
// HEVC
// ==================================================================

// hvcC (ISO 14496-15 §8.3.3.1): a 22-byte head, then arrays of parameter-set
// NAL units grouped by type. The sequence parameter set is type 33.
function hevcReorderDepth(hvcC) {
  if (hvcC.length < 23) return null;
  let at = 22;
  const arrayCount = hvcC[at++];
  for (let array = 0; array < arrayCount; array++) {
    if (at + 3 > hvcC.length) return null;
    const nalUnitType = hvcC[at] & 0x3F;
    const nalUnitCount = (hvcC[at + 1] << 8) | hvcC[at + 2];
    at += 3;
    for (let unit = 0; unit < nalUnitCount; unit++) {
      if (at + 2 > hvcC.length) return null;
      const length = (hvcC[at] << 8) | hvcC[at + 1];
      at += 2;
      if (at + length > hvcC.length) return null;
      if (nalUnitType === HEVC_SEQUENCE_PARAMETER_SET_NAL_TYPE && length > 2) {
        // Skip the two-byte NAL header.
        return hevcReorderDepthFromSequenceParameterSet(
          removeEmulationPrevention(hvcC.subarray(at + 2, at + length)));
      }
      at += length;
    }
  }
  return null;
}

// Walk an HEVC sequence parameter set (ITU-T H.265 §7.3.2.2.1) to
// sps_max_num_reorder_pics. Unlike H.264 this field is mandatory and sits early,
// so the only real work is stepping over profile_tier_level.
function hevcReorderDepthFromSequenceParameterSet(rawByteSequence) {
  const bits = new BitstreamReader(rawByteSequence);
  bits.readBits(4);                                   // sps_video_parameter_set_id
  const maximumSubLayersMinusOne = bits.readBits(3);
  bits.readBits(1);                                // sps_temporal_id_nesting_flag
  skipProfileTierLevel(bits, maximumSubLayersMinusOne);
  bits.readUnsignedExpGolomb();                       // sps_seq_parameter_set_id
  const chromaFormatIdc = bits.readUnsignedExpGolomb();
  if (chromaFormatIdc === 3) bits.readBits(1);     // separate_colour_plane_flag
  bits.readUnsignedExpGolomb();                       // pic_width_in_luma_samples
  bits.readUnsignedExpGolomb();                      // pic_height_in_luma_samples
  if (bits.readBits(1)) {                             // conformance_window_flag
    for (let i = 0; i < 4; i++) bits.readUnsignedExpGolomb();
  }
  bits.readUnsignedExpGolomb();                       // bit_depth_luma_minus8
  bits.readUnsignedExpGolomb();                       // bit_depth_chroma_minus8
  bits.readUnsignedExpGolomb();               // log2_max_pic_order_cnt_lsb_minus4
  const perSubLayer = bits.readBits(1);
  // The bound that matters is the one for the highest temporal sub-layer, which
  // is the last entry written — every frame the file presents is in it.
  let reorderDepth = null;
  for (let i = perSubLayer ? 0 : maximumSubLayersMinusOne;
       i <= maximumSubLayersMinusOne; i++) {
    bits.readUnsignedExpGolomb();            // sps_max_dec_pic_buffering_minus1
    reorderDepth = bits.readUnsignedExpGolomb();      // sps_max_num_reorder_pics
    bits.readUnsignedExpGolomb();            // sps_max_latency_increase_plus1
  }
  return reorderDepth;
}

// profile_tier_level (H.265 §7.3.3), with profilePresentFlag always 1 as it is
// when called from a sequence parameter set. Nothing in it is needed here; the
// point is to land on the bit after it.
function skipProfileTierLevel(bits, maximumSubLayersMinusOne) {
  bits.skipBits(88);                     // the general profile and constraint block
  bits.readBits(8);                      // general_level_idc
  const profilePresent = [];
  const levelPresent = [];
  for (let i = 0; i < maximumSubLayersMinusOne; i++) {
    profilePresent.push(bits.readBits(1));
    levelPresent.push(bits.readBits(1));
  }
  if (maximumSubLayersMinusOne > 0) {
    bits.skipBits(2 * (8 - maximumSubLayersMinusOne));   // reserved_zero_2bits
  }
  for (let i = 0; i < maximumSubLayersMinusOne; i++) {
    if (profilePresent[i]) bits.skipBits(88);
    if (levelPresent[i]) bits.readBits(8);
  }
}

// ==================================================================
// Bitstream plumbing
// ==================================================================

// A NAL unit's payload has 0x03 stuffed into it wherever the encoded bytes would
// otherwise have spelled a start code (00 00 00/01/02/03). Undo that to get the
// raw byte sequence the syntax above is written against.
function removeEmulationPrevention(bytes) {
  // Nothing to undo in the common case; do not allocate for it.
  let stuffed = 0;
  for (let i = 2; i < bytes.length; i++) {
    if (bytes[i] === 0x03 && bytes[i - 1] === 0 && bytes[i - 2] === 0) stuffed++;
  }
  if (!stuffed) return bytes;
  const out = new Uint8Array(bytes.length - stuffed);
  let written = 0;
  let zeroRun = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (zeroRun === 2 && bytes[i] === 0x03) { zeroRun = 0; continue; }
    zeroRun = (bytes[i] === 0) ? zeroRun + 1 : 0;
    out[written++] = bytes[i];
  }
  return out.subarray(0, written);
}

// Most-significant-bit-first reader with the two exponential-Golomb forms the
// H.264 and H.265 syntax are written in. Running off the end throws, which the
// entry point turns into "this record cannot be read" — never into a guess.
class BitstreamReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.position = 0;
    this.bitCount = bytes.length * 8;
  }

  readBits(count) {
    let value = 0;
    for (let i = 0; i < count; i++) {
      if (this.position >= this.bitCount) throw new RangeError('bitstream ended');
      const bit = (this.bytes[this.position >> 3] >> (7 - (this.position & 7))) & 1;
      // Multiplication rather than a shift: 32-bit fields would otherwise turn
      // negative, and every value here is small enough to stay exact.
      value = value * 2 + bit;
      this.position++;
    }
    return value;
  }

  skipBits(count) {
    if (this.position + count > this.bitCount) throw new RangeError('bitstream ended');
    this.position += count;
  }

  // ue(v): a run of N zeros, a 1, then N more bits, worth 2^N - 1 plus those.
  readUnsignedExpGolomb() {
    let leadingZeros = 0;
    while (this.readBits(1) === 0) {
      leadingZeros++;
      // A valid field is at most 32 bits wide; a longer run means we have lost
      // our place in the syntax and everything after it would be invented.
      if (leadingZeros > 32) throw new RangeError('malformed exp-Golomb code');
    }
    if (leadingZeros === 0) return 0;
    return (2 ** leadingZeros - 1) + this.readBits(leadingZeros);
  }

  // se(v): the unsigned form folded into an alternating sequence 0, 1, -1, 2, ...
  readSignedExpGolomb() {
    const unsigned = this.readUnsignedExpGolomb();
    const magnitude = Math.ceil(unsigned / 2);
    return (unsigned % 2 === 0) ? -magnitude : magnitude;
  }
}
// Deciding which frames of a half-read container may be given display numbers.
//
// A container that stores frames in decode order can hand a host the opening of
// a clip long before its last byte arrives — but only under one promise, which
// is the whole reason this file is separate and small enough to check by eye:
//
//   Every frame number reported is exact and PERMANENT. The set of frames the
//   index is willing to report grows; what any one of them means never changes.
//
// A host may already have written an annotation against display frame 412. If
// 412 came to mean a different picture once more of the file had been read, this
// library would have committed exactly the silent off-by-one it exists to
// prevent. So a frame is published only once nothing still to be read — and
// nothing already read but not yet placed — can present before it.
//
// Both full-file passes that publish early (Matroska's cluster scan, and the
// fragmented-MP4 pass through mp4box) use the machinery here, so the two build
// the same table from the same reasoning and differ only in how they prove their
// watermark.

// The longest prefix of decode-order frames whose place on the display timeline
// is settled, or null when nothing new can be settled yet.
//
// timeAt(index)        presentation time of a frame, in decode order, in
//                      whatever unit the caller's watermarks are in
// frameCount           how many frames have been read so far
// from                 how many have already been published
// containerWatermark   the earliest presentation time anything STILL TO BE READ
//                      could carry — the caller's proof, and the only thing here
//                      that differs between containers
// certifiedWatermark   the watermark promised at the previous publish, so a
//                      caller cannot certify the same ground twice
//
// Two things could still displace a frame we hold: one we have not read, bounded
// by containerWatermark, and one we HAVE read but not yet handed over, which for
// a reordering codec can carry an earlier presentation time than a frame before
// it in decode order. The promise made at each cut point is the smaller of
// those, and the run grows while its own running maximum stays strictly below
// that promise.
function longestCertifiedRun(
  timeAt, frameCount, from, containerWatermark, certifiedWatermark
) {
  if (from >= frameCount) return null;
  if (!(containerWatermark > certifiedWatermark)) return null;

  // The earliest presentation time still in hand, from each possible cut point
  // backwards: suffixMinimum[i - from] is the smallest time over frames [i..).
  const suffixMinimum = new Float64Array(frameCount - from + 1);
  suffixMinimum[frameCount - from] = Infinity;
  for (let i = frameCount - 1; i >= from; i--) {
    suffixMinimum[i - from] = Math.min(timeAt(i), suffixMinimum[i - from + 1]);
  }

  let end = from;
  let runMaximum = -Infinity;
  let watermark = certifiedWatermark;
  while (end < frameCount) {
    const candidateMaximum = Math.max(runMaximum, timeAt(end));
    const promise = Math.min(containerWatermark, suffixMinimum[end + 1 - from]);
    if (!(candidateMaximum < promise)) break;
    runMaximum = candidateMaximum;
    watermark = promise;
    end++;
  }
  if (end === from) return null;
  return { end, watermark };
}

// The watermark a declared reorder depth proves, maintained as frames arrive.
//
// A stream that declares it reorders by at most N frames (see
// src/frame-reorder-bound.js) is saying that no frame may be preceded in decode
// order by more than N frames that follow it in presentation order. Read that
// backwards: once a frame has N + 1 frames at or after its own presentation time
// already in hand, a frame still to be read landing before it would have to
// displace all N + 1 of them, one more than the stream is allowed. So the
// (N + 1)-th largest presentation time read so far is a watermark — and, being
// counted in frames rather than in time, it is usually a far tighter one than
// anything a container proves on its own.
//
// The list never grows past N + 1 entries (16 or so at the very worst), so the
// insertion sort below is cheaper than any structure with a better asymptotic
// story would be.
class DeclaredReorderWatermark {
  // depth: the declared reorder depth, or null for a stream that declares none —
  // in which case this is inert and its watermark is always -Infinity.
  constructor(depth) {
    this.capacity = (depth === null || depth === undefined) ? 0 : depth + 1;
    this.largestTimes = [];
  }

  observe(time) {
    if (!this.capacity) return;
    const largest = this.largestTimes;
    if (largest.length === this.capacity && time <= largest[0]) return;
    let position = largest.length;
    while (position > 0 && largest[position - 1] > time) position--;
    largest.splice(position, 0, time);
    if (largest.length > this.capacity) largest.shift();
  }

  // -Infinity until N + 1 frames have been seen: with fewer in hand there is
  // nothing the declaration rules out.
  get watermark() {
    return (this.capacity && this.largestTimes.length === this.capacity)
      ? this.largestTimes[0] : -Infinity;
  }
}
// ==================================================================
// Matroska/WebM frame table — the second way to get real timestamps, and (since
// v2.2) a full decode table as well.
//
// mp4box only speaks ISOBMFF, so a WebM clip used to land on the assumed
// constant frame rate, and got silently wrong frame numbers whenever that
// assumption was wrong. It does not have to: Matroska stores every frame's
// presentation timestamp in plain sight (a cluster's Timestamp plus each
// block's signed 16-bit offset from it), so the table can be read without
// decoding a single frame — the same trick as the moov, just a different box
// layout.
//
// The one real difference is cost. Matroska has no central sample table: the
// timestamps live next to the frames, scattered across every cluster, and Cues
// indexes only keyframes. So there is no way to build the table without a
// sequential pass over the whole file. We read only element headers and skip
// every block's payload, so this is I/O plus a little arithmetic, never a
// decode — but the bytes still have to go past us. That is fast for a local
// File (disk speed) and as slow as the network for a URL, which is why the pass
// takes a deadline and the engine gives it one (see createBestEngine's
// indexTimeoutMilliseconds).
//
// Timestamps here are quantized by TimestampScale — 1 ms by default, so a 60fps
// clip's frames land on 0, 17, 33, 50 ms rather than exact sixtieths. That is
// not a loss of exactness for our purpose: the browser's own demuxer computes
// the `mediaTime` it reports from these very integers, so our table and its
// clock agree by construction, which is the only thing frame mapping needs.
//
// WHY THIS PASS ALSO RECORDS BYTE RANGES. The scan walks past every block
// header on its way through the file, and a block header is exactly where the
// frame's byte range and its keyframe flag are. Reading the timestamp and
// throwing the other two away cost WebM and MKV the WebCodecs engine entirely:
// they got frame-exact <video> playback and nothing else — no named-frame pixels
// (bitmapForFrame), no engine-owned clock, and on WebKit, which demuxes no
// Matroska at all, no playback whatsoever for an MKV this parser had just
// indexed perfectly. So the pass now builds the ISOBMFF-shaped decode table too
// (offset, size, isSync per frame, in decode order), and buildMatroskaDecoderConfig
// turns the track's CodecID and CodecPrivate into a WebCodecs decoder
// configuration. Both are nearly free on top of a pass that was already touching
// every block header; the only extra read is the first keyframe's opening bytes
// for a VP9 track, whose profile and bit depth live in the frame itself.
//
// A codec we cannot honestly configure yields no decoderConfig, which leaves the
// clip exactly where it was before: frame-exact on the <video> element. Unlike
// AVI (WebCodecs or nothing), Matroska always has that tier to fall back to, so
// this parser never has to guess at a configuration to keep a clip playable.
// ==================================================================

// Element IDs, stored with their EBML length marker, exactly as they appear in
// the file (so `0xA3`, not `0x23`).
const EBML_ID = {
  header: 0x1A45DFA3,
  segment: 0x18538067,
  seekHead: 0x114D9B74,
  info: 0x1549A966,
  timestampScale: 0x2AD7B1,
  duration: 0x4489,
  tracks: 0x1654AE6B,
  trackEntry: 0xAE,
  trackNumber: 0xD7,
  trackType: 0x83,
  defaultDuration: 0x23E383,
  video: 0xE0,
  pixelWidth: 0xB0,
  pixelHeight: 0xBA,
  displayWidth: 0x54B0,
  displayHeight: 0x54BA,
  displayUnit: 0x54B2,
  codecId: 0x86,
  codecPrivate: 0x63A2,
  cluster: 0x1F43B675,
  clusterTimestamp: 0xE7,
  simpleBlock: 0xA3,
  blockGroup: 0xA0,
  block: 0xA1,
  referenceBlock: 0xFB,
  cues: 0x1C53BB6B,
  chapters: 0x1043A770,
  tags: 0x1254C367,
  attachments: 0x1941A469,
};

// The elements that live directly under the Segment. A cluster written with an
// unknown size (streamed files do this) ends where the next one of these
// begins, so this set is how we find the end of it.
const EBML_SEGMENT_LEVEL_IDS = new Set([
  EBML_ID.seekHead, EBML_ID.info, EBML_ID.tracks, EBML_ID.cluster,
  EBML_ID.cues, EBML_ID.chapters, EBML_ID.tags, EBML_ID.attachments,
]);

const MATROSKA_TRACK_TYPE_VIDEO = 1;

// A block's timestamp is its cluster's plus a SIGNED 16-BIT offset, so the
// earliest presentation time a block of the cluster starting at T can carry is
// T - 32768 ticks. Nothing in the format ties that offset to the cluster's own
// span, so this — not any observation about how muxers actually lay clusters out
// — is what bounds how far back a frame we have not read yet could present.
const MATROSKA_MAXIMUM_BLOCK_TIMESTAMP_OFFSET = 32768;

// Codecs with no presentation reordering: their frames are stored in the order
// they are shown, so a block's timestamp can never fall below one already read.
// VP8 has no B-frames at all, and VP9's altref frames are hidden inside
// superframes rather than reordered for display. That is a property of the
// codecs, not a habit of muxers, which is why it is safe to certify a frame the
// moment the next one is read instead of waiting out the 32768-tick window
// above. Everything else (H.264, HEVC, AV1 in Matroska) can reorder.
function matroskaCodecHasNoPresentationReordering(codecId) {
  return codecId === 'V_VP8' || codecId === 'V_VP9';
}

// Thrown when the pass runs out of its time (or byte) budget. Named so a caller
// can tell "this clip is too big to index in the time you gave me" (fall back to
// the declared frame rate, nothing is wrong) from "this file is malformed".
class IndexBudgetExceededError extends Error {
  constructor(message) { super(message); this.name = 'IndexBudgetExceededError'; }
}

// A forward-only byte cursor over a range reader, holding one chunk at a time.
// Skipping a block's payload costs nothing: it moves the position, and the next
// read that needs bytes refetches from wherever the position now is.
class SequentialByteCursor {
  constructor(reader, options = {}) {
    this.reader = reader;
    this.size = reader.size;
    this.position = 0;
    this.buffer = new Uint8Array(0);
    this.bufferStart = 0;
    this.chunkBytes = options.chunkBytes || (1 << 20);   // 1 MB
    // Called before every refill: where the budget is checked and the event loop
    // is let breathe, so a long pass cannot freeze the host page.
    this.beforeRefill = options.beforeRefill || null;
  }

  get atEnd() { return this.position >= this.size; }

  _buffered() {
    const count = this.bufferStart + this.buffer.length - this.position;
    return count > 0 ? count : 0;
  }

  // Guarantee `count` bytes are readable at the cursor.
  async ensure(count) {
    if (this._buffered() >= count) return;
    if (this.beforeRefill) await this.beforeRefill();
    const start = this.position;
    const end = Math.min(this.size, start + Math.max(count, this.chunkBytes));
    if (end - start < count) throw new Error('unexpected end of file');
    this.buffer = new Uint8Array(await this.reader.read(start, end - 1));
    this.bufferStart = start;
    if (this.buffer.length < count) throw new Error('unexpected end of file');
  }

  // Byte at `offset` from the cursor. Only valid for bytes ensure() has covered.
  peek(offset) { return this.buffer[this.position - this.bufferStart + offset]; }
  advance(count) { this.position += count; }
}

// An element ID: the leading-zero count of the first byte gives its length (1-4
// bytes) and the marker bits stay in the value.
async function readEbmlId(cursor) {
  await cursor.ensure(1);
  const first = cursor.peek(0);
  if (first === 0) throw new Error('invalid EBML element id');
  let length = 1;
  for (let mask = 0x80; !(first & mask); mask >>= 1) length++;
  if (length > 4) throw new Error('invalid EBML element id');
  await cursor.ensure(length);
  let value = 0;
  for (let i = 0; i < length; i++) value = value * 256 + cursor.peek(i);
  cursor.advance(length);
  return value;
}

// A variable-length integer: same length encoding as an ID, but the marker bit
// is stripped from the value. An all-ones value means "unknown size" (a master
// element whose length the writer did not know), reported as null.
async function readEbmlVariableInt(cursor) {
  await cursor.ensure(1);
  const first = cursor.peek(0);
  if (first === 0) throw new Error('invalid EBML variable-length integer');
  let length = 1;
  for (let mask = 0x80; !(first & mask); mask >>= 1) length++;
  await cursor.ensure(length);
  let value = first & (0xFF >> length);
  let allOnes = value === (0xFF >> length);
  for (let i = 1; i < length; i++) {
    const byte = cursor.peek(i);
    if (byte !== 0xFF) allOnes = false;
    value = value * 256 + byte;
  }
  cursor.advance(length);
  return allOnes ? null : value;
}

// An IEEE float element (Matroska writes Duration as one, 4 or 8 bytes wide).
// Anything else is not a float this format defines, so it reads as absent.
async function readEbmlFloat(cursor, byteCount) {
  if (byteCount !== 4 && byteCount !== 8) {
    cursor.advance(byteCount);
    return 0;
  }
  const bytes = await readEbmlBytes(cursor, byteCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, byteCount);
  return byteCount === 4 ? view.getFloat32(0) : view.getFloat64(0);
}

async function readEbmlUnsigned(cursor, byteCount) {
  await cursor.ensure(byteCount);
  let value = 0;
  for (let i = 0; i < byteCount; i++) value = value * 256 + cursor.peek(i);
  cursor.advance(byteCount);
  return value;
}

// An element's raw bytes, copied out of the cursor's buffer. Used for
// CodecPrivate (the avcC/hvcC/av1C the decoder configuration is built from),
// which is a few hundred bytes at most — the copy is deliberate, so the bytes
// outlive the buffer the next refill overwrites.
async function readEbmlBytes(cursor, byteCount) {
  await cursor.ensure(byteCount);
  const bytes = new Uint8Array(byteCount);
  for (let i = 0; i < byteCount; i++) bytes[i] = cursor.peek(i);
  cursor.advance(byteCount);
  return bytes;
}

// An ASCII element (CodecID, e.g. 'V_VP9'), with any trailing padding zeros
// dropped — Matroska allows a writer to pad a string element out.
async function readEbmlString(cursor, byteCount) {
  const bytes = await readEbmlBytes(cursor, byteCount);
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  return String.fromCharCode(...bytes.subarray(0, end));
}

// A progress report for a WebM index pass, handed to options.onProgress. The
// only long-running index (an MP4's moov is a handful of range reads whatever
// the clip's length), so this is where a "please wait" indicator earns its
// keep. Shape:
//   { bytesRead, totalBytes,   // of the sequential pass
//     fraction,                // bytesRead / totalBytes, 0..1
//     elapsedMs,               // since the pass began
//     etaMs,                   // estimated time remaining, from the average
//                              //   rate so far (0 at the very start and the end)
//     framesFound }            // video frames indexed so far
// Format one for display with formatProgress().
function formatProgress(progress) {
  const percent = Math.round((progress.fraction || 0) * 100);
  if (progress.fraction >= 1 || !(progress.etaMs > 0)) return `Indexing… ${percent}%`;
  const seconds = Math.max(1, Math.round(progress.etaMs / 1000));
  return `Indexing… ${percent}% (~${seconds}s left)`;
}

// Read the frame table of the file's first video track: every frame's
// presentation timestamp, byte range, and keyframe flag, plus the track's codec
// and a WebCodecs decoder configuration where we can build one honestly.
//
// options.timeoutMilliseconds  give up after this long (Infinity: never)
// options.maxBytes             refuse a file bigger than this (Infinity: any)
// options.onProgress           called ~once per megabyte with a progress report
//                              (see formatProgress) during the pass, and once
//                              more at 100% when it finishes. A throw from it is
//                              swallowed so a buggy indicator cannot abort a load.
// options.onFramesCertified    called during the pass with each next contiguous
//                              run of decode-order frames whose place on the
//                              display timeline is settled, as
//                              (frames, watermarkTicks, decoderConfig). The
//                              promise it carries: NO frame still to come, read
//                              or unread, presents before watermarkTicks. A
//                              throw from it DOES abort the pass — this one is
//                              load-bearing, not an indicator.
// options.maximumFrameReorderSeconds
//                              how far a codec that reorders may be assumed to
//                              reorder, tightening the provable 32768-tick bound
//                              for onFramesCertified. An ASSERTION about the
//                              file, not a fact read from it; leave it out to
//                              certify only what the container proves.
//
// Returns:
//   { presentationTimes,      // seconds, file (decode) order
//     frames,                 // decode order: {offset, size, isSync, ticks},
//                             //   offset/size being the frame's own bytes in
//                             //   the file, ticks its timestamp in timescale units
//     timescale,              // ticks per second (1000 for the default 1 ms scale)
//     defaultFrameDuration,   // seconds, from DefaultDuration (0 if absent)
//     videoWidth, videoHeight,
//     pixelAspectRatio,       // width ÷ height of one stored pixel (1 = square)
//     codecId,                // Matroska CodecID, e.g. 'V_VP9'
//     decoderConfig }         // WebCodecs configuration, or null for a codec we
//                             //   cannot configure (the clip then plays through
//                             //   the <video> element, as it always did)
//
// Throws IndexBudgetExceededError when it runs out of budget, and a plain Error
// when the file is not one we can read.
async function readMatroskaFrameTable(reader, options = {}) {
  const timeoutMilliseconds = (options.timeoutMilliseconds === undefined)
    ? Infinity : options.timeoutMilliseconds;
  const maxBytes = (options.maxBytes === undefined) ? Infinity : options.maxBytes;
  if (reader.size > maxBytes) {
    throw new IndexBudgetExceededError(
      `WebM is ${reader.size} bytes; indexing it means reading all of them, and `
      + `the caller's limit is ${maxBytes}`);
  }
  if (!(timeoutMilliseconds > 0)) {
    throw new IndexBudgetExceededError('no time allowed to index this WebM');
  }

  const onProgress = (typeof options.onProgress === 'function') ? options.onProgress : null;

  const startedAt = performance.now();
  let lastYieldedAt = startedAt;
  const state = {
    timestampScaleSeconds: 1e6 / 1e9,   // TimestampScale defaults to 1 ms
    // Info/Duration, in timestamp-scale units, or 0 when the file states none.
    // A claim about the clip's length, never a source of frame numbers.
    declaredDurationTicks: 0,
    videoTrackNumber: null,
    defaultFrameDuration: 0,
    videoWidth: 0,
    videoHeight: 0,
    pixelAspectRatio: 1,
    codecId: '',
    codecPrivate: null,
    clusterTimestamp: 0,
    // A Cluster's Timestamp is mandatory and has to arrive before the blocks it
    // times. Without this flag a cluster missing one would silently time its
    // frames from zero — a whole cluster landing on top of the opening seconds
    // of the clip, which sorts into a plausible-looking and completely wrong
    // table. Reset per cluster; readMatroskaBlock refuses if it is still false.
    clusterTimestampSeen: false,
    // Decode order, one entry per video frame: its timestamp in timescale ticks
    // (integer, exactly as the container writes it) and the byte range of its
    // encoded data, which the WebCodecs engine later fetches on demand.
    frames: [],
    // How many of those frames have been handed to onFramesCertified, and the
    // presentation time (ticks) that was promised when the last of them went out:
    // no frame still to come — read or unread — presents before it.
    certifiedFrameCount: 0,
    certifiedWatermarkTicks: -Infinity,
    // Cleared the first time a block's timestamp falls below its predecessor's,
    // which for a codec that does not reorder means the file is not what it says
    // it is. The certified watermark then drops back to the conservative
    // cluster-based bound rather than trusting the codec's promise.
    blocksAreInPresentationOrder: true,
    lastBlockTicks: -Infinity,
    // The watermark this bitstream's own declared reorder depth proves, kept up
    // to date as blocks are read. Replaced when Tracks is read (before any block
    // can arrive) with one that knows the track's depth; inert until then, and
    // inert for good on a codec that declares nothing.
    declaredReorderWatermark: new DeclaredReorderWatermark(null),
  };

  // Build and hand a progress report to onProgress, never letting the indicator
  // take the pass down with it. bytesRead is the cursor position — where the
  // next refill will read from, i.e. how far the pass has consumed.
  const report = (bytesRead) => {
    if (!onProgress) return;
    const elapsedMs = performance.now() - startedAt;
    const fraction = reader.size ? Math.min(1, bytesRead / reader.size) : 1;
    // ETA from the average rate over the pass so far — naturally smoothed, and
    // 0 at the ends where a remaining-time estimate is meaningless or noisy.
    const etaMs = (fraction > 0 && fraction < 1) ? elapsedMs * (1 - fraction) / fraction : 0;
    try {
      onProgress({
        bytesRead, totalBytes: reader.size, fraction, elapsedMs, etaMs,
        framesFound: state.frames.length,
      });
    } catch (progressError) {
      // An indicator that throws is the host's bug, not ours; keep indexing.
    }
  };

  // Publishing a certified prefix means committing to a decoder configuration
  // before the whole file has been read, and it must be the SAME configuration
  // the finished pass would have produced — the tier is chosen from it, and a
  // configuration that changed afterwards would mean the tier was chosen on
  // incomplete information. Everything it needs is known from Tracks except for
  // VP9, which keeps its profile and bit depth in the first keyframe (one small
  // read, below) and takes its level from the frame rate. So a VP9 track that
  // declares no DefaultDuration cannot be pinned early: its level would be read
  // off however much of the clip had gone past, which is not necessarily the
  // level of the whole clip. Such a track indexes in one shot, as before.
  const onFramesCertified = (typeof options.onFramesCertified === 'function')
    ? options.onFramesCertified : null;
  let pinnedDecoderConfig = null;
  let decoderConfigCanBePinned = true;
  const pinDecoderConfig = async () => {
    if (pinnedDecoderConfig || !decoderConfigCanBePinned) return pinnedDecoderConfig;
    if (state.videoTrackNumber === null || !state.frames.length) return null;
    if (state.codecId === 'V_VP9' && !(state.defaultFrameDuration > 0)) {
      decoderConfigCanBePinned = false;
      return null;
    }
    let firstKeyframeBytes = null;
    if (needsFirstKeyframeBytes(state.codecId)) {
      const keyframe = state.frames.find((frame) => frame.isSync);
      if (!keyframe) return null;   // no keyframe read yet; try again next chunk
      firstKeyframeBytes = await readFirstKeyframeBytes(reader, keyframe);
    }
    pinnedDecoderConfig = buildMatroskaDecoderConfig({
      codecId: state.codecId,
      codecPrivate: state.codecPrivate,
      videoWidth: state.videoWidth,
      videoHeight: state.videoHeight,
      firstKeyframeBytes,
      frameRate: estimateFrameRate([], state.defaultFrameDuration),
    });
    // A codec we cannot configure has no WebCodecs tier to publish a prefix
    // into; the clip still indexes in one shot for the <video> element.
    if (!pinnedDecoderConfig) decoderConfigCanBePinned = false;
    return pinnedDecoderConfig;
  };

  // How far a reordering codec is allowed to reorder. Absent an assertion from
  // the caller, the only honest answer is the widest offset a block can carry.
  const reorderGuardTicks = (options.maximumFrameReorderSeconds > 0)
    ? Math.ceil(options.maximumFrameReorderSeconds / state.timestampScaleSeconds)
    : MATROSKA_MAXIMUM_BLOCK_TIMESTAMP_OFFSET;

  const certifyFrames = async () => {
    if (!onFramesCertified || !decoderConfigCanBePinned) return;
    if (!await pinDecoderConfig()) return;
    const certified = nextCertifiedRun(state, reorderGuardTicks);
    if (!certified) return;
    state.certifiedFrameCount = certified.end;
    state.certifiedWatermarkTicks = certified.watermarkTicks;
    onFramesCertified(certified.frames, certified.watermarkTicks, {
      decoderConfig: pinnedDecoderConfig,
      timescale: 1 / state.timestampScaleSeconds,
      defaultFrameDuration: state.defaultFrameDuration,
      declaredDuration: state.declaredDurationTicks * state.timestampScaleSeconds,
      videoWidth: state.videoWidth,
      videoHeight: state.videoHeight,
      pixelAspectRatio: state.pixelAspectRatio,
      codecId: state.codecId,
    });
  };

  const cursor = new SequentialByteCursor(reader, {
    // How many bytes each refill fetches (default 1 MB), which is also the
    // granularity of the onProgress ticks. Exposed mostly so a test can force
    // many ticks over a small clip; a real host might shrink it on a slow link
    // to report progress more often.
    chunkBytes: options.chunkBytes,
    beforeRefill: async () => {
      const now = performance.now();
      if (now - startedAt > timeoutMilliseconds) {
        throw new IndexBudgetExceededError(
          `indexing this WebM did not finish within ${timeoutMilliseconds} ms `
          + `(read ${cursor.position} of ${reader.size} bytes)`);
      }
      // A refill is one megabyte of progress: report it before fetching the next
      // chunk (the yield below then lets the host repaint its indicator).
      report(cursor.position);
      // Everything read since the last chunk whose display position is now
      // settled goes out here, so a host can start naming and showing frames
      // while the rest of the file is still going past.
      await certifyFrames();
      // Yield to a read the host is actually waiting on (a decode of a frame
      // near the playhead) before taking the next megabyte for ourselves: this
      // pass is bulk throughput, that one is latency.
      await awaitPriorityReadsQuiet();
      // Hand the event loop a turn every so often. Awaiting the read itself
      // usually does this, but a fast local File can resolve quickly enough to
      // starve rendering for the length of the pass.
      if (now - lastYieldedAt > 16) {
        lastYieldedAt = now;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
  });

  if (await readEbmlId(cursor) !== EBML_ID.header) {
    throw new Error('not an EBML file');
  }
  const headerSize = await readEbmlVariableInt(cursor);
  if (headerSize === null) throw new Error('EBML header has no size');
  cursor.advance(headerSize);

  while (!cursor.atEnd) {
    const id = await readEbmlId(cursor);
    const size = await readEbmlVariableInt(cursor);
    const contentStart = cursor.position;
    if (id === EBML_ID.segment) {
      const end = (size === null) ? Infinity : contentStart + size;
      await readMatroskaSegment(cursor, end, state);
      if (size === null) break;   // an unknown-size Segment runs to the end
    }
    if (size === null) throw new Error('unknown-size element outside a Segment');
    cursor.position = contentStart + size;
  }

  if (!state.frames.length) {
    throw new Error('no video frames found in this WebM');
  }
  report(reader.size);   // a final 100% tick, so the host can settle the bar

  const presentationTimes =
    state.frames.map((frame) => frame.ticks * state.timestampScaleSeconds);

  // A configuration pinned early is the one this clip has been indexed under and
  // the one the decoder is already running, so it stands. Otherwise build it now,
  // the way this pass always has.
  let decoderConfig = pinnedDecoderConfig;
  if (!decoderConfig) {
    // VP9 writes no CodecPrivate in practice, and its profile and bit depth are
    // needed for the codec string — they live in the first keyframe's own
    // uncompressed header, so fetch just its opening bytes. One small read, after
    // a pass that has already been over the whole file.
    let firstKeyframeBytes = null;
    if (needsFirstKeyframeBytes(state.codecId)) {
      const keyframe = state.frames.find((frame) => frame.isSync) || state.frames[0];
      firstKeyframeBytes = await readFirstKeyframeBytes(reader, keyframe);
    }
    decoderConfig = buildMatroskaDecoderConfig({
      codecId: state.codecId,
      codecPrivate: state.codecPrivate,
      videoWidth: state.videoWidth,
      videoHeight: state.videoHeight,
      firstKeyframeBytes,
      frameRate: estimateFrameRate(presentationTimes, state.defaultFrameDuration),
    });
  }

  return {
    presentationTimes,
    frames: state.frames,
    timescale: 1 / state.timestampScaleSeconds,
    defaultFrameDuration: state.defaultFrameDuration,
    // What the file SAYS it runs to (Info/Duration), 0 when it says nothing.
    declaredDuration: state.declaredDurationTicks * state.timestampScaleSeconds,
    videoWidth: state.videoWidth,
    videoHeight: state.videoHeight,
    pixelAspectRatio: state.pixelAspectRatio,
    codecId: state.codecId,
    decoderConfig,
    // How many frames went out through onFramesCertified. The rest are in
    // `frames` as always; a caller that took the certified ones as they came
    // knows to pick up from here.
    certifiedFrameCount: state.certifiedFrameCount,
  };
}

// The opening bytes of a frame — enough of a VP9 keyframe's uncompressed header
// to read its profile and bit depth out of.
async function readFirstKeyframeBytes(reader, keyframe) {
  const wanted = Math.min(keyframe.size, VP9_HEADER_PROBE_BYTES);
  if (wanted <= 0) return null;
  return new Uint8Array(
    await reader.read(keyframe.offset, keyframe.offset + wanted - 1));
}

// The next contiguous run of decode-order frames whose place on the display
// timeline is settled, or null when nothing new can be settled yet. The run
// itself is found by longestCertifiedRun; what this adds is the Matroska-shaped
// proof of how early an unread block could present.
//
// There are up to two such proofs, and since both are proofs, the better of them
// is taken.
//
// What the CONTAINER proves:
//   * a codec that does not reorder settles a frame as soon as the next one is
//     read, because storage order IS presentation order;
//   * otherwise the earliest time an unread block can carry is the current
//     cluster's timestamp minus the widest offset a block can hold (or minus the
//     caller's asserted reorder bound, where it gave one).
//
// What the BITSTREAM proves, where the stream declares a reorder depth: see
// DeclaredReorderWatermark. It is counted in frames rather than in the
// 32768-tick window, so for H.264 and HEVC it is the difference between a
// handful of frames of lag and half a minute of it.
function nextCertifiedRun(state, reorderGuardTicks) {
  const containerWatermark = Math.max(
    (matroskaCodecHasNoPresentationReordering(state.codecId) && state.blocksAreInPresentationOrder)
      ? state.lastBlockTicks
      : state.clusterTimestamp - reorderGuardTicks,
    state.declaredReorderWatermark.watermark);

  const run = longestCertifiedRun(
    (index) => state.frames[index].ticks,
    state.frames.length, state.certifiedFrameCount,
    containerWatermark, state.certifiedWatermarkTicks);
  if (!run) return null;
  return {
    frames: state.frames.slice(state.certifiedFrameCount, run.end),
    end: run.end,
    watermarkTicks: run.watermark,
  };
}

// Frames per second, for the one place a codec string needs it (a VP9 level is
// defined by luma samples per second as well as per picture). DefaultDuration is
// authoritative when the track declares it; otherwise the average over the
// clip's own timestamps, which is what a variable-rate clip's level should be
// judged on anyway. Falls back to 30 for a single-frame clip.
function estimateFrameRate(presentationTimes, defaultFrameDuration) {
  if (defaultFrameDuration > 0) return 1 / defaultFrameDuration;
  const count = presentationTimes.length;
  if (count < 2) return 30;
  const span = presentationTimes[count - 1] - presentationTimes[0];
  return span > 0 ? (count - 1) / span : 30;
}

async function readMatroskaSegment(cursor, end, state) {
  while (cursor.position < end && !cursor.atEnd) {
    const id = await readEbmlId(cursor);
    const size = await readEbmlVariableInt(cursor);
    const contentStart = cursor.position;
    const contentEnd = (size === null) ? Infinity : contentStart + size;

    if (id === EBML_ID.info) await readMatroskaInfo(cursor, contentEnd, state);
    else if (id === EBML_ID.tracks) await readMatroskaTracks(cursor, contentEnd, state);
    else if (id === EBML_ID.cluster) await readMatroskaCluster(cursor, contentEnd, state);

    if (size === null) {
      // Only a cluster may have an unknown size here, and reading it leaves the
      // cursor on whatever element ended it.
      if (id !== EBML_ID.cluster) throw new Error('unknown-size element in Segment');
    } else {
      cursor.position = contentEnd;   // skip whatever we did not care about
    }
  }
}

async function readMatroskaInfo(cursor, end, state) {
  while (cursor.position < end && !cursor.atEnd) {
    const id = await readEbmlId(cursor);
    const size = await readEbmlVariableInt(cursor);
    if (size === null) throw new Error('unknown-size element in Info');
    const contentStart = cursor.position;
    if (id === EBML_ID.timestampScale) {
      // Nanoseconds per timestamp tick.
      state.timestampScaleSeconds = (await readEbmlUnsigned(cursor, size)) / 1e9;
    } else if (id === EBML_ID.duration) {
      // A float, in timestamp-scale units. Only a CLAIM about how long the clip
      // runs — it names no frame and is never mapped from. It exists so a host
      // watching an index grow can size a scrubber against the whole clip
      // instead of a track that stretches under the cursor.
      state.declaredDurationTicks = await readEbmlFloat(cursor, size);
    }
    cursor.position = contentStart + size;
  }
}

async function readMatroskaTracks(cursor, end, state) {
  while (cursor.position < end && !cursor.atEnd) {
    const id = await readEbmlId(cursor);
    const size = await readEbmlVariableInt(cursor);
    if (size === null) throw new Error('unknown-size element in Tracks');
    const contentStart = cursor.position;
    if (id === EBML_ID.trackEntry && state.videoTrackNumber === null) {
      await readMatroskaTrackEntry(cursor, contentStart + size, state);
    }
    cursor.position = contentStart + size;
  }
}

// DisplayUnit 4 is "unknown": the DisplayWidth/DisplayHeight pair then states
// no shape at all. Units 0 (pixels), 1 (centimeters), 2 (inches) and 3 (a bare
// aspect ratio) all make DisplayWidth ÷ DisplayHeight the picture's shape.
const MATROSKA_DISPLAY_UNIT_UNKNOWN = 4;

// Width ÷ height of one stored pixel, from a track's Video element. Matroska
// says it indirectly: PixelWidth × PixelHeight is what is stored and
// DisplayWidth × DisplayHeight the shape to show it at, each display field
// defaulting to its pixel counterpart when absent (so a track that states
// neither is square). PixelCrop is not applied — the engine presents the whole
// stored frame — so the ratio is taken against the uncropped pixel counts.
function matroskaPixelAspectRatio(
  pixelWidth, pixelHeight, displayWidth, displayHeight, displayUnit = 0) {
  if (!(pixelWidth > 0) || !(pixelHeight > 0)) return 1;
  if (displayUnit === MATROSKA_DISPLAY_UNIT_UNKNOWN) return 1;
  const shownWidth = displayWidth > 0 ? displayWidth : pixelWidth;
  const shownHeight = displayHeight > 0 ? displayHeight : pixelHeight;
  return (shownWidth / shownHeight) / (pixelWidth / pixelHeight);
}

// Take the first video track, and only if it is a video track: a WebM whose
// first TrackEntry is audio must not have its audio packets counted as frames.
async function readMatroskaTrackEntry(cursor, end, state) {
  let trackNumber = null, trackType = null;
  let defaultDuration = 0, width = 0, height = 0;
  let displayWidth = 0, displayHeight = 0, displayUnit = 0;
  let codecId = '', codecPrivate = null;

  while (cursor.position < end && !cursor.atEnd) {
    const id = await readEbmlId(cursor);
    const size = await readEbmlVariableInt(cursor);
    if (size === null) throw new Error('unknown-size element in TrackEntry');
    const contentStart = cursor.position;

    if (id === EBML_ID.trackNumber) trackNumber = await readEbmlUnsigned(cursor, size);
    else if (id === EBML_ID.trackType) trackType = await readEbmlUnsigned(cursor, size);
    else if (id === EBML_ID.codecId) codecId = await readEbmlString(cursor, size);
    else if (id === EBML_ID.codecPrivate) codecPrivate = await readEbmlBytes(cursor, size);
    else if (id === EBML_ID.defaultDuration) {
      defaultDuration = (await readEbmlUnsigned(cursor, size)) / 1e9;   // ns
    } else if (id === EBML_ID.video) {
      const videoEnd = contentStart + size;
      while (cursor.position < videoEnd && !cursor.atEnd) {
        const videoId = await readEbmlId(cursor);
        const videoSize = await readEbmlVariableInt(cursor);
        if (videoSize === null) throw new Error('unknown-size element in Video');
        const videoContentStart = cursor.position;
        if (videoId === EBML_ID.pixelWidth) width = await readEbmlUnsigned(cursor, videoSize);
        else if (videoId === EBML_ID.pixelHeight) height = await readEbmlUnsigned(cursor, videoSize);
        else if (videoId === EBML_ID.displayWidth) displayWidth = await readEbmlUnsigned(cursor, videoSize);
        else if (videoId === EBML_ID.displayHeight) displayHeight = await readEbmlUnsigned(cursor, videoSize);
        else if (videoId === EBML_ID.displayUnit) displayUnit = await readEbmlUnsigned(cursor, videoSize);
        cursor.position = videoContentStart + videoSize;
      }
    }
    cursor.position = contentStart + size;
  }

  if (trackType !== MATROSKA_TRACK_TYPE_VIDEO || trackNumber === null) return;
  state.videoTrackNumber = trackNumber;
  state.defaultFrameDuration = defaultDuration;
  state.videoWidth = width;
  state.videoHeight = height;
  state.pixelAspectRatio = matroskaPixelAspectRatio(
    width, height, displayWidth, displayHeight, displayUnit);
  state.codecId = codecId;
  state.codecPrivate = codecPrivate;
  // Read once, here, because it has to be known before the first block is
  // recorded: from that point on every block updates the running list of latest
  // presentation times the bound is applied to (see DeclaredReorderWatermark).
  state.declaredReorderWatermark =
    new DeclaredReorderWatermark(matroskaReorderDepth(codecId, codecPrivate));
}

// The bitstream's own statement of how far it reorders, in frames, for the two
// Matroska codecs that carry one. Null for everything else — VP8 and VP9 do not
// reorder at all and are certified by a stronger rule, and neither an AV1
// sequence header nor a VFW-wrapped oddity declares anything of the kind.
function matroskaReorderDepth(codecId, codecPrivate) {
  if (codecId === 'V_MPEG4/ISO/AVC') {
    return declaredFrameReorderDepth('avcC', codecPrivate);
  }
  if (codecId === 'V_MPEGH/ISO/HEVC') {
    return declaredFrameReorderDepth('hvcC', codecPrivate);
  }
  return null;
}

async function readMatroskaCluster(cursor, end, state) {
  state.clusterTimestamp = 0;
  state.clusterTimestampSeen = false;
  while (cursor.position < end && !cursor.atEnd) {
    const idStart = cursor.position;
    const id = await readEbmlId(cursor);
    // An unknown-size cluster ends where the next Segment-level element starts:
    // put that element back for our caller to read.
    if (end === Infinity && EBML_SEGMENT_LEVEL_IDS.has(id)) {
      cursor.position = idStart;
      return;
    }
    const size = await readEbmlVariableInt(cursor);
    if (size === null) throw new Error('unknown-size element in Cluster');
    const contentStart = cursor.position;

    if (id === EBML_ID.clusterTimestamp) {
      state.clusterTimestamp = await readEbmlUnsigned(cursor, size);
      state.clusterTimestampSeen = true;
    } else if (id === EBML_ID.simpleBlock) {
      // A SimpleBlock says outright whether it is a keyframe, in the top bit of
      // its flags byte.
      await readMatroskaBlock(cursor, contentStart + size, state, null);
    } else if (id === EBML_ID.blockGroup) {
      // A BlockGroup wraps a Block plus its references. The Block's header is
      // laid out exactly like a SimpleBlock's but carries NO keyframe flag —
      // what marks a BlockGroup's frame as a delta is the presence of a
      // ReferenceBlock beside it, which may appear either side of the Block. So
      // record the frame first and settle its keyframe flag once the whole group
      // has been read.
      const groupEnd = contentStart + size;
      let frameIndex = -1;
      let sawReferenceBlock = false;
      while (cursor.position < groupEnd && !cursor.atEnd) {
        const childId = await readEbmlId(cursor);
        const childSize = await readEbmlVariableInt(cursor);
        if (childSize === null) throw new Error('unknown-size element in BlockGroup');
        const childStart = cursor.position;
        if (childId === EBML_ID.block) {
          frameIndex = await readMatroskaBlock(cursor, childStart + childSize, state, false);
        } else if (childId === EBML_ID.referenceBlock) {
          sawReferenceBlock = true;
        }
        cursor.position = childStart + childSize;
      }
      if (frameIndex >= 0 && !sawReferenceBlock) state.frames[frameIndex].isSync = true;
    }
    cursor.position = contentStart + size;
  }
}

// ==================================================================
// From a Matroska track to a WebCodecs decoder configuration.
//
// Matroska names its codec in CodecID and carries whatever out-of-band setup the
// decoder needs in CodecPrivate — for H.264 and HEVC that is literally the same
// `avcC` / `hvcC` bytes an MP4 carries (so frames are length-prefixed here too,
// and need no Annex B conversion, unlike AVI), and for AV1 the `av1C` record.
// VP8 and VP9 carry no setup at all: their frames are self-describing.
//
// What WebCodecs additionally wants is a fully qualified codec STRING, and that
// is the only real work: 'vp9' is not a valid VideoDecoder codec, 'vp09.00.31.08'
// is, and the profile, level, and bit depth in it have to be right. Getting one
// wrong is not a cosmetic error — an over-claimed profile is exactly the
// dishonest-yes shape this library exists to avoid — so every field below is READ
// from the bitstream or the setup record, never assumed, and a codec we cannot
// read all of yields null. Null is a safe answer here in a way it never is for
// AVI: the clip keeps the frame-exact <video> tier it has always had.
// ==================================================================

// How much of the first keyframe to fetch for a VP9 track. Its uncompressed
// header — the only place VP9 states its profile and bit depth — is within the
// first dozen bytes; a kilobyte is slack for a frame that opens with anything
// unexpected, and is one read either way.
const VP9_HEADER_PROBE_BYTES = 1024;

// Codec setup lives in CodecPrivate for every codec we support except VP9, which
// keeps its profile and bit depth in the frames themselves.
function needsFirstKeyframeBytes(codecId) {
  return codecId === 'V_VP9';
}

// The WebCodecs decoder configuration for a Matroska video track, or null when
// the track's codec is one we cannot configure honestly (an unsupported CodecID,
// or a supported one whose CodecPrivate is missing or malformed).
function buildMatroskaDecoderConfig(track) {
  const { codecId, codecPrivate, videoWidth, videoHeight,
          firstKeyframeBytes, frameRate } = track;
  if (!videoWidth || !videoHeight) return null;

  const configuration = (codec, description) => {
    const config = {
      codec,
      codedWidth: videoWidth,
      codedHeight: videoHeight,
      optimizeForLatency: true,
    };
    if (description) config.description = description;
    return config;
  };

  if (codecId === 'V_MPEG4/ISO/AVC') {
    // CodecPrivate IS the avcC box body — the same bytes mp4box hands back for an
    // MP4 — so the codec string comes out of it exactly as it does there.
    if (!codecPrivate || codecPrivate.length < 4) return null;
    const hex = (value) => value.toString(16).padStart(2, '0');
    return configuration(
      `avc1.${hex(codecPrivate[1])}${hex(codecPrivate[2])}${hex(codecPrivate[3])}`,
      codecPrivate);
  }

  if (codecId === 'V_MPEGH/ISO/HEVC') {
    const codec = hevcCodecString(codecPrivate);
    return codec ? configuration(codec, codecPrivate) : null;
  }

  if (codecId === 'V_VP8') {
    // VP8 has exactly one profile and one bit depth, so its codec string is the
    // whole story (WebCodecs registers it as plain 'vp8').
    return configuration('vp8');
  }

  if (codecId === 'V_VP9') {
    const codec = vp9CodecString(firstKeyframeBytes, videoWidth, videoHeight, frameRate);
    return codec ? configuration(codec) : null;
  }

  if (codecId === 'V_AV1') {
    const codec = av1CodecString(codecPrivate);
    // The av1C record holds the sequence header the decoder needs when the
    // frames do not repeat it, so pass it through as the description.
    return codec ? configuration(codec, codecPrivate) : null;
  }

  return null;   // MPEG-4 ASP, Theora-in-Matroska, VFW-wrapped oddities, ...
}

// The codec string for an HEVC track, from its `hvcC` record (ISO 14496-15
// §8.3.3.1), in the form ISO 14496-15 Annex E defines and browsers parse:
//
//   hvc1.<profile space><profile idc>.<compatibility flags>.<tier><level>.<constraints>
//   e.g. hvc1.1.6.L93.B0
//
// 'hvc1' rather than 'hev1' because Matroska keeps the parameter sets out of band
// in CodecPrivate, which is precisely what the two four-character codes
// distinguish. Returns null if the record is too short to read.
function hevcCodecString(hvcC) {
  if (!hvcC || hvcC.length < 13) return null;
  const profileSpace = ['', 'A', 'B', 'C'][(hvcC[1] >> 6) & 0x03];
  const tierFlag = (hvcC[1] >> 5) & 0x01;
  const profileIdc = hvcC[1] & 0x1F;

  // The 32 compatibility flags are written most-significant-bit first and read
  // back reversed, then printed as hex with no leading zeros (so the common
  // 0x60000000 becomes '6').
  let compatibility = 0;
  for (let i = 0; i < 32; i++) {
    const bit = (hvcC[2 + (i >> 3)] >> (7 - (i & 7))) & 1;
    compatibility = (compatibility >>> 1) | (bit << 31);
  }

  // The six constraint bytes, trailing zero bytes dropped, each in hex with no
  // leading zeros.
  let lastNonZero = -1;
  for (let i = 0; i < 6; i++) if (hvcC[6 + i] !== 0) lastNonZero = i;
  const constraints = [];
  for (let i = 0; i <= lastNonZero; i++) {
    constraints.push(hvcC[6 + i].toString(16).toUpperCase());
  }

  const parts = [
    `hvc1.${profileSpace}${profileIdc}`,
    (compatibility >>> 0).toString(16),
    `${tierFlag ? 'H' : 'L'}${hvcC[12]}`,
  ];
  return parts.concat(constraints).join('.');
}

// The codec string for an AV1 track, from its `av1C` record (AV1 Codec ISO Media
// File Format Binding §2.3.3), in the form the AV1 codec-string registry defines:
//
//   av01.<profile>.<level><tier>.<bit depth>    e.g. av01.0.05M.08
//
// Every field is a fixed bit position in the record's first three bytes, so this
// is a read, not an inference. Returns null if the record is too short.
function av1CodecString(av1C) {
  if (!av1C || av1C.length < 3) return null;
  const profile = (av1C[1] >> 5) & 0x07;
  const levelIndex = av1C[1] & 0x1F;
  const tier = (av1C[2] >> 7) & 0x01;
  const highBitDepth = (av1C[2] >> 6) & 0x01;
  const twelveBit = (av1C[2] >> 5) & 0x01;
  // Profile 2 is the only one that reaches 12-bit; elsewhere high_bitdepth means
  // 10-bit and nothing else.
  const bitDepth = (profile === 2 && highBitDepth)
    ? (twelveBit ? 12 : 10) : (highBitDepth ? 10 : 8);
  return `av01.${profile}.${String(levelIndex).padStart(2, '0')}`
    + `${tier ? 'H' : 'M'}.${String(bitDepth).padStart(2, '0')}`;
}

// The codec string for a VP9 track: 'vp09.<profile>.<level>.<bit depth>'.
//
// VP9 carries no setup record in practice, so the profile and bit depth are read
// out of the first keyframe's uncompressed header — the same bytes the decoder
// itself reads — and the level is computed from the picture size and frame rate
// against the level table in the VP9 specification (Annex A), which is what a
// level means. Returns null if the frame is not a readable VP9 keyframe.
function vp9CodecString(firstKeyframeBytes, width, height, frameRate) {
  const header = parseVp9KeyframeHeader(firstKeyframeBytes);
  if (!header) return null;
  const level = vp9Level(width, height, frameRate);
  return `vp09.${String(header.profile).padStart(2, '0')}`
    + `.${String(level).padStart(2, '0')}`
    + `.${String(header.bitDepth).padStart(2, '0')}`;
}

// Profile and bit depth from a VP9 keyframe's uncompressed header (VP9 bitstream
// specification §6.2), which is plain bits at the very start of the frame:
// frame_marker(2) = 2, then the two profile bits, then — for a keyframe — a sync
// code, then the colour configuration whose first bit (profiles 2 and 3 only)
// says 10- or 12-bit. Returns null for anything that is not a VP9 keyframe.
function parseVp9KeyframeHeader(bytes) {
  if (!bytes || bytes.length < 6) return null;
  const reader = new BitReader(bytes);
  if (reader.read(2) !== 2) return null;                  // frame_marker
  const profileLowBit = reader.read(1);
  const profileHighBit = reader.read(1);
  const profile = (profileHighBit << 1) | profileLowBit;
  if (profile === 3) reader.read(1);                      // reserved_zero
  if (reader.read(1)) return null;                        // show_existing_frame
  if (reader.read(1) !== 0) return null;                  // frame_type: 0 = key
  reader.read(1);                                         // show_frame
  reader.read(1);                                         // error_resilient_mode
  if (reader.read(24) !== 0x498342) return null;          // frame_sync_code
  let bitDepth = 8;
  if (profile >= 2) bitDepth = reader.read(1) ? 12 : 10;  // ten_or_twelve_bit
  return { profile, bitDepth };
}

// The VP9 level table (VP9 specification Annex A): each level caps a luma sample
// RATE and a luma picture SIZE, and a stream's level is the lowest one that fits
// both. Levels are written in the codec string as the level number times ten
// (level 3.1 is '31').
const VP9_LEVELS = [
  { level: 10, maxSampleRate: 829440, maxPictureSize: 36864 },
  { level: 11, maxSampleRate: 2764800, maxPictureSize: 73728 },
  { level: 20, maxSampleRate: 4608000, maxPictureSize: 122880 },
  { level: 21, maxSampleRate: 9216000, maxPictureSize: 245760 },
  { level: 30, maxSampleRate: 20736000, maxPictureSize: 552960 },
  { level: 31, maxSampleRate: 36864000, maxPictureSize: 983040 },
  { level: 40, maxSampleRate: 83558400, maxPictureSize: 2228224 },
  { level: 41, maxSampleRate: 160432128, maxPictureSize: 2228224 },
  { level: 50, maxSampleRate: 311951360, maxPictureSize: 8912896 },
  { level: 51, maxSampleRate: 588251136, maxPictureSize: 8912896 },
  { level: 52, maxSampleRate: 1176502272, maxPictureSize: 8912896 },
  { level: 60, maxSampleRate: 1176502272, maxPictureSize: 35651584 },
  { level: 61, maxSampleRate: 2353004544, maxPictureSize: 35651584 },
  { level: 62, maxSampleRate: 4706009088, maxPictureSize: 35651584 },
];

function vp9Level(width, height, frameRate) {
  const pictureSize = width * height;
  const sampleRate = pictureSize * (frameRate > 0 ? frameRate : 30);
  for (const entry of VP9_LEVELS) {
    if (sampleRate <= entry.maxSampleRate && pictureSize <= entry.maxPictureSize) {
      return entry.level;
    }
  }
  return VP9_LEVELS[VP9_LEVELS.length - 1].level;   // beyond the table: the top level
}

// Most-significant-bit-first bit reader, for the handful of bitstream headers
// read here (VP9's frame header). Reads up to 24 bits at a time, which is all
// any field above needs.
class BitReader {
  constructor(bytes) { this.bytes = bytes; this.position = 0; }
  read(bitCount) {
    let value = 0;
    for (let i = 0; i < bitCount; i++) {
      const bit = (this.bytes[this.position >> 3] >> (7 - (this.position & 7))) & 1;
      value = (value << 1) | bit;
      this.position += 1;
    }
    return value;
  }
}

// A block header: track number (variable-length), then the frame's timestamp as
// a signed 16-bit offset from its cluster's, then flags. Everything after the
// header, up to blockEnd, is the encoded frame — we record where it is and how
// long it is, and never read a byte of it here.
//
// keyframeFlagOverride: null for a SimpleBlock, whose flags byte states outright
// whether the frame is a keyframe; false for a BlockGroup's Block, which has no
// such flag (the caller decides from the group's ReferenceBlock).
//
// Returns the index of the frame recorded in state.frames, or -1 for a block
// belonging to another track.
async function readMatroskaBlock(cursor, blockEnd, state, keyframeFlagOverride) {
  const trackNumber = await readEbmlVariableInt(cursor);
  await cursor.ensure(3);
  const relative = ((cursor.peek(0) << 8) | cursor.peek(1)) << 16 >> 16;   // signed
  const flags = cursor.peek(2);
  cursor.advance(3);

  if (state.videoTrackNumber === null) throw new Error('WebM cluster before Tracks');
  if (trackNumber !== state.videoTrackNumber) return -1;   // audio, subtitles, ...
  // A Cluster's Timestamp is mandatory and every block in it is written as an
  // offset from it, so a block reaching us before one has been read has no
  // timestamp we can honestly compute. Reading it as an offset from zero would
  // drop the whole cluster on top of the start of the clip — a table that sorts
  // and looks fine and is wrong — so refuse instead.
  if (!state.clusterTimestampSeen) {
    throw new Error('this WebM has a Cluster whose blocks come before its '
      + 'Timestamp (or that carries none at all), so their presentation times '
      + 'cannot be read');
  }
  // Lacing packs several frames into one block under a single timestamp, so
  // their individual times would have to be invented from DefaultDuration — and
  // their byte ranges parsed out of a lacing header. It is an audio feature and
  // essentially never used for video; refuse rather than hand back timestamps we
  // made up.
  if (flags & 0x06) throw new Error('this WebM laces its video blocks');

  const offset = cursor.position;   // the frame's own bytes start here
  const ticks = state.clusterTimestamp + relative;
  // Is storage order still presentation order? For a codec that does not reorder
  // it has to be, and that is what lets a frame be certified the moment the next
  // one is read (see nextCertifiedRun). One inversion and we stop believing it.
  if (ticks < state.lastBlockTicks) state.blocksAreInPresentationOrder = false;
  state.lastBlockTicks = ticks;
  state.declaredReorderWatermark.observe(ticks);
  state.frames.push({
    offset,
    size: blockEnd - offset,
    isSync: (keyframeFlagOverride === null) ? !!(flags & 0x80) : keyframeFlagOverride,
    ticks,
  });
  return state.frames.length - 1;
}

// ==================================================================
// Ogg/Theora frame table — the third way to get real timestamps.
//
// Firefox plays Ogg/Theora, so it is a format worth an exact index, and like
// WebM it carries no central sample table: the timing lives inline, spread
// across every page, so there is no way to build the frame table without a
// sequential pass over the whole file. This is the same shape and cost as the
// Matroska scan (SequentialByteCursor, a budget, onProgress ticks, event-loop
// yields), and it decodes nothing — it reads page headers and skips every
// packet's payload, with the single exception of the Theora identification
// header, whose 42 bytes give us the frame rate and picture dimensions.
//
// Theora is a constant-frame-duration codec by design: every packet after the
// three header packets is exactly one video frame (a zero-length packet is a
// duplicate of the previous frame — still one frame), and frame n is presented
// at n * FRD / FRN seconds. We still build the table per-frame from the
// container's REAL packet count rather than trusting a declared rate, because a
// truncated or malformed stream can carry fewer packets than its header claims,
// and the whole point of this engine is to number the frames that are actually
// there. As a second, independent check we reconcile that packet count against
// the granule position Theora writes on its pages (see the sanity check below):
// if the container's own two accounts of "how many frames" disagree, this is a
// file we would mis-index, and we refuse it rather than guess.
//
// Two byte orders live in one file, which is a rich source of bugs: the Ogg
// page layer (capture pattern, granule position, serial numbers, sequence
// numbers) is LITTLE-endian, while every multi-byte integer inside a Theora
// header is BIG-endian. Each read below says which it is.
// ==================================================================


// The 7-byte identifier that opens a Theora identification header packet: the
// packet-type byte 0x80 (bit 7 set = a header packet) followed by "theora".
const THEORA_SIGNATURE = [0x80, 0x74, 0x68, 0x65, 0x6F, 0x72, 0x61];   // 0x80 "theora"

// Ogg page header flag (the header_type byte). Only the beginning-of-stream bit
// matters to us: it marks the page whose first packet is a codec's identification
// header, which is where we find (and identify) the Theora stream. The
// continued-packet bit (0x01) and end-of-stream bit (0x04) need no handling —
// the lacing-value packet accounting below is immune to page boundaries, and the
// pass simply runs to the file's end.
const OGG_FLAG_BEGIN_OF_STREAM = 0x02;

// The three non-frame packets every Theora logical stream begins with:
// identification, comment, and setup headers. Every later packet is a frame.
const THEORA_HEADER_PACKET_COUNT = 3;

// A little-endian unsigned integer of `byteCount` bytes, read from the cursor at
// `offset` from its current position (bytes the caller has already ensure()d).
// Ogg's page layer is little-endian; this reads its serial numbers and such.
function readLittleEndian(cursor, offset, byteCount) {
  let value = 0;
  for (let i = byteCount - 1; i >= 0; i--) value = value * 256 + cursor.peek(offset + i);
  return value;
}

// A big-endian unsigned integer of `byteCount` bytes, read from a byte array at
// `offset`. Every multi-byte field inside a Theora header is big-endian, the
// opposite of the Ogg page layer around it.
function readBigEndian(bytes, offset, byteCount) {
  let value = 0;
  for (let i = 0; i < byteCount; i++) value = value * 256 + bytes[offset + i];
  return value;
}

// Parse the Theora identification header (Theora spec 6.1). `bytes` is the first
// packet's payload starting at the 0x80 signature; it is a fixed 42-byte layout.
// Returns the frame-rate rational, the keyframe-granule shift, the bitstream
// revision, and the picture dimensions. All fields are big-endian.
function parseTheoraIdentificationHeader(bytes) {
  // bytes[0..6] is the 0x80 "theora" signature, already checked by the caller.
  const versionMajor = bytes[7];
  const versionMinor = bytes[8];
  const versionRevision = bytes[9];
  if (versionMajor !== 3) {
    throw new Error(`unsupported Theora bitstream version ${versionMajor}.${versionMinor}.${versionRevision}`);
  }
  // Frame dimensions in macroblocks (16 px each), a fallback for the picture size.
  const frameWidthMacroblocks = readBigEndian(bytes, 10, 2);    // FMBW
  const frameHeightMacroblocks = readBigEndian(bytes, 12, 2);   // FMBH
  const pictureWidth = readBigEndian(bytes, 14, 3);             // PICW (24-bit)
  const pictureHeight = readBigEndian(bytes, 17, 3);            // PICH (24-bit)
  // bytes[20] PICX, bytes[21] PICY — the picture's offset within the frame; the
  // timeline does not care where the picture sits, only how big it is.
  const frameRateNumerator = readBigEndian(bytes, 22, 4);      // FRN
  const frameRateDenominator = readBigEndian(bytes, 26, 4);    // FRD
  // PARN:PARD is the pixel aspect ratio, width to height of one pixel. Either
  // being zero means the encoder did not say, which Theora defines as square.
  const pixelAspectNumerator = readBigEndian(bytes, 30, 3);    // PARN (24-bit)
  const pixelAspectDenominator = readBigEndian(bytes, 33, 3);  // PARD (24-bit)
  // bytes[36] CS (colorspace), bytes[37..39] NOMBR (nominal bitrate) — neither
  // affects timing or geometry.

  // The last two bytes pack four fields, read most-significant-bit first across
  // the 16-bit big-endian value: QUAL(6) KFGSHIFT(5) PF(2) Res(3). Only the
  // keyframe-granule shift matters here — it is how a Theora granule position
  // splits into (keyframe number, frames since keyframe).
  const packed = (bytes[40] << 8) | bytes[41];
  const keyframeGranuleShift = (packed >> 5) & 0x1F;

  if (!(frameRateNumerator > 0) || !(frameRateDenominator > 0)) {
    throw new Error(
      `Theora header declares a nonsensical frame rate ${frameRateNumerator}/${frameRateDenominator}`);
  }

  return {
    versionRevision,
    frameRateNumerator,
    frameRateDenominator,
    keyframeGranuleShift,
    // PICW/PICH are the real display size; fall back to the macroblock-rounded
    // frame size only when a header leaves the picture dimensions at zero.
    videoWidth: pictureWidth || frameWidthMacroblocks * 16,
    videoHeight: pictureHeight || frameHeightMacroblocks * 16,
    pixelAspectRatio: (pixelAspectNumerator > 0 && pixelAspectDenominator > 0)
      ? pixelAspectNumerator / pixelAspectDenominator : 1,
  };
}

// The number of frames a Theora granule position encodes. Theora packs the last
// keyframe's frame number in the high bits and the count of frames since that
// keyframe in the low bits (the split point is KFGSHIFT), and their sum is the
// absolute frame position. A BigInt because a granule position is a full 64-bit
// field. From bitstream revision 1 on (Theora 3.2.1+, which is what ffmpeg and
// every current encoder emit) this sum equals the frame COUNT, i.e. the number
// of frames presented up to and including the last one completing on the page;
// revision 0 made it the frame INDEX, one less, so we add one back to compare
// counts to counts.
function granuleToFrameCount(granulePosition, keyframeGranuleShift, versionRevision) {
  const shift = BigInt(keyframeGranuleShift);
  const mask = (1n << shift) - 1n;
  const keyframeNumber = granulePosition >> shift;
  const framesSinceKeyframe = granulePosition & mask;
  const framePosition = keyframeNumber + framesSinceKeyframe;
  const count = versionRevision >= 1 ? framePosition : framePosition + 1n;
  return Number(count);
}

// Read the frame table of an Ogg file's first (and only) Theora video stream.
//
// The options contract, budget behaviour, progress reports, and return shape all
// mirror readMatroskaFrameTable exactly:
//   options.timeoutMilliseconds  give up after this long (Infinity: never)
//   options.maxBytes             refuse a file bigger than this (Infinity: any)
//   options.onProgress           called ~once per chunk with a progress report
//                                (same shape as the Matroska pass), and once more
//                                at 100% when it finishes; a throw from it is
//                                swallowed so a buggy indicator cannot abort a load.
//   options.chunkBytes           refill/progress granularity (default 1 MB)
//
// Returns {presentationTimes (seconds, presentation order, first frame at t = 0),
// defaultFrameDuration (seconds), videoWidth, videoHeight, pixelAspectRatio}. Throws
// IndexBudgetExceededError when it runs out of budget, and a plain Error when the
// file is not a single-Theora-stream Ogg we can trust.
async function readOggFrameTable(reader, options = {}) {
  const timeoutMilliseconds = (options.timeoutMilliseconds === undefined)
    ? Infinity : options.timeoutMilliseconds;
  const maxBytes = (options.maxBytes === undefined) ? Infinity : options.maxBytes;
  // Indexing an Ogg means reading all of it (no central index), so an oversized
  // file is refused up front, before a single byte of the pass — the same gate
  // the Matroska pass applies.
  if (reader.size > maxBytes) {
    throw new IndexBudgetExceededError(
      `Ogg is ${reader.size} bytes; indexing it means reading all of them, and `
      + `the caller's limit is ${maxBytes}`);
  }
  if (!(timeoutMilliseconds > 0)) {
    throw new IndexBudgetExceededError('no time allowed to index this Ogg');
  }

  const onProgress = (typeof options.onProgress === 'function') ? options.onProgress : null;

  const startedAt = performance.now();
  let lastYieldedAt = startedAt;

  const state = {
    theoraSerialNumber: null,   // the video stream's bitstream_serial_number
    header: null,               // parsed Theora identification header
    // Every completed packet on the Theora stream's pages, counted as it passes.
    // The video frame count is this minus the three Theora header packets.
    theoraPacketsCompleted: 0,
    startOffsetChecked: false,  // have we validated the stream starts at frame 0 yet
    lastGranuleFrameCount: null,   // granule-derived count on the last page that carried one
  };

  // The video frames seen so far: total Theora packets minus the three headers,
  // never negative (before the headers have all passed it reads as zero).
  const videoFramesSoFar = () => Math.max(0, state.theoraPacketsCompleted - THEORA_HEADER_PACKET_COUNT);

  // A progress report, identical in shape to the Matroska pass's report(): the
  // only field that needs explaining is framesFound, which here is the best-effort
  // running video-frame count (completed Theora packets minus the three headers).
  const report = (bytesRead) => {
    if (!onProgress) return;
    const elapsedMs = performance.now() - startedAt;
    const fraction = reader.size ? Math.min(1, bytesRead / reader.size) : 1;
    const etaMs = (fraction > 0 && fraction < 1) ? elapsedMs * (1 - fraction) / fraction : 0;
    try {
      onProgress({
        bytesRead, totalBytes: reader.size, fraction, elapsedMs, etaMs,
        framesFound: videoFramesSoFar(),
      });
    } catch (progressError) {
      // An indicator that throws is the host's bug, not ours; keep indexing.
    }
  };

  const cursor = new SequentialByteCursor(reader, {
    chunkBytes: options.chunkBytes,
    beforeRefill: async () => {
      const now = performance.now();
      if (now - startedAt > timeoutMilliseconds) {
        throw new IndexBudgetExceededError(
          `indexing this Ogg did not finish within ${timeoutMilliseconds} ms `
          + `(read ${cursor.position} of ${reader.size} bytes)`);
      }
      report(cursor.position);
      if (now - lastYieldedAt > 16) {
        lastYieldedAt = now;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
  });

  // Walk every page in file order. Pages are laid out contiguously, so after
  // skipping one page's body the cursor sits exactly on the next page's capture
  // pattern; a mismatch means we have lost sync, which for our "index or refuse"
  // contract is a file we hand back rather than guess our way through.
  while (!cursor.atEnd) {
    await readOggPage(cursor, state);
  }

  if (state.theoraSerialNumber === null) {
    throw new Error('no Theora video stream in this Ogg file');
  }

  const videoFrames = videoFramesSoFar();
  if (videoFrames <= 0) {
    throw new Error('the Theora stream in this Ogg file carries no video frames');
  }

  // Final reconciliation: the packet count and the last granule position are the
  // container's two independent accounts of how many frames there are, and they
  // must agree (±1, to absorb whether the very last packet's page had already
  // written its granule). A larger gap is a stream we would mis-index.
  if (state.lastGranuleFrameCount !== null
      && Math.abs(state.lastGranuleFrameCount - videoFrames) > 1) {
    throw new Error(
      `Theora granule positions and packet count disagree: granules say `
      + `${state.lastGranuleFrameCount} frames, packets say ${videoFrames}`);
  }

  const { frameRateNumerator, frameRateDenominator, videoWidth, videoHeight,
    pixelAspectRatio } = state.header;
  const frameDurationSeconds = frameRateDenominator / frameRateNumerator;
  // presentationTimes[n] = n * FRD / FRN. Built from the real per-frame packet
  // count above, not assumed from a declared rate — Theora's constant frame
  // duration is a fact about the codec, but "how many frames" is a fact about
  // this file, which is what we counted.
  const presentationTimes = new Array(videoFrames);
  for (let n = 0; n < videoFrames; n++) {
    presentationTimes[n] = n * frameRateDenominator / frameRateNumerator;
  }

  report(reader.size);   // a final 100% tick, so the host can settle the bar
  return {
    presentationTimes,
    defaultFrameDuration: frameDurationSeconds,
    videoWidth,
    videoHeight,
    pixelAspectRatio,
  };
}

// Read one Ogg page: its 27-byte header, its segment (lacing) table, and — only
// for a Theora page — the packet accounting its lacing values imply. The body is
// otherwise skipped, exactly like a Matroska block's payload. Leaves the cursor
// on the start of the next page.
async function readOggPage(cursor, state) {
  // The fixed part of the header is 27 bytes; page_segments (byte 26) then says
  // how many lacing values follow.
  await cursor.ensure(27);
  if (cursor.peek(0) !== 0x4F || cursor.peek(1) !== 0x67
      || cursor.peek(2) !== 0x67 || cursor.peek(3) !== 0x53) {   // "OggS"
    throw new Error('lost Ogg page sync (no OggS capture pattern where a page should start)');
  }
  const version = cursor.peek(4);
  if (version !== 0) throw new Error(`unsupported Ogg page version ${version}`);
  const headerType = cursor.peek(5);
  // granule_position: 8 bytes little-endian. All-ones (0xFFFF...FFFF, i.e. -1)
  // means no packet finishes on this page, so it carries no frame position.
  let granuleAllOnes = true;
  for (let i = 0; i < 8; i++) if (cursor.peek(6 + i) !== 0xFF) granuleAllOnes = false;
  const serialNumber = readLittleEndian(cursor, 14, 4);
  const pageSegments = cursor.peek(26);

  // Pull in the lacing table, then sum it for the body size. Each lacing value
  // is 0..255; a value < 255 terminates a packet, a value of exactly 255 means
  // the packet continues into the next segment (or, at the page's end, the next
  // page). So the number of packets that COMPLETE on this page is simply the
  // count of lacing values below 255 — page boundaries and continuations fall
  // out of that count for free.
  await cursor.ensure(27 + pageSegments);
  let bodySize = 0;
  let packetsCompletedThisPage = 0;
  for (let i = 0; i < pageSegments; i++) {
    const lacing = cursor.peek(27 + i);
    bodySize += lacing;
    if (lacing < 255) packetsCompletedThisPage += 1;
  }
  const headerSize = 27 + pageSegments;

  const isBeginOfStream = !!(headerType & OGG_FLAG_BEGIN_OF_STREAM);

  // A beginning-of-stream page opens a logical stream; its first packet is that
  // codec's identification header. We only need the first 7 bytes to tell whether
  // it is Theora, and the whole 42-byte header if it is. Non-Theora streams
  // (Vorbis audio, Skeleton metadata, …) are recognised here only so we can
  // ignore their pages.
  if (isBeginOfStream && bodySize >= THEORA_SIGNATURE.length) {
    await cursor.ensure(headerSize + Math.min(bodySize, THEORA_SIGNATURE.length));
    let isTheora = true;
    for (let i = 0; i < THEORA_SIGNATURE.length; i++) {
      if (cursor.peek(headerSize + i) !== THEORA_SIGNATURE[i]) { isTheora = false; break; }
    }
    if (isTheora) {
      // A second Theora beginning-of-stream page means chained physical streams,
      // which re-timestamp partway through the file; we refuse them rather than
      // hand back a timeline that jumps.
      if (state.theoraSerialNumber !== null) {
        throw new Error('this Ogg file chains multiple Theora streams; refusing (frame numbers would restart midway)');
      }
      // The identification header is a fixed 42 bytes and, per the Ogg mapping,
      // is the only packet on this page, so it is wholly present here.
      const headerBytes = new Uint8Array(42);
      await cursor.ensure(headerSize + 42);
      for (let i = 0; i < 42; i++) headerBytes[i] = cursor.peek(headerSize + i);
      state.header = parseTheoraIdentificationHeader(headerBytes);
      state.theoraSerialNumber = serialNumber;
    }
  }

  // Account for this page only if it belongs to the Theora stream. Everything
  // else (audio, metadata, and any bytes before the Theora BOS) is skipped.
  if (serialNumber === state.theoraSerialNumber) {
    state.theoraPacketsCompleted += packetsCompletedThisPage;

    if (!granuleAllOnes) {
      // Read the granule position as an unsigned 64-bit BigInt (little-endian).
      let granulePosition = 0n;
      for (let i = 7; i >= 0; i--) granulePosition = granulePosition * 256n + BigInt(cursor.peek(6 + i));
      const granuleFrameCount = granuleToFrameCount(
        granulePosition, state.header.keyframeGranuleShift, state.header.versionRevision);
      const videoFrames = Math.max(0, state.theoraPacketsCompleted - THEORA_HEADER_PACKET_COUNT);

      // The first page that carries a completed video frame is where we verify
      // the stream starts at frame 0. If the granule says more frames have
      // elapsed than we have counted packets for, the stream began partway
      // through a longer timeline (a trimmed or chained source whose first
      // granule is nonzero). We cannot tell from the container alone what
      // presentation time the browser's demuxer will then assign that first
      // frame — it may honour the nonzero start or normalise it away — so rather
      // than risk numbering every frame off by the offset, we refuse. (The
      // presentation table we build always starts at t = 0 by construction; the
      // danger is only that frame 0 of our table would not be frame 0 of the
      // browser's.)
      if (!state.startOffsetChecked && videoFrames >= 1) {
        state.startOffsetChecked = true;
        const startOffset = granuleFrameCount - videoFrames;
        if (Math.abs(startOffset) > 1) {
          throw new Error(
            `this Ogg Theora stream does not start at frame 0 (its first frames' `
            + `granule implies ${granuleFrameCount} elapsed frames where only `
            + `${videoFrames} packets have been seen); refusing rather than risk shifted indices`);
        }
      }

      state.lastGranuleFrameCount = granuleFrameCount;
    }
  }

  // Skip the body and land on the next page. advance() only moves the cursor;
  // the body bytes are never fetched unless they were a Theora header above.
  cursor.advance(headerSize + bodySize);
}
// ==================================================================
// AVI (RIFF/`AVI `) frame table — the fourth way to get real timestamps, and
// the only one that must produce a DECODE table rather than timestamps alone.
//
// WebM and Ogg get away with reading only a timestamp table because a browser's
// <video> element decodes and presents them itself; the container index just
// makes that native path frame-exact. AVI has no such luxury: no browser plays
// AVI through a <video> element at all, so the ONLY way an AVI ever plays here is
// the WebCodecs engine, which needs the full decode-order sample table (byte
// offsets, sizes, keyframe flags) and a decoder configuration. That is why this
// parser mirrors the ISOBMFF path (a real sample table + a decoderConfig), not
// the WebM/Ogg one — see the architecture note in container-index.js.
//
// AVI is a RIFF file: a tree of chunks, each `<FourCC><uint32 size><body>` with
// the body padded to an even length. Every multi-byte integer in the RIFF layer
// is LITTLE-endian (the opposite of ISOBMFF's big-endian boxes). The tree we
// care about is:
//
//   RIFF 'AVI '
//     LIST 'hdrl'
//       'avih'                 the main header (frame count, µs per frame, dims)
//       LIST 'strl'            one per stream; we want the first 'vids' stream
//         'strh'               stream header: fccType='vids', dwScale/dwRate
//         'strf'               BITMAPINFOHEADER: dimensions + biCompression FourCC
//         'indx' (optional)    OpenDML super-index, pointing at 'ix##' chunks
//     LIST 'movi'              the frame chunks ('##dc'/'##db') themselves
//       'ix##' (OpenDML)       standard indexes, if the file is OpenDML
//     'idx1' (optional)        the legacy flat index at the end of the file
//
// Unlike the WebM and Ogg passes, indexing an AVI does NOT mean reading the whole
// file: the index (`idx1` or the OpenDML `ix##` chunks) enumerates every frame's
// byte range without touching a frame's payload, so a well-written parser reads
// only the header, the index, and the first keyframe (for the H.264 SPS/PPS). We
// still honor the same budget/progress contract as the full-file passes — a
// deadline, a byte ceiling, progress ticks, event-loop yields, and
// IndexBudgetExceededError on a limit — and refuse rather than hang on a
// malformed file; we simply spend far less of the budget in the normal case.
//
// Frame timing is synthesized, not read per-frame: AVI is constant-frame-rate by
// design (dwRate/dwScale is the exact rational frame rate, cross-checked against
// the main header's dwMicroSecPerFrame) and carries no B-frames, so frame n is
// presented at n * dwScale / dwRate seconds with no reordering to undo.
// ==================================================================


// AVIIF_KEYFRAME: the flag in an idx1 entry's dwFlags marking a keyframe. The
// OpenDML index instead encodes "not a keyframe" in the high bit of its size
// field (see readOpenDmlStandardIndex).
const AVIIF_KEYFRAME = 0x00000010;

// The two OpenDML index kinds, in the bIndexType byte: a super-index is a list of
// indexes (it points at ix## chunks), a standard index is a list of chunks (it
// points at frame data).
const AVI_INDEX_OF_INDEXES = 0x00;
const AVI_INDEX_OF_CHUNKS = 0x01;

// A four-character code read as ASCII from a byte array. FourCCs are the one
// place AVI is not a number: 'vids', '00dc', 'H264'.
function fourCcAt(bytes, offset) {
  return String.fromCharCode(
    bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

// The two-character stream tag a data chunk's FourCC begins with, e.g. stream 0
// is '00', stream 1 is '01'. AVI writes the stream number as two decimal digits
// (ffmpeg's "%02d"), which is how an idx1 entry says which stream it belongs to.
function streamTag(streamIndex) {
  return String(streamIndex).padStart(2, '0');
}

// Read the frame table of an AVI file's first video ('vids') stream.
//
// The options contract, budget behaviour, and progress reports mirror
// readMatroskaFrameTable / readOggFrameTable:
//   options.timeoutMilliseconds  give up after this long (Infinity: never)
//   options.maxBytes             refuse once this many bytes have been read
//                                (Infinity: any). NOTE this bounds the bytes we
//                                actually READ, not reader.size: an AVI index
//                                lets us skip every frame's payload, so a huge
//                                AVI can be indexed from a small read — unlike
//                                the WebM/Ogg passes, which refuse a file larger
//                                than maxBytes up front because they must read
//                                all of it.
//   options.onProgress           called with a progress report (same shape as
//                                the other passes) as reads happen, and once more
//                                at 100% when it finishes; a throw from it is
//                                swallowed so a buggy indicator cannot abort a load.
//
// Returns a rich object (unlike the WebM/Ogg tables, which carry timestamps
// alone), because AVI must feed WebCodecs:
//   { containerFormat: 'avi', videoWidth, videoHeight,
//     frameRateNumerator (dwRate), frameRateDenominator (dwScale),
//     fourCc, frames: [{offset, size, isSync}] in decode order (absolute file
//     offsets to the frame DATA), decoderConfig | null,
//     samplesAreAnnexB } — samplesAreAnnexB is true for H.264, whose frame bytes
//     are an Annex B bitstream the decode path must convert to AVCC (the
//     decoderConfig carries a matching `avcC` description; see buildDecoderConfig).
// decoderConfig is null when the FourCC is not a codec we can decode
// (uncompressed, MPEG-4 ASP, …) — the caller then refuses the clip cleanly
// rather than fabricating a config. Throws
// IndexBudgetExceededError when it runs out of budget, and a plain Error when the
// file is not an AVI we can read.
async function readAviFrameTable(reader, options = {}) {
  const timeoutMilliseconds = (options.timeoutMilliseconds === undefined)
    ? Infinity : options.timeoutMilliseconds;
  const maxBytes = (options.maxBytes === undefined) ? Infinity : options.maxBytes;
  if (!(timeoutMilliseconds > 0)) {
    throw new IndexBudgetExceededError('no time allowed to index this AVI');
  }
  if (!(maxBytes > 0)) {
    throw new IndexBudgetExceededError('no bytes allowed to index this AVI');
  }

  const onProgress = (typeof options.onProgress === 'function') ? options.onProgress : null;
  const startedAt = performance.now();

  const state = {
    bytesRead: 0,        // cumulative bytes fetched, what maxBytes bounds
    lastYieldedAt: startedAt,
    framesFound: 0,      // best-effort running count, for progress
  };

  const report = (bytesReadValue) => {
    if (!onProgress) return;
    const elapsedMs = performance.now() - startedAt;
    const fraction = reader.size ? Math.min(1, bytesReadValue / reader.size) : 1;
    const etaMs = (fraction > 0 && fraction < 1) ? elapsedMs * (1 - fraction) / fraction : 0;
    try {
      onProgress({
        bytesRead: bytesReadValue, totalBytes: reader.size, fraction, elapsedMs, etaMs,
        framesFound: state.framesFound,
      });
    } catch (progressError) {
      // An indicator that throws is the host's bug, not ours; keep indexing.
    }
  };

  // Fetch [start, endInclusive] as a DataView, charging it against the byte and
  // time budgets, reporting progress, and letting the event loop breathe now and
  // then — the same guarantees the sequential passes give, applied to AVI's
  // handful of targeted reads. Returns a { view, bytes, base } triple (a DataView
  // for little-endian numbers, a Uint8Array for FourCCs, and the file offset the
  // buffer starts at).
  const fetch = async (start, endInclusive) => {
    const now = performance.now();
    if (now - startedAt > timeoutMilliseconds) {
      throw new IndexBudgetExceededError(
        `indexing this AVI did not finish within ${timeoutMilliseconds} ms `
        + `(read ${state.bytesRead} of a needed portion of ${reader.size} bytes)`);
    }
    const requested = endInclusive - start + 1;
    if (state.bytesRead + requested > maxBytes) {
      throw new IndexBudgetExceededError(
        `indexing this AVI would read more than the caller's limit of ${maxBytes} bytes`);
    }
    if (now - state.lastYieldedAt > 16) {
      state.lastYieldedAt = now;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const buffer = await reader.read(start, endInclusive);
    state.bytesRead += buffer.byteLength;
    report(state.bytesRead);
    return { view: new DataView(buffer), bytes: new Uint8Array(buffer), base: start };
  };

  // --- RIFF/AVI signature ----------------------------------------------------
  if (reader.size < 12) throw new Error('file is too small to be an AVI');
  const head = await fetch(0, Math.min(reader.size, 12) - 1);
  if (fourCcAt(head.bytes, 0) !== 'RIFF' || fourCcAt(head.bytes, 8) !== 'AVI ') {
    throw new Error('not a RIFF/AVI file');
  }

  // --- the header list (hdrl): avih + the first video stream's strl ----------
  // The first top-level chunk is LIST 'hdrl'. Read its FourCC + size + list type
  // (12 bytes at offset 12), then the whole hdrl body in one read — it holds only
  // headers, never frame data, so it is small however long the clip is.
  const listHeader = await fetch(12, 12 + 12 - 1);
  if (fourCcAt(listHeader.bytes, 0) !== 'LIST' || fourCcAt(listHeader.bytes, 8) !== 'hdrl') {
    throw new Error('AVI does not begin with a LIST hdrl header');
  }
  const hdrlSize = listHeader.view.getUint32(4, true);
  const hdrlContentStart = 24;   // 12 ('RIFF'..'AVI ') + 4 'LIST' + 4 size + 4 'hdrl'
  const hdrlContentEnd = 12 + 8 + hdrlSize;   // exclusive
  if (hdrlContentEnd > reader.size) throw new Error('AVI hdrl runs past end of file');
  const hdrl = await fetch(hdrlContentStart, hdrlContentEnd - 1);
  const header = parseHeaderList(hdrl.bytes, hdrl.view);
  if (!header.stream) {
    throw new Error('AVI has no video (vids) stream to index');
  }

  // --- locate the movi list (for idx1 offset resolution) and any idx1 ---------
  // Walk the top-level chunks past hdrl, reading only their 8-byte headers (plus
  // the 4-byte list type) and skipping every body — crucially the movi body,
  // which is the frame bytes we are here to NOT read. We come away with the file
  // offset of the 'movi' FourCC and, if present, the idx1 chunk's range.
  const layout = await locateMoviAndIdx1(fetch, reader.size, hdrlContentEnd);
  if (layout.moviFourCcPosition === null) {
    throw new Error('AVI has no movi list (no frame data)');
  }

  // --- enumerate the video frames: OpenDML super-index first, else idx1 -------
  // Real large captures are OpenDML and carry no usable idx1, so the hierarchical
  // index is tried first when the stream declares one; the legacy flat index is
  // the fallback (and the only index small ffmpeg-written files carry).
  let frames = null;
  if (header.stream.superIndex && header.stream.superIndex.entries.length) {
    frames = await readOpenDmlFrames(fetch, header.stream.superIndex, (n) => { state.framesFound = n; });
  }
  if ((!frames || !frames.length) && layout.idx1) {
    frames = await readIdx1Frames(fetch, layout, header.streamIndex, (n) => { state.framesFound = n; });
  }
  if (!frames || !frames.length) {
    throw new Error('AVI carries no usable index (neither an OpenDML ix## index nor idx1)');
  }
  state.framesFound = frames.length;

  // --- the frame rate: dwRate/dwScale, cross-checked against avih -------------
  const { dwRate, dwScale } = header.stream;
  if (!(dwRate > 0) || !(dwScale > 0)) {
    throw new Error(`AVI stream header declares a nonsensical frame rate ${dwRate}/${dwScale}`);
  }
  // dwRate/dwScale is the authoritative rational rate; dwMicroSecPerFrame in the
  // main header is a second, coarser account of the same thing. A gross mismatch
  // means the file's two records of its own timing disagree — a clip we would
  // mis-time — so we refuse rather than pick one. A few percent of slack absorbs
  // the main header's integer-microsecond rounding (1e6/30 = 33333.33 stored as
  // 33333).
  const microsPerFrameFromRate = 1e6 * dwScale / dwRate;
  if (header.microSecPerFrame > 0) {
    const ratio = microsPerFrameFromRate / header.microSecPerFrame;
    if (ratio < 0.9 || ratio > 1.1) {
      throw new Error(
        `AVI frame rate is inconsistent: stream header dwRate/dwScale = ${dwRate}/${dwScale} `
        + `(${microsPerFrameFromRate.toFixed(1)} µs/frame) but the main header says `
        + `${header.microSecPerFrame} µs/frame`);
    }
  }

  // --- the decoder configuration from the biCompression FourCC ---------------
  // H.264 needs the SPS from the first keyframe to form its avc1.PPCCLL codec
  // string, so read just that one frame's bytes. Any FourCC we cannot form a
  // valid config for yields null, and the caller refuses the clip cleanly.
  const firstKeyframe = frames.find((f) => f.isSync) || frames[0];
  let firstKeyframeBytes = null;
  if (firstKeyframe && codecNeedsFirstKeyframe(header.stream.fourCc)) {
    const kf = await fetch(firstKeyframe.offset, firstKeyframe.offset + firstKeyframe.size - 1);
    firstKeyframeBytes = kf.bytes;
  }
  const decoderConfig = buildDecoderConfig(
    header.stream.fourCc, header.stream.videoWidth, header.stream.videoHeight,
    firstKeyframeBytes);

  report(reader.size);   // a final 100% tick, so the host can settle the bar
  return {
    containerFormat: 'avi',
    videoWidth: header.stream.videoWidth,
    videoHeight: header.stream.videoHeight,
    frameRateNumerator: dwRate,
    frameRateDenominator: dwScale,
    fourCc: header.stream.fourCc,
    frames,
    decoderConfig,
    // H.264 is stored Annex B and configured in AVCC mode, so its frame bytes
    // need converting before decode. Motion JPEG's do not: each sample is a
    // whole JPEG image, handed to the image decoder exactly as it sits.
    samplesAreAnnexB: !!decoderConfig && isH264FourCc(header.stream.fourCc),
  };
}

// Parse the hdrl body: the avih main header and every strl (stream list), keeping
// the first video stream. `bytes`/`view` cover the hdrl content; all offsets
// below are into that buffer.
function parseHeaderList(bytes, view) {
  const result = {
    microSecPerFrame: 0,
    streamIndex: -1,   // the index of the chosen video stream among all streams
    stream: null,      // its parsed strh/strf/indx, or null if there is no video
  };

  let streamCounter = -1;   // increments per strl LIST, giving each its number
  let offset = 0;
  const end = bytes.length;
  while (offset + 8 <= end) {
    const id = fourCcAt(bytes, offset);
    const size = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    if (id === 'avih') {
      // AVIMAINHEADER: dwMicroSecPerFrame is the first field.
      result.microSecPerFrame = view.getUint32(bodyStart, true);
    } else if (id === 'LIST' && fourCcAt(bytes, bodyStart) === 'strl') {
      streamCounter += 1;
      // Only the first video stream is kept; later streams (audio, a second
      // video) are still counted so streamCounter stays the true stream number.
      const stream = parseStreamList(bytes, view, bodyStart + 4, bodyStart + size);
      if (stream && result.stream === null) {
        result.stream = stream;
        result.streamIndex = streamCounter;
      }
    }
    // Chunks are padded to an even length.
    offset = bodyStart + size + (size & 1);
  }
  return result;
}

// Parse one strl (stream list): its strh (stream header) and strf (format), plus
// an OpenDML indx super-index if the stream carries one. Returns null unless the
// stream is a video ('vids') stream. `bodyStart`/`bodyEnd` bound the strl content
// within `bytes`.
function parseStreamList(bytes, view, bodyStart, bodyEnd) {
  let fccType = null;
  let dwScale = 0, dwRate = 0, dwLength = 0;
  let fourCc = null, videoWidth = 0, videoHeight = 0;
  let superIndex = null;

  let offset = bodyStart;
  while (offset + 8 <= bodyEnd && offset + 8 <= bytes.length) {
    const id = fourCcAt(bytes, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'strh') {
      // AVISTREAMHEADER: fccType(4), fccHandler(4), dwFlags(4), wPriority(2),
      // wLanguage(2), dwInitialFrames(4), dwScale(4), dwRate(4), dwStart(4),
      // dwLength(4), ...
      fccType = fourCcAt(bytes, body);
      dwScale = view.getUint32(body + 20, true);
      dwRate = view.getUint32(body + 24, true);
      dwLength = view.getUint32(body + 32, true);
    } else if (id === 'strf') {
      // BITMAPINFOHEADER: biSize(4), biWidth(4, LONG), biHeight(4, LONG, may be
      // negative for a top-down image), biPlanes(2), biBitCount(2),
      // biCompression(4, FourCC), ...
      videoWidth = view.getInt32(body + 4, true);
      videoHeight = Math.abs(view.getInt32(body + 8, true));
      fourCc = fourCcAt(bytes, body + 16);
    } else if (id === 'indx') {
      superIndex = parseSuperIndex(bytes, view, body, size);
    }
    offset = body + size + (size & 1);
  }

  if (fccType !== 'vids') return null;
  return { dwScale, dwRate, dwLength, fourCc, videoWidth, videoHeight, superIndex };
}

// Parse an OpenDML super-index (an AVISUPERINDEX / AVI_INDEX_OF_INDEXES): the
// list of ix## standard-index chunks that between them index every frame. Returns
// { chunkId, entries: [{ offset, size }] } where each entry's offset is the
// absolute file position of an ix## chunk. A super-index that is present but of
// the wrong kind or empty returns entries: [] so the caller falls back to idx1.
function parseSuperIndex(bytes, view, body, size) {
  const longsPerEntry = view.getUint16(body, true);   // 4 for a super-index
  const indexType = bytes[body + 3];                   // bIndexType
  const entryCount = view.getUint32(body + 4, true);   // nEntriesInUse
  const chunkId = fourCcAt(bytes, body + 8);           // e.g. '00dc'
  if (indexType !== AVI_INDEX_OF_INDEXES || longsPerEntry !== 4) {
    return { chunkId, entries: [] };
  }
  // The fixed part is 24 bytes (through dwReserved[3]); entries are 16 bytes each:
  // qwOffset(8, absolute file offset of the ix## chunk), dwSize(4), dwDuration(4).
  const entries = [];
  const entriesStart = body + 24;
  for (let e = 0; e < entryCount; e++) {
    const at = entriesStart + e * 16;
    if (at + 16 > body + size) break;
    const offset = readUint64(view, at);
    const chunkSize = view.getUint32(at + 8, true);
    entries.push({ offset, size: chunkSize });
  }
  return { chunkId, entries };
}

// Walk the top-level chunks after hdrl, reading only headers (never bodies), to
// find the 'movi' list's FourCC position and any trailing idx1 chunk. Returns
// { moviFourCcPosition, idx1: { offset, size } | null }.
async function locateMoviAndIdx1(fetch, fileSize, startOffset) {
  let moviFourCcPosition = null;
  let idx1 = null;
  let offset = startOffset;
  while (offset + 8 <= fileSize) {
    const chunk = await fetch(offset, Math.min(fileSize, offset + 12) - 1);
    const id = fourCcAt(chunk.bytes, 0);
    const size = chunk.view.getUint32(4, true);
    if (id === 'LIST') {
      const listType = fourCcAt(chunk.bytes, 8);
      if (listType === 'movi') moviFourCcPosition = offset + 8;
      // Skip the whole list body; anything inside movi (frame chunks, ix##
      // chunks) is reached directly via the super-index, not by walking here.
    } else if (id === 'idx1') {
      idx1 = { offset: offset + 8, size };
    }
    offset = offset + 8 + size + (size & 1);
  }
  return { moviFourCcPosition, idx1 };
}

// Read every video frame's byte range from the OpenDML standard indexes the
// super-index points at. Returns decode-order [{offset, size, isSync}] with
// absolute file offsets to the frame DATA.
async function readOpenDmlFrames(fetch, superIndex, noteCount) {
  const frames = [];
  for (const entry of superIndex.entries) {
    // Read the ix## chunk: its 8-byte chunk header, then its whole body.
    const header = await fetch(entry.offset, entry.offset + 8 - 1);
    const id = fourCcAt(header.bytes, 0);
    if (!/^ix..$/.test(id)) {
      throw new Error(`OpenDML super-index points at a non-ix chunk ('${id}')`);
    }
    const bodySize = header.view.getUint32(4, true);
    const body = await fetch(entry.offset + 8, entry.offset + 8 + bodySize - 1);
    readOpenDmlStandardIndex(body.bytes, body.view, bodySize, frames);
    noteCount(frames.length);
  }
  return frames;
}

// Parse one ix## standard index (an AVISTDINDEX / AVI_INDEX_OF_CHUNKS) into the
// frames array. `bytes`/`view` cover the chunk body (after its 8-byte header).
function readOpenDmlStandardIndex(bytes, view, bodySize, frames) {
  const longsPerEntry = view.getUint16(0, true);   // 2 for a standard index
  const indexType = bytes[3];                       // bIndexType
  const entryCount = view.getUint32(4, true);       // nEntriesInUse
  const baseOffset = readUint64(view, 12);          // qwBaseOffset
  if (indexType !== AVI_INDEX_OF_CHUNKS || longsPerEntry !== 2) {
    throw new Error('OpenDML ix## chunk is not a standard chunk index');
  }
  // The fixed part is 24 bytes (through dwReserved); entries are 8 bytes each:
  // dwOffset(4, relative to qwBaseOffset, points at the frame DATA) and
  // dwSize(4, with the high bit set meaning "not a keyframe").
  const entriesStart = 24;
  for (let e = 0; e < entryCount; e++) {
    const at = entriesStart + e * 8;
    if (at + 8 > bodySize) break;
    const relativeOffset = view.getUint32(at, true);
    const sizeField = view.getUint32(at + 4, true);
    const isSync = (sizeField & 0x80000000) === 0;
    const size = sizeField & 0x7FFFFFFF;
    frames.push({ offset: baseOffset + relativeOffset, size, isSync });
  }
}

// Read every video frame's byte range from the legacy idx1 chunk. idx1 is a flat
// array of 16-byte entries { ckid(4), dwFlags(4), dwChunkOffset(4), dwChunkSize(4) };
// we keep the ones whose ckid is the video stream's data chunk ('##dc'/'##db').
// Returns decode-order [{offset, size, isSync}] with absolute offsets to the
// frame DATA.
async function readIdx1Frames(fetch, layout, streamIndex, noteCount) {
  const idx1 = await fetch(layout.idx1.offset, layout.idx1.offset + layout.idx1.size - 1);
  const view = idx1.view, bytes = idx1.bytes;
  const entryCount = Math.floor(layout.idx1.size / 16);
  const tag = streamTag(streamIndex);

  // Collect the raw video entries first, so we can resolve the classic idx1
  // offset ambiguity from the first one before trusting any.
  const raw = [];
  for (let e = 0; e < entryCount; e++) {
    const at = e * 16;
    const ckid = fourCcAt(bytes, at);
    // Video data chunks are '##dc' (compressed) or '##db' (uncompressed DIB); the
    // '##' is the stream tag. Skip audio ('##wb'), palette changes, and so on.
    const isVideoData = ckid.slice(0, 2) === tag
      && ckid[2] === 'd' && (ckid[3] === 'c' || ckid[3] === 'b');
    if (!isVideoData) continue;
    raw.push({
      ckid,
      flags: view.getUint32(at + 4, true),
      chunkOffset: view.getUint32(at + 8, true),
      chunkSize: view.getUint32(at + 12, true),
    });
  }
  if (!raw.length) return [];

  // Resolve the idx1 offset base. dwChunkOffset is, depending on the writer,
  // relative to the 'movi' FourCC (the common case — it points at the chunk
  // HEADER, so the data is 8 bytes further on) or absolute from the file start.
  // Detect which by finding the base under which the first entry's dwChunkOffset
  // lands on a chunk header whose FourCC matches its own ckid.
  const base = await resolveIdx1Base(fetch, layout.moviFourCcPosition, raw[0]);
  if (base === null) {
    throw new Error('AVI idx1 offsets do not resolve to valid chunk headers');
  }

  const frames = [];
  for (const entry of raw) {
    // base + dwChunkOffset is the chunk header; the frame data is 8 bytes past it.
    frames.push({
      offset: base + entry.chunkOffset + 8,
      size: entry.chunkSize,
      isSync: (entry.flags & AVIIF_KEYFRAME) !== 0,
    });
    noteCount(frames.length);
  }
  // The very first frame is a keyframe by construction, whatever the flag said —
  // a decode run has to start on one, and _buildTables assumes sample 0 is sync.
  if (frames.length) frames[0].isSync = true;
  return frames;
}

// Find the base offset under which idx1's dwChunkOffset values resolve to real
// chunk headers, by testing candidates against the first entry: read 4 bytes at
// base + dwChunkOffset and require they equal the entry's ckid, with the size
// right after matching too. Returns the winning base, or null if none fits.
async function resolveIdx1Base(fetch, moviFourCcPosition, firstEntry) {
  const candidates = [moviFourCcPosition, 0];
  for (const base of candidates) {
    if (base === null) continue;
    const headerPosition = base + firstEntry.chunkOffset;
    if (headerPosition < 0) continue;
    let probe;
    try {
      probe = await fetch(headerPosition, headerPosition + 8 - 1);
    } catch (err) {
      if (err instanceof IndexBudgetExceededError) throw err;
      continue;   // an out-of-range read: this candidate is wrong, try the next
    }
    if (probe.bytes.length < 8) continue;
    const id = fourCcAt(probe.bytes, 0);
    const size = probe.view.getUint32(4, true);
    if (id === firstEntry.ckid && size === firstEntry.chunkSize) return base;
  }
  return null;
}

// A 64-bit little-endian unsigned integer, as a Number. AVI/OpenDML file offsets
// fit comfortably under 2^53, so a Number holds them exactly.
function readUint64(view, offset) {
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  return high * 0x100000000 + low;
}

// True for a FourCC whose decoder configuration needs bytes from the first
// keyframe (H.264's SPS/PPS, to form the avc1.PPCCLL codec string and the avcC
// description).
function codecNeedsFirstKeyframe(fourCc) {
  return isH264FourCc(fourCc);
}

// H.264 goes by many FourCCs across writers; treat them case-insensitively.
function isH264FourCc(fourCc) {
  const normalized = fourCc.toUpperCase();
  return normalized === 'H264' || normalized === 'AVC1' || normalized === 'X264';
}

// Motion JPEG, likewise written under several FourCCs. Deliberately NOT included
// are 'MJPA' and 'MJPB' (QuickTime's Motion JPEG A and B): those wrap their
// fields in extra framing rather than storing a plain JPEG per frame, so
// handing one to a JPEG decoder would fail or, worse, decode half a picture.
function isMotionJpegFourCc(fourCc) {
  const normalized = fourCc.toUpperCase();
  return normalized === 'MJPG' || normalized === 'JPEG' || normalized === 'AVRN'
    || normalized === 'DMB1';
}

// Turn the biCompression FourCC into a WebCodecs decoder configuration, or null
// when we cannot form a valid one (which the caller treats as "refuse this clip
// cleanly" — never fabricate a config that VideoDecoder.configure would reject or,
// worse, accept and then fail on).
//
// Only H.264 is supported today. AVI stores H.264 as an Annex B bitstream (NAL
// units with start codes, SPS/PPS carried in-band on each keyframe). We do NOT
// feed WebCodecs that Annex B directly: WebKit's decoder answers isConfigSupported
// = true for an Annex-B (no-description) config and then FAILS the actual decode —
// a dishonest yes (see the vid-engine-format-support-per-browser skill). So we configure the
// decoder in length-prefixed AVCC mode instead — the format every engine decodes,
// WebKit included — by building an `avcC` description from the first keyframe's
// SPS and PPS, and the caller converts each frame's Annex B to AVCC before feeding
// it (convertAnnexBToAvcc). The avc1.PPCCLL codec string comes from the SPS.
//
// Motion JPEG needs nothing read out of a frame at all: every sample is a
// complete JPEG image carrying its own dimensions and colour information, so the
// configuration is the codec marker plus the picture size from the stream
// header. No browser has an MJPEG VideoDecoder; src/image-frame-decoder.js
// reaches the browser's JPEG decoder instead.
//
// Uncompressed video (biCompression 0 / 'DIB ' / 'RAW ') and everything else
// still return null: a raw-frame path needs the whole BI_RGB pixel-format
// matrix (bit depth, palette, bottom-up row order) and is a separate task.
function buildDecoderConfig(fourCc, width, height, firstKeyframeBytes) {
  if (isMotionJpegFourCc(fourCc)) {
    return {
      codec: MOTION_JPEG_CODEC,
      codedWidth: width,
      codedHeight: height,
      optimizeForLatency: true,
    };
  }
  if (isH264FourCc(fourCc)) {
    if (!firstKeyframeBytes) return null;
    const parameterSets = parseAvcParameterSets(firstKeyframeBytes);
    // Both an SPS (for the codec string and the avcC) and a PPS (for the avcC)
    // must be present, or we cannot form an AVCC config — refuse rather than
    // guess.
    if (!parameterSets) return null;
    const { sps, pps } = parameterSets;
    const hex = (value) => value.toString(16).padStart(2, '0');
    return {
      codec: `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`,   // profile/compat/level
      codedWidth: width,
      codedHeight: height,
      description: buildAvcCDescription(sps, pps),
      optimizeForLatency: true,
    };
  }
  return null;
}

// Split an Annex B access unit into its NAL units, returning [{ start, end }]
// byte ranges (exclusive of the start code, and with any inter-NAL trailing zero
// padding trimmed off the end — a valid NAL's last RBSP byte is never zero). One
// forward pass finds every start code (00 00 01 or 00 00 00 01); each NAL runs
// from just after its start code to just before the next one.
function annexBNalUnits(bytes) {
  const length = bytes.length;
  const startCodes = [];   // { position, codeLength }
  let i = 0;
  while (i + 3 <= length) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
      startCodes.push({ position: i, codeLength: 3 });
      i += 3;
    } else if (i + 4 <= length
        && bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) {
      startCodes.push({ position: i, codeLength: 4 });
      i += 4;
    } else {
      i += 1;
    }
  }
  const nalUnits = [];
  for (let k = 0; k < startCodes.length; k++) {
    const start = startCodes[k].position + startCodes[k].codeLength;
    let end = (k + 1 < startCodes.length) ? startCodes[k + 1].position : length;
    while (end > start && bytes[end - 1] === 0) end -= 1;   // trim padding zeros
    if (end > start) nalUnits.push({ start, end });
  }
  return nalUnits;
}

// Find the first SPS (NAL type 7) and PPS (NAL type 8) in an Annex B access unit,
// returning { sps, pps } as Uint8Arrays of the NAL bytes (NAL header included,
// start code excluded). Returns null if either is missing — a frame that is not a
// keyframe, or a bitstream we cannot read — so the caller refuses.
function parseAvcParameterSets(bytes) {
  let sps = null, pps = null;
  for (const { start, end } of annexBNalUnits(bytes)) {
    const nalType = bytes[start] & 0x1F;
    if (nalType === 7 && !sps && end - start >= 4) sps = bytes.slice(start, end);
    else if (nalType === 8 && !pps) pps = bytes.slice(start, end);
  }
  return (sps && pps) ? { sps, pps } : null;
}

// Build the `avcC` description (ISO 14496-15) WebCodecs wants for AVCC-mode H.264,
// from one SPS and one PPS. This is the same bytes VideoDecoder.configure's
// `description` expects, and the same shape mp4box hands back for an MP4 (the
// avcC box body, no box header). NAL length size is 4 (lengthSizeMinusOne = 3).
// The optional High-profile trailing fields (chroma_format, bit depths) are left
// off — decoders do not require them for 8-bit 4:2:0, which is all we accept.
function buildAvcCDescription(sps, pps) {
  const description = new Uint8Array(8 + sps.length + 3 + pps.length);
  let o = 0;
  description[o++] = 1;            // configurationVersion
  description[o++] = sps[1];       // AVCProfileIndication (profile_idc)
  description[o++] = sps[2];       // profile_compatibility (constraint flags)
  description[o++] = sps[3];       // AVCLevelIndication (level_idc)
  description[o++] = 0xFF;         // 6 bits reserved (111111) + lengthSizeMinusOne (11 = 3)
  description[o++] = 0xE1;         // 3 bits reserved (111) + numOfSequenceParameterSets (00001 = 1)
  description[o++] = (sps.length >> 8) & 0xFF;
  description[o++] = sps.length & 0xFF;
  description.set(sps, o); o += sps.length;
  description[o++] = 1;            // numOfPictureParameterSets
  description[o++] = (pps.length >> 8) & 0xFF;
  description[o++] = pps.length & 0xFF;
  description.set(pps, o);
  return description;
}

// Convert an Annex B access unit (start-code-delimited NAL units, as AVI stores
// H.264) to the length-prefixed AVCC form a WebCodecs decoder configured with an
// `avcC` description expects: each NAL becomes a 4-byte big-endian length followed
// by the NAL bytes. Exported for the decode path (VideoEngine), which applies it
// per frame just before handing the bytes to VideoDecoder.
function convertAnnexBToAvcc(bytes) {
  const nalUnits = annexBNalUnits(bytes);
  let total = 0;
  for (const { start, end } of nalUnits) total += 4 + (end - start);
  const out = new Uint8Array(total);
  let o = 0;
  for (const { start, end } of nalUnits) {
    const nalLength = end - start;
    out[o++] = (nalLength >>> 24) & 0xFF;
    out[o++] = (nalLength >>> 16) & 0xFF;
    out[o++] = (nalLength >>> 8) & 0xFF;
    out[o++] = nalLength & 0xFF;
    out.set(bytes.subarray(start, end), o);
    o += nalLength;
  }
  return out;
}
// ==================================================================
// GIF — the fifth container, and the one whose "codec" this engine decodes in
// JavaScript.
//
// An animated GIF is a short clip in everything but name: a run of pictures,
// each with its own delay. It is what a great deal of shared footage actually
// is (screen captures, figure animations, behavior clips pasted into a slide),
// and every browser shows one in an <img> — but an <img> gives no frame index,
// no seeking and no stepping, and nothing that says which picture is on screen.
// So a GIF is indexed and decoded here like any other clip, and plays through
// the WebCodecs engine's owned canvas and clock.
//
// The frame table. A GIF keeps no central index, but its structure is plain:
// a header, then a sequence of blocks, each introduced by one byte — an
// extension (0x21), an image (0x2C) or the trailer (0x3B) — and every
// variable-length payload is a chain of length-prefixed sub-blocks that can be
// stepped over without being decompressed. So, like the Ogg scan, building the
// table is a sequential no-decode pass over the whole file: each image becomes
// a frame, and the Graphic Control Extension in front of it supplies its delay,
// its transparency and what happens to its pixels afterwards.
//
// Timing. A delay is stored in hundredths of a second, so the table's timescale
// is 100 and every presentation time is an exact sum of whole delays — no
// rounding, no assumed rate. One adjustment is made, and it is the one every
// renderer makes: a delay below 2 hundredths (0 or 1, which many encoders write
// meaning "as fast as possible") is shown for 10 hundredths instead. Chromium,
// Firefox, WebKit and ffmpeg all do exactly this, so the clip runs here at the
// speed the person has always seen it run. Frame NUMBERS do not depend on it at
// all; only the times attached to them do. See SHORTEST_HONORED_DELAY.
//
// Decoding. No browser has a GIF VideoDecoder, and unlike Motion JPEG the
// frames cannot be handed one at a time to the browser's image decoder: a GIF
// frame is usually a PATCH, a rectangle drawn over whatever the previous frames
// left on the canvas, with transparent pixels letting that show through, and a
// disposal method saying what to do with the rectangle afterwards (leave it,
// clear it, or put back what was under it). Showing frame n correctly means
// replaying that history. GifFrameDecoder does it in JavaScript — the LZW
// decompression and the compositing — behind the same VideoDecoder-shaped
// interface ImageFrameDecoder uses, so the engine's decode driver drives it
// unchanged. ImageDecoder would do the same work natively, but it is not in
// Safari, and a path only some browsers take is a path to be wrong in.
//
// Keyframes. Because frames depend on their predecessors, a decode run has to
// begin at a frame whose picture — and everything after it — owes nothing to
// the frames before. The scan marks those (see markKeyframes) so a cold seek
// starts as late as it honestly can. A GIF optimized frame-by-frame may have
// frame 0 as its only keyframe, in which case reaching frame n decodes every
// frame before it; GIF decoding is cheap enough that this is the ordinary cost
// for any GIF small enough to be one.
// ==================================================================


// The codec string this engine uses for GIF. WebCodecs registers none — there
// is no VideoDecoder to name — so, like MOTION_JPEG_CODEC, this is our own
// marker, carried on decoderConfig.codec and exposed as engine.codecString.
const GIF_CODEC = 'gif';

function isGifCodec(codec) {
  return codec === GIF_CODEC;
}

// Can this browser decode GIF frames? The compositing is all JavaScript, so the
// one thing needed from the platform is a VideoFrame built from raw RGBA
// pixels, the form the decode driver accepts frames in.
function canDecodeGifFrames() {
  return typeof VideoFrame !== 'undefined';
}

// Delays shorter than this many hundredths of a second are shown for
// SUBSTITUTE_DELAY_CENTISECONDS instead — what Chromium, Firefox, WebKit and
// ffmpeg's GIF demuxer all do, because so many encoders write 0 meaning "no
// particular delay". Changing either constant changes only presentation times,
// never which frame a number names.
const SHORTEST_HONORED_DELAY_CENTISECONDS = 2;
const SUBSTITUTE_DELAY_CENTISECONDS = 10;

// The GIF block introducers and the extension labels the scan cares about.
const EXTENSION_INTRODUCER = 0x21;
const IMAGE_SEPARATOR = 0x2C;
const TRAILER = 0x3B;
const GRAPHIC_CONTROL_LABEL = 0xF9;
const PLAIN_TEXT_LABEL = 0x01;

// Disposal methods (GIF89a §23): what becomes of a frame's rectangle before the
// next frame is drawn. 0 (unspecified) and 1 (do not dispose) both leave it in
// place, and the undefined values 4–7 are treated the same way, as browsers do.
const DISPOSE_TO_BACKGROUND = 2;
const DISPOSE_TO_PREVIOUS = 3;

// Largest LZW minimum code size a GIF can declare: codes are at most 12 bits,
// and the first code is one bit wider than the minimum.
const LARGEST_MINIMUM_CODE_SIZE = 11;
const LARGEST_CODE_COUNT = 4096;

// Does a file start "GIF87a" or "GIF89a"? Told apart by its first bytes, like
// every other container here, never by a name or a MIME type.
function startsWithGifSignature(bytes) {
  return bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46   // "GIF"
    && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) // "87" / "89"
    && bytes[5] === 0x61;                                            // "a"
}

function readUint16LittleEndian(cursor, offset) {
  return cursor.peek(offset) | (cursor.peek(offset + 1) << 8);
}

// Step over a chain of data sub-blocks (each a length byte and that many bytes),
// through the zero-length block that ends it.
async function skipSubBlocks(cursor) {
  for (;;) {
    await cursor.ensure(1);
    const length = cursor.peek(0);
    cursor.advance(1 + length);
    if (length === 0) return;
  }
}

// Read the frame table of a GIF: every image's byte range, delay, rectangle and
// keyframe flag, plus the canvas size and the decoder configuration.
//
//   options.timeoutMilliseconds  give up after this long (Infinity: never)
//   options.maxBytes             refuse a file bigger than this (Infinity: any)
//   options.onProgress           progress reports, as for the Matroska pass
//   options.chunkBytes           refill/progress granularity (default 1 MB)
//   options.stopAfterFrames      stop once this many frames are found (used by
//                                isAnimatedGif, which only needs to know if
//                                there is a second one)
//
// Each frame's byte range runs from its Graphic Control Extension (when it has
// one) through the end of its image data, so a frame's bytes carry everything
// the decoder needs about it except the global colour table, which travels in
// decoderConfig.description along with the logical screen descriptor.
//
// Returns { frames, videoWidth, videoHeight, decoderConfig }, frames being
// {offset, size, isSync, delayCentiseconds, left, top, width, height, disposal,
// hasTransparency} in file (= decode = display) order. Throws
// IndexBudgetExceededError on a limit, and a plain Error for a file that is not
// a GIF we can read.
async function readGifFrameTable(reader, options = {}) {
  const timeoutMilliseconds = (options.timeoutMilliseconds === undefined)
    ? Infinity : options.timeoutMilliseconds;
  const maxBytes = (options.maxBytes === undefined) ? Infinity : options.maxBytes;
  const stopAfterFrames = options.stopAfterFrames || Infinity;
  // Indexing a GIF means reading all of it, so an oversized file is refused up
  // front, as the other full-file passes do. (A partial look for isAnimatedGif
  // reads only as far as its second frame, so the gate does not apply to it.)
  if (stopAfterFrames === Infinity && reader.size > maxBytes) {
    throw new IndexBudgetExceededError(
      `GIF is ${reader.size} bytes; indexing it means reading all of them, and `
      + `the caller's limit is ${maxBytes}`);
  }
  if (!(timeoutMilliseconds > 0)) {
    throw new IndexBudgetExceededError('no time allowed to index this GIF');
  }

  const onProgress = (typeof options.onProgress === 'function') ? options.onProgress : null;
  const startedAt = performance.now();
  let lastYieldedAt = startedAt;
  const frames = [];

  const report = (bytesRead) => {
    if (!onProgress) return;
    const elapsedMs = performance.now() - startedAt;
    const fraction = reader.size ? Math.min(1, bytesRead / reader.size) : 1;
    const etaMs = (fraction > 0 && fraction < 1) ? elapsedMs * (1 - fraction) / fraction : 0;
    try {
      onProgress({
        bytesRead, totalBytes: reader.size, fraction, elapsedMs, etaMs,
        framesFound: frames.length,
      });
    } catch (progressError) {
      // An indicator that throws is the host's bug, not ours; keep indexing.
    }
  };

  const cursor = new SequentialByteCursor(reader, {
    chunkBytes: options.chunkBytes,
    beforeRefill: async () => {
      const now = performance.now();
      if (now - startedAt > timeoutMilliseconds) {
        throw new IndexBudgetExceededError(
          `indexing this GIF did not finish within ${timeoutMilliseconds} ms `
          + `(read ${cursor.position} of ${reader.size} bytes)`);
      }
      report(cursor.position);
      if (now - lastYieldedAt > 16) {
        lastYieldedAt = now;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
  });

  // Header and logical screen descriptor: 6 + 7 bytes, then the global colour
  // table if the descriptor announces one.
  await cursor.ensure(13);
  const signature = new Uint8Array(6);
  for (let i = 0; i < 6; i++) signature[i] = cursor.peek(i);
  if (!startsWithGifSignature(signature)) throw new Error('not a GIF file');
  let canvasWidth = readUint16LittleEndian(cursor, 6);
  let canvasHeight = readUint16LittleEndian(cursor, 8);
  const screenFlags = cursor.peek(10);
  const globalColorTableBytes = (screenFlags & 0x80) ? 3 * (2 << (screenFlags & 0x07)) : 0;
  await cursor.ensure(13 + globalColorTableBytes);
  // The descriptor and the global colour table, verbatim: what the decoder needs
  // and the frames' own bytes do not carry. (The descriptor's pixel aspect ratio
  // byte is ignored, as every browser ignores it, so GIF pixels are square.)
  const description = new Uint8Array(7 + globalColorTableBytes);
  for (let i = 0; i < description.length; i++) description[i] = cursor.peek(6 + i);
  cursor.advance(13 + globalColorTableBytes);

  // The Graphic Control Extension seen since the last image, which applies to
  // the next one: its file offset (where that frame's bytes begin) and fields.
  let pendingControl = null;
  let stoppedEarlyBecause = null;

  try {
    while (frames.length < stopAfterFrames) {
      // A GIF without its trailer is common (truncated downloads, sloppy
      // writers) and every browser shows the frames it has; so do we.
      if (cursor.atEnd) break;
      await cursor.ensure(1);
      const introducer = cursor.peek(0);
      if (introducer === TRAILER) break;

      if (introducer === EXTENSION_INTRODUCER) {
        const extensionOffset = cursor.position;
        await cursor.ensure(2);
        const label = cursor.peek(1);
        cursor.advance(2);
        if (label === GRAPHIC_CONTROL_LABEL) {
          await cursor.ensure(1);
          const blockLength = cursor.peek(0);
          if (blockLength >= 4) {
            await cursor.ensure(5);
            const flags = cursor.peek(1);
            pendingControl = {
              offset: extensionOffset,
              disposal: (flags >> 2) & 0x07,
              hasTransparency: !!(flags & 0x01),
              delayCentiseconds: readUint16LittleEndian(cursor, 2),
            };
          }
        } else if (label === PLAIN_TEXT_LABEL) {
          // A control extension in front of a plain text block belongs to that
          // block, not to the next image. (Browsers render no plain text blocks,
          // so the block itself is simply stepped over.)
          pendingControl = null;
        }
        await skipSubBlocks(cursor);
        continue;
      }

      if (introducer === IMAGE_SEPARATOR) {
        const imageOffset = cursor.position;
        await cursor.ensure(10);
        const left = readUint16LittleEndian(cursor, 1);
        const top = readUint16LittleEndian(cursor, 3);
        const width = readUint16LittleEndian(cursor, 5);
        const height = readUint16LittleEndian(cursor, 7);
        const imageFlags = cursor.peek(9);
        const localColorTableBytes = (imageFlags & 0x80) ? 3 * (2 << (imageFlags & 0x07)) : 0;
        cursor.advance(10 + localColorTableBytes);
        await cursor.ensure(1);
        const minimumCodeSize = cursor.peek(0);
        if (minimumCodeSize < 1 || minimumCodeSize > LARGEST_MINIMUM_CODE_SIZE) {
          throw new Error(`GIF frame ${frames.length} declares an impossible LZW `
            + `code size (${minimumCodeSize})`);
        }
        cursor.advance(1);
        await skipSubBlocks(cursor);
        const offset = pendingControl ? pendingControl.offset : imageOffset;
        const storedDelay = pendingControl ? pendingControl.delayCentiseconds : 0;
        frames.push({
          offset,
          size: cursor.position - offset,
          isSync: false,   // decided once every frame is known, in markKeyframes
          delayCentiseconds: storedDelay < SHORTEST_HONORED_DELAY_CENTISECONDS
            ? SUBSTITUTE_DELAY_CENTISECONDS : storedDelay,
          left, top, width, height,
          disposal: pendingControl ? pendingControl.disposal : 0,
          hasTransparency: pendingControl ? pendingControl.hasTransparency : false,
        });
        pendingControl = null;
        continue;
      }

      // Anything else means the block structure has been lost. Browsers stop
      // drawing there and keep what came before; frames already read are whole
      // and exactly numbered, so keep them too — but a file that never got as
      // far as one frame is not a GIF we can read.
      stoppedEarlyBecause = `unexpected byte 0x${introducer.toString(16)} at offset `
        + `${cursor.position}`;
      break;
    }
  } catch (error) {
    // Running out of budget is the caller's limit, not the file's fault: say so.
    if (error instanceof IndexBudgetExceededError) throw error;
    // Otherwise the file ended inside a block — a truncated GIF. The frame that
    // was being read is incomplete and is dropped; the ones before it stand.
    stoppedEarlyBecause = error && error.message;
  }
  if (!frames.length) {
    throw new Error('this GIF contains no complete frames'
      + (stoppedEarlyBecause ? ` (${stoppedEarlyBecause})` : ''));
  }
  if (stoppedEarlyBecause && stopAfterFrames === Infinity) {
    console.warn(`exact-video-engine: this GIF's data ends early (${stoppedEarlyBecause}); `
      + `indexing the ${frames.length} complete frames before that point.`);
  }

  // A logical screen of zero size is invalid but turns up; browsers then size
  // the canvas to the frames, and so do we.
  if (!canvasWidth || !canvasHeight) {
    canvasWidth = Math.max(...frames.map((frame) => frame.left + frame.width));
    canvasHeight = Math.max(...frames.map((frame) => frame.top + frame.height));
  }
  markKeyframes(frames, canvasWidth, canvasHeight);
  report(cursor.position);

  return {
    frames,
    videoWidth: canvasWidth,
    videoHeight: canvasHeight,
    decoderConfig: {
      codec: GIF_CODEC,
      codedWidth: canvasWidth,
      codedHeight: canvasHeight,
      description,
    },
  };
}

// Mark the frames a decode run may start from: those whose picture, and the
// canvas every later frame is drawn onto, are the same whatever came before.
// A frame qualifies when
//   * it is frame 0 (nothing came before), or
//   * the frame before it covered the whole canvas and disposed to background,
//     so the canvas is blank when this frame is drawn, or
//   * it covers the whole canvas with no transparent pixels, so it overwrites
//     everything — unless it disposes to PREVIOUS, which afterwards restores
//     the canvas from before it, history and all.
// The flags are read from the control extension, not from decoded pixels, so a
// frame that declares a transparent colour and never uses it does not qualify.
// That costs only speed (a run starts earlier than it had to), never exactness.
function markKeyframes(frames, canvasWidth, canvasHeight) {
  const coversCanvas = (frame) => frame.left === 0 && frame.top === 0
    && frame.width >= canvasWidth && frame.height >= canvasHeight;
  for (let k = 0; k < frames.length; k++) {
    const frame = frames[k];
    const previous = frames[k - 1];
    frame.isSync = k === 0
      || (coversCanvas(previous) && previous.disposal === DISPOSE_TO_BACKGROUND)
      || (coversCanvas(frame) && !frame.hasTransparency
        && frame.disposal !== DISPOSE_TO_PREVIOUS);
  }
}

// Does this source hold a GIF with more than one frame? For a host deciding
// whether to open a .gif as a still image or as a clip: it reads only as far as
// the second frame, so it costs a fraction of indexing the whole file. Not a
// GIF at all, or unreadable, answers false.
async function isAnimatedGif(source) {
  try {
    const reader = createRangeReader(source);
    await reader.init();
    if (reader.size < 13) return false;
    const signature = new Uint8Array(await reader.read(0, 5));
    if (!startsWithGifSignature(signature)) return false;
    const table = await readGifFrameTable(reader, { stopAfterFrames: 2 });
    return table.frames.length > 1;
  } catch (error) {
    return false;
  }
}

// ------------------------------------------------------------------
// Decoding: LZW decompression and compositing, in plain JavaScript.
// ------------------------------------------------------------------


// Decompress one frame's LZW image data into colour indices, at most
// pixelCount of them. Returns the indices and how many were produced: a frame
// whose data runs short (or turns corrupt) leaves its remaining pixels
// undrawn, which is what browsers show.
function decodeGifLzw(minimumCodeSize, data, pixelCount) {
  const indices = new Uint8Array(pixelCount);
  const clearCode = 1 << minimumCodeSize;
  const endCode = clearCode + 1;
  // The string table, as prefix links and final bytes; a string is read out
  // backwards onto `stack` and then emitted in order.
  const prefix = new Uint16Array(LARGEST_CODE_COUNT);
  const suffix = new Uint8Array(LARGEST_CODE_COUNT);
  const stack = new Uint8Array(LARGEST_CODE_COUNT + 1);
  for (let code = 0; code < clearCode; code++) suffix[code] = code;

  let codeSize = minimumCodeSize + 1;
  let nextCode = endCode + 1;
  let previousCode = -1;
  let firstByteOfPrevious = 0;
  let bitBuffer = 0;
  let bitCount = 0;
  let position = 0;
  let count = 0;

  while (count < pixelCount) {
    while (bitCount < codeSize) {
      if (position >= data.length) return { indices, count };
      bitBuffer |= data[position++] << bitCount;
      bitCount += 8;
    }
    let code = bitBuffer & ((1 << codeSize) - 1);
    bitBuffer >>>= codeSize;
    bitCount -= codeSize;

    if (code === clearCode) {
      codeSize = minimumCodeSize + 1;
      nextCode = endCode + 1;
      previousCode = -1;
      continue;
    }
    if (code === endCode) break;
    if (previousCode === -1) {
      // The first code after a clear names a single colour; nothing to add yet.
      if (code >= clearCode) break;   // corrupt: stop drawing, as browsers do
      indices[count++] = code;
      previousCode = code;
      firstByteOfPrevious = code;
      continue;
    }

    const codeAsRead = code;
    let stackHeight = 0;
    if (code >= nextCode) {
      // The one code that may name the entry about to be made: the previous
      // string plus its own first byte.
      if (code > nextCode) break;     // corrupt
      stack[stackHeight++] = firstByteOfPrevious;
      code = previousCode;
    }
    while (code > endCode) {
      stack[stackHeight++] = suffix[code];
      code = prefix[code];
    }
    firstByteOfPrevious = code;
    stack[stackHeight++] = code;

    if (nextCode < LARGEST_CODE_COUNT) {
      prefix[nextCode] = previousCode;
      suffix[nextCode] = firstByteOfPrevious;
      nextCode += 1;
      if (nextCode === (1 << codeSize) && codeSize < 12) codeSize += 1;
    }
    previousCode = codeAsRead;
    while (stackHeight > 0 && count < pixelCount) indices[count++] = stack[--stackHeight];
  }
  return { indices, count };
}

// Pull one frame's fields out of its sample bytes (see readGifFrameTable for
// what a sample spans): the control extension's disposal and transparency, the
// image descriptor, the local colour table, and the LZW data with its sub-block
// length bytes removed.
function parseGifFrameSample(bytes) {
  const frame = {
    disposal: 0, hasTransparency: false, transparentIndex: -1,
    left: 0, top: 0, width: 0, height: 0, interlaced: false,
    localColorTable: null, minimumCodeSize: 2, imageData: new Uint8Array(0),
  };
  let position = 0;
  const readUint16 = (at) => bytes[at] | (bytes[at + 1] << 8);
  // Returns the position just past a sub-block chain, collecting its data when
  // asked to.
  const walkSubBlocks = (start, pieces) => {
    let at = start;
    while (at < bytes.length) {
      const length = bytes[at];
      if (length === 0) return at + 1;
      if (pieces) pieces.push(bytes.subarray(at + 1, Math.min(bytes.length, at + 1 + length)));
      at += 1 + length;
    }
    return at;
  };

  while (position < bytes.length && bytes[position] === EXTENSION_INTRODUCER) {
    const label = bytes[position + 1];
    if (label === GRAPHIC_CONTROL_LABEL && bytes[position + 2] >= 4) {
      const flags = bytes[position + 3];
      frame.disposal = (flags >> 2) & 0x07;
      frame.hasTransparency = !!(flags & 0x01);
      frame.transparentIndex = bytes[position + 6];
    }
    position = walkSubBlocks(position + 2, null);
  }
  if (bytes[position] !== IMAGE_SEPARATOR) {
    throw new Error('GIF frame sample holds no image descriptor');
  }
  frame.left = readUint16(position + 1);
  frame.top = readUint16(position + 3);
  frame.width = readUint16(position + 5);
  frame.height = readUint16(position + 7);
  const imageFlags = bytes[position + 9];
  frame.interlaced = !!(imageFlags & 0x40);
  position += 10;
  if (imageFlags & 0x80) {
    const tableBytes = 3 * (2 << (imageFlags & 0x07));
    frame.localColorTable = bytes.subarray(position, position + tableBytes);
    position += tableBytes;
  }
  frame.minimumCodeSize = bytes[position];
  const pieces = [];
  walkSubBlocks(position + 1, pieces);
  const imageData = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let filled = 0;
  for (const piece of pieces) { imageData.set(piece, filled); filled += piece.length; }
  frame.imageData = imageData;
  return frame;
}

// The row each successive line of an interlaced image lands on: every 8th row
// from 0, every 8th from 4, every 4th from 2, then every 2nd from 1.
function interlacedRowOrder(height) {
  const rows = new Int32Array(height);
  let line = 0;
  for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) {
    for (let row = start; row < height; row += step) rows[line++] = row;
  }
  return rows;
}

// Replays a GIF's frames onto an RGBA canvas, one frame's bytes at a time, in
// decode order from a keyframe. Pure JavaScript with no browser objects, so it
// is testable in plain Node; GifFrameDecoder wraps it for the decode driver.
class GifCompositor {
  // description: decoderConfig.description — the logical screen descriptor
  // followed by the global colour table (see readGifFrameTable).
  constructor(description, width, height) {
    this.width = width;
    this.height = height;
    const flags = description.length >= 7 ? description[4] : 0;
    this.globalColorTable = (flags & 0x80)
      ? description.subarray(7, 7 + 3 * (2 << (flags & 0x07))) : null;
    this.reset();
  }

  // Back to the state before frame 0: a fully transparent canvas. A decode run
  // only ever starts at a keyframe, and a keyframe is by definition a frame
  // that this state cannot affect.
  reset() {
    this.canvas = new Uint8ClampedArray(this.width * this.height * 4);
    // What the previous frame's disposal method asks for before the next frame
    // is drawn: {method, left, top, right, bottom, savedPixels}.
    this._pendingDisposal = null;
  }

  // Draw one frame (its sample bytes) and return the canvas, which the caller
  // must copy before the next call.
  composite(bytes) {
    const frame = parseGifFrameSample(bytes);
    this._applyPendingDisposal();

    // The frame's rectangle, clipped to the canvas.
    const left = Math.min(frame.left, this.width);
    const top = Math.min(frame.top, this.height);
    const right = Math.min(frame.left + frame.width, this.width);
    const bottom = Math.min(frame.top + frame.height, this.height);
    const savedPixels = (frame.disposal === DISPOSE_TO_PREVIOUS)
      ? this._copyRectangle(left, top, right, bottom) : null;

    // A frame with no colour table at all (neither its own nor a global one)
    // has nothing to draw with; its pixels stay as they were.
    const colorTable = frame.localColorTable || this.globalColorTable;
    const colorCount = colorTable ? Math.floor(colorTable.length / 3) : 0;
    const { indices, count } = decodeGifLzw(
      Math.min(frame.minimumCodeSize, LARGEST_MINIMUM_CODE_SIZE), frame.imageData,
      frame.width * frame.height);
    const rows = frame.interlaced ? interlacedRowOrder(frame.height) : null;
    const transparentIndex = frame.hasTransparency ? frame.transparentIndex : -1;

    const canvas = this.canvas;
    for (let line = 0; line < frame.height; line++) {
      const lineStart = line * frame.width;
      if (lineStart >= count) break;
      const y = frame.top + (rows ? rows[line] : line);
      if (y >= bottom) continue;
      const lineEnd = Math.min(count, lineStart + Math.min(frame.width, right - frame.left));
      let target = (y * this.width + frame.left) * 4;
      for (let source = lineStart; source < lineEnd; source++, target += 4) {
        const colorIndex = indices[source];
        // Out-of-range indices are drawn as nothing, like the transparent one.
        if (colorIndex === transparentIndex || colorIndex >= colorCount) continue;
        canvas[target] = colorTable[colorIndex * 3];
        canvas[target + 1] = colorTable[colorIndex * 3 + 1];
        canvas[target + 2] = colorTable[colorIndex * 3 + 2];
        canvas[target + 3] = 255;
      }
    }

    this._pendingDisposal = { method: frame.disposal, left, top, right, bottom, savedPixels };
    return canvas;
  }

  _applyPendingDisposal() {
    const disposal = this._pendingDisposal;
    if (!disposal) return;
    this._pendingDisposal = null;
    const { left, top, right, bottom } = disposal;
    if (disposal.method === DISPOSE_TO_BACKGROUND) {
      // Every browser clears to transparent rather than to the background
      // colour the logical screen names, and so do we.
      for (let y = top; y < bottom; y++) {
        this.canvas.fill(0, (y * this.width + left) * 4, (y * this.width + right) * 4);
      }
    } else if (disposal.method === DISPOSE_TO_PREVIOUS) {
      const rowBytes = (right - left) * 4;
      for (let y = top; y < bottom; y++) {
        this.canvas.set(
          disposal.savedPixels.subarray((y - top) * rowBytes, (y - top + 1) * rowBytes),
          (y * this.width + left) * 4);
      }
    }
  }

  _copyRectangle(left, top, right, bottom) {
    const rowBytes = (right - left) * 4;
    const copy = new Uint8ClampedArray(rowBytes * (bottom - top));
    for (let y = top; y < bottom; y++) {
      const start = (y * this.width + left) * 4;
      copy.set(this.canvas.subarray(start, start + rowBytes), (y - top) * rowBytes);
    }
    return copy;
  }
}

// A VideoDecoder in shape — same constructor, configure / decode / flush /
// reset / close, decodeQueueSize and output callback — so the engine's decode
// driver uses it exactly as it uses ImageFrameDecoder or a real VideoDecoder.
// Unlike ImageFrameDecoder it keeps state between frames (the canvas), and it
// relies on the driver's ordinary contract for that: reset() before each run,
// and each run starting at a keyframe the index marked.
class GifFrameDecoder {
  constructor({ output, error }) {
    this._output = output;
    this._onError = error;
    this.state = 'unconfigured';   // 'unconfigured' | 'configured' | 'closed'
    this.decodeQueueSize = 0;
    this._compositor = null;
    // Frames go through one at a time, in order, and come out asynchronously
    // as a VideoDecoder's do. Bumped by reset() and close() so work queued
    // against a previous run is dropped rather than drawn onto the next one.
    this._chain = Promise.resolve();
    this._generation = 0;
  }

  configure(config) {
    if (this.state === 'closed') throw new Error('GifFrameDecoder is closed');
    if (!config || !isGifCodec(config.codec)) {
      throw new TypeError(`GifFrameDecoder cannot decode '${config && config.codec}'`);
    }
    const given = config.description;
    const description = given instanceof Uint8Array ? given
      : ArrayBuffer.isView(given)
        ? new Uint8Array(given.buffer, given.byteOffset, given.byteLength)
        : new Uint8Array(given || 0);
    if (!this._compositor
        || this._compositor.width !== config.codedWidth
        || this._compositor.height !== config.codedHeight) {
      this._compositor = new GifCompositor(description, config.codedWidth, config.codedHeight);
    } else {
      this._compositor.reset();
    }
    this.state = 'configured';
  }

  decode(chunk) {
    if (this.state !== 'configured') throw new Error('GifFrameDecoder is not configured');
    // Copied now: the caller may reuse the chunk the moment decode() returns.
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    const { timestamp, duration } = chunk;
    const generation = this._generation;
    this.decodeQueueSize += 1;
    this._chain = this._chain
      .then(() => this._decodeOne(bytes, timestamp, duration, generation))
      .then(() => { this.decodeQueueSize -= 1; },
        () => { this.decodeQueueSize -= 1; });
  }

  _decodeOne(bytes, timestamp, duration, generation) {
    if (generation !== this._generation || this.state !== 'configured') return;
    try {
      const canvas = this._compositor.composite(bytes);
      // The VideoFrame constructor copies the pixels, so the canvas is free to
      // be drawn on again straight away.
      this._output(new VideoFrame(canvas, {
        format: 'RGBA',
        codedWidth: this._compositor.width,
        codedHeight: this._compositor.height,
        timestamp,
        duration,
      }));
    } catch (error) {
      // Fatal, as a VideoDecoder error is: the engine marks itself failed and
      // tells the host, rather than show a picture built on a broken frame.
      this.state = 'closed';
      this._onError(error);
    }
  }

  async flush() {
    await this._chain;
  }

  reset() {
    this._generation += 1;
    this._chain = Promise.resolve();
    this.decodeQueueSize = 0;
    this.state = 'unconfigured';
  }

  close() {
    this._generation += 1;
    this._chain = Promise.resolve();
    this.decodeQueueSize = 0;
    this._compositor = null;
    this.state = 'closed';
  }
}
// A build faster than this is not worth caching: a classic single-moov MP4
// indexes in a few range reads and would only churn the cache, while a
// full-file pass (WebM, fragmented MP4, Ogg) that took this long once is
// exactly the cost the cache exists to not pay twice. Matches the npimage
// heuristic. Overridable per call (options.cacheMinimumBuildMilliseconds),
// which the tests use to force tiny fixtures through the cache path.
const CACHE_MINIMUM_BUILD_MILLISECONDS = 500;

// ==================================================================
// ContainerIndex — everything the container tells us, with nothing decoded.
//
// This is the piece both engines want and neither can get from a <video>
// element: the real per-frame presentation timestamp table (B-frame safe,
// variable-frame-rate safe), plus (where the container carries them) the sample
// table, the display rotation, and the decoder configuration. Building it never
// decodes a frame, so it works in browsers that have no WebCodecs at all, which
// is exactly what makes the <video> fallback frame-exact rather than fps-guessing.
//
// Five containers, five ways in, one table out.
//
//   * ISOBMFF (mp4/m4v/mov) goes through mp4box. A classic single-`moov` file is
//     the cheap case: a few range reads hand back a full sample table (times,
//     byte ranges, keyframes, decoder configuration) however long the clip is. A
//     FRAGMENTED file (fMP4/CMAF: the samples live in `moof` boxes scattered the
//     length of the file, not in the `moov`) is not cheap — its sample table is
//     empty at `onReady`, so we keep feeding the whole file through mp4box, and
//     that full-file pass takes the same budget/progress contract as the WebM and
//     Ogg scans below.
//   * WebM/Matroska goes through readMatroskaFrameTable, a sequential pass over the
//     whole file (Matroska keeps no central sample table) that reads every block's
//     header and skips its payload. It collects the presentation times AND the
//     frames' byte ranges and keyframe flags, so a Matroska index is a full one:
//     the <video> path gets its exact timestamps, and WebCodecs gets a sample table
//     plus a decoderConfig built from the track's CodecID/CodecPrivate — for H.264,
//     HEVC, VP8, VP9 and AV1. A codec we cannot configure leaves decoderConfig null
//     and the clip on the <video> tier, which is always available for Matroska.
//   * Ogg/Theora goes through readOggFrameTable, likewise a full-file pass for the
//     timestamps alone, and likewise no sample table or decoder configuration —
//     Ogg plays only through the native <video> path (Firefox), never WebCodecs.
//   * AVI (RIFF/`AVI `) goes through readAviFrameTable, and is the odd one out: it
//     builds a FULL decode-order sample table plus a decoderConfig, exactly like
//     the ISOBMFF path, NOT a timestamps-only table like WebM/Ogg. It must, because
//     no browser plays AVI through a <video> element — there is no native tier for
//     it — so the WebCodecs engine is the only way an AVI ever plays, and that
//     engine needs the sample table and the decoder configuration. Building the
//     table does not read the frame bytes (the idx1 / OpenDML index enumerates
//     them), only the header, the index, and the first keyframe (for the H.264
//     SPS/PPS, from which the AVCC decoder configuration is built).
//     An AVI whose codec WebCodecs cannot decode yields no decoderConfig and is
//     refused cleanly, since it has no native fallback to land on.
//   * GIF goes through readGifFrameTable, and is AVI's shape for AVI's reason: a
//     full sample table plus a decoderConfig, because no <video> element plays a
//     GIF and so WebCodecs is the only tier. Like WebM and Ogg it keeps no
//     central index, so building the table is a sequential pass over the whole
//     file (every image's data is stepped over, never decompressed). Its frames
//     decode through GifFrameDecoder, in JavaScript, not a VideoDecoder.
//
// `supportsWebCodecs` is how the ladder in createBestEngine tells a decodable
// index (ISOBMFF, AVI, GIF, and Matroska with a codec we can configure) from a
// native-only one (Ogg, and Matroska carrying something more exotic).
//
// Anything else (HLS and other segmented delivery, raw elementary streams) still
// fails here, and the <video> element cannot play those either. That is the
// intended refusal, not a bug.
// ==================================================================

// A frame turned up whose display position sorts before one already published,
// which means the watermark that published it was not a watermark at all. Its
// own class because it is the one failure that cannot be softened into a
// truncated index: the frames already handed out are the wrong frames, not
// merely fewer of them. See ContainerIndex.load and _appendDisplayFrames.
class CertifiedPrefixViolationError extends Error {
  constructor(message) { super(message); this.name = 'CertifiedPrefixViolationError'; }
}

// Which setup record an ISOBMFF codec string's reorder declaration lives in, and
// what it says. `avc3` and `hev1` keep their parameter sets in the frames rather
// than in the `stsd`, so their description is empty or absent and the answer is
// honestly "unknown" — the same as for a codec that declares nothing at all.
// A QuickTime/MP4 track whose samples are whole JPEG images. The sample entry
// is plain `jpeg`; Motion JPEG A and B (`mjpa`, `mjpb`) are deliberately absent,
// since those wrap their fields in extra framing rather than storing one JPEG
// per sample, and a JPEG decoder handed one would fail or decode half a picture.
// mp4box sorts a track into video, audio or metadata by recognizing its sample
// entry, and `jpeg` is not one it knows — so a Motion JPEG QuickTime file
// arrives with an empty videoTracks list and its video track filed under
// metadata. Nothing is missing from the file or from what mp4box parsed of it;
// only the classification is wrong. So rather than teach mp4box a sample entry,
// recognize this one case and supply the `video` shape a video track would have
// carried. Returns null for any file where that is not what is going on, which
// leaves the caller's "no video track" refusal exactly as it was.
function motionJpegTrack(file, info) {
  for (const track of (info.tracks || [])) {
    const trak = file.getTrackById(track.id);
    const entry = trak && trak.mdia && trak.mdia.minf.stbl.stsd.entries[0];
    if (!entry || !isobmffMotionJpegSampleEntry(entry.type)) continue;
    // The handler is the file's own statement that this track is visual, and it
    // is right even where mp4box's classification is not.
    if (trak.mdia.hdlr && trak.mdia.hdlr.handler !== 'vide') continue;
    const width = entry.width || track.track_width;
    const height = entry.height || track.track_height;
    if (!width || !height) continue;
    return {
      ...track,
      codec: entry.type,
      video: { width, height },
      matrix: track.matrix || (trak.tkhd && trak.tkhd.matrix),
    };
  }
  return null;
}

function isobmffMotionJpegSampleEntry(codec) {
  return codec === 'jpeg';
}

// ------------------------------------------------------------------
// MPEG-4 Part 2 (`mp4v`) — read the track, name the codec, decode nowhere.
//
// This is what OpenCV's VideoWriter writes by default (`VideoWriter_fourcc(*'mp4v')`),
// so it is what a great many lab pipelines have on disk, and until now the engine
// refused those files with "no video track in file" — which is both unhelpful and
// untrue.
//
// The situation is exactly motionJpegTrack's: mp4box.js registers a sample entry
// for avc1/avc3/hvc1/hev1/vp08/vp09/av01 and nothing else, so an `mp4v` entry is
// parsed as an opaque box, the track is filed under `metadata` rather than
// `video`, and info.videoTracks comes back empty. Nothing is missing from the
// file — the sample table (byte ranges, sync flags, per-frame times) is parsed
// exactly as it would be for H.264 — only the classification and the sample
// entry's own fields are. So, as there, recognize the one case and supply the
// `video` shape a video track would have carried.
//
// What this does NOT do is make the clip decodable. No Blink or Gecko build ships
// an MPEG-4 Part 2 decoder in either WebCodecs or the <video> element, so on
// Chrome and Firefox this turns "we could not read the container" into an honest
// "the container is fine, the codec is undecodable here" — which is the error
// message the host actually needs, and the reason to do this even where it cannot
// end in playback. WebKit's <video> element decodes MPEG-4 Part 2 through
// AVFoundation, so on Safari the clip plays, and this index is what makes it
// frame-exact there.
const MPEG4_VISUAL_OBJECT_TYPE_INDICATION = 0x20;
const ELEMENTARY_STREAM_DESCRIPTOR_TAG = 0x03;
const DECODER_CONFIG_DESCRIPTOR_TAG = 0x04;
const DECODER_SPECIFIC_INFO_TAG = 0x05;
// The start code that opens a VisualObjectSequence header, whose next byte is the
// profile_and_level_indication an `mp4v.20.<n>` codec string names.
const VISUAL_OBJECT_SEQUENCE_START_CODE = [0x00, 0x00, 0x01, 0xb0];

// One MPEG-4 systems descriptor: a tag byte, then a length spread over one to
// four bytes with a continuation bit set on all but the last.
function readMpeg4Descriptor(bytes, offset) {
  const tag = bytes[offset];
  let cursor = offset + 1;
  let length = 0;
  for (let i = 0; i < 4 && cursor < bytes.length; i++) {
    const byte = bytes[cursor];
    cursor += 1;
    length = (length << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) break;
  }
  return { tag, bodyOffset: cursor, end: cursor + length };
}

// The `esds` box body (past its version and flags) down to the two things a
// decoder configuration wants: which codec this elementary stream carries, and
// its out-of-band setup bytes. Returns null if the descriptor tree is not the
// shape the specification requires, which is the same answer as "not ours".
function readElementaryStreamDescriptor(esdsBody) {
  if (esdsBody.length < 5) return null;
  const bytes = esdsBody.subarray(4);   // past version + flags
  const elementaryStream = readMpeg4Descriptor(bytes, 0);
  if (elementaryStream.tag !== ELEMENTARY_STREAM_DESCRIPTOR_TAG) return null;

  // ES_ID (2 bytes) then a flags byte, whose top three bits each add an optional
  // field before the descriptors we are after. libavformat sets none of them, but
  // reading them properly costs six lines and is the difference between working
  // for every muxer and working for the one that wrote the file in front of us.
  let cursor = elementaryStream.bodyOffset + 2;
  const flags = bytes[cursor];
  cursor += 1;
  if (flags & 0x80) cursor += 2;                  // depends on another stream
  if (flags & 0x40) cursor += 1 + bytes[cursor];  // a URL, length-prefixed
  if (flags & 0x20) cursor += 2;                  // an object clock reference

  while (cursor < elementaryStream.end && cursor < bytes.length) {
    const descriptor = readMpeg4Descriptor(bytes, cursor);
    if (descriptor.tag !== DECODER_CONFIG_DESCRIPTOR_TAG) {
      cursor = descriptor.end;
      continue;
    }
    const objectTypeIndication = bytes[descriptor.bodyOffset];
    // Past the object type indication (1), the stream type and buffer size (4),
    // and the maximum and average bit rates (8) lie the nested descriptors.
    let inner = descriptor.bodyOffset + 13;
    let decoderSpecificInfo = null;
    while (inner < descriptor.end && inner < bytes.length) {
      const nested = readMpeg4Descriptor(bytes, inner);
      if (nested.tag === DECODER_SPECIFIC_INFO_TAG) {
        decoderSpecificInfo = bytes.subarray(nested.bodyOffset,
          Math.min(nested.end, bytes.length));
      }
      inner = nested.end;
    }
    return { objectTypeIndication, decoderSpecificInfo };
  }
  return null;
}

// Walk the child boxes appended to a sample entry, looking for one type.
function findSampleEntryChildBox(sampleEntryBytes, startOffset, wantedType) {
  const view = new DataView(sampleEntryBytes.buffer,
    sampleEntryBytes.byteOffset, sampleEntryBytes.byteLength);
  let offset = startOffset;
  while (offset + 8 <= sampleEntryBytes.length) {
    const size = view.getUint32(offset);
    if (size < 8 || offset + size > sampleEntryBytes.length) return null;
    const type = String.fromCharCode(
      sampleEntryBytes[offset + 4], sampleEntryBytes[offset + 5],
      sampleEntryBytes[offset + 6], sampleEntryBytes[offset + 7]);
    if (type === wantedType) {
      return sampleEntryBytes.subarray(offset + 8, offset + size);
    }
    offset += size;
  }
  return null;
}

// A VisualSampleEntry's fixed fields, given the box body mp4box hands back with
// the eight-byte box header and the six reserved bytes plus data_reference_index
// already consumed (its `hdr_size`). What remains starts with 16 bytes of
// pre_defined and reserved, then the coded dimensions; the child boxes that carry
// the real codec configuration begin 70 bytes in, past the resolutions, the frame
// count, the 32-byte compressor name and the depth.
const VISUAL_SAMPLE_ENTRY_CHILD_BOXES_OFFSET = 70;

// Everything an `mp4v` sample entry states, or null if these bytes are not an
// MPEG-4 Part 2 one. Exported for test/mp4v-sample-entry-test.mjs, which pins the
// parsing against real muxer output without needing mp4box or a browser.
function readMpeg4VisualSampleEntry(sampleEntryBytes) {
  if (!sampleEntryBytes
      || sampleEntryBytes.length < VISUAL_SAMPLE_ENTRY_CHILD_BOXES_OFFSET) return null;
  const view = new DataView(sampleEntryBytes.buffer,
    sampleEntryBytes.byteOffset, sampleEntryBytes.byteLength);
  const esdsBody = findSampleEntryChildBox(sampleEntryBytes,
    VISUAL_SAMPLE_ENTRY_CHILD_BOXES_OFFSET, 'esds');
  if (!esdsBody) return null;
  const descriptor = readElementaryStreamDescriptor(esdsBody);
  // An `mp4v` sample entry is the generic MPEG-4 elementary stream box: the
  // object type indication inside it, not the four-character code, is what says
  // the stream is MPEG-4 Part 2 video rather than something else entirely.
  if (!descriptor
      || descriptor.objectTypeIndication !== MPEG4_VISUAL_OBJECT_TYPE_INDICATION) return null;

  const decoderSpecificInfo = descriptor.decoderSpecificInfo;
  // The profile and level, where the setup bytes open with the sequence header
  // that declares them. A stream that keeps its headers in-band carries no
  // DecoderSpecificInfo at all, and then the codec string honestly stops short
  // rather than inventing a level.
  const declaresSequenceHeader = decoderSpecificInfo
    && decoderSpecificInfo.length > VISUAL_OBJECT_SEQUENCE_START_CODE.length
    && VISUAL_OBJECT_SEQUENCE_START_CODE.every(
      (byte, i) => decoderSpecificInfo[i] === byte);
  const profileLevel = declaresSequenceHeader
    ? decoderSpecificInfo[VISUAL_OBJECT_SEQUENCE_START_CODE.length] : null;

  return {
    width: view.getUint16(16),
    height: view.getUint16(18),
    // RFC 6381's form: the four-character code, the object type indication in
    // hexadecimal, and the profile_and_level_indication in decimal. OpenCV's
    // default output is Simple Profile Level 1, so `mp4v.20.1`.
    codec: profileLevel === null ? 'mp4v.20' : `mp4v.20.${profileLevel}`,
    decoderSpecificInfo: decoderSpecificInfo || undefined,
  };
}

// The `video` track shape for an MPEG-4 Part 2 track mp4box filed as metadata,
// or null for any file where that is not what is going on — which leaves the
// caller's "no video track" refusal exactly as it was.
function mpeg4VisualTrack(file, info) {
  for (const track of (info.tracks || [])) {
    const trak = file.getTrackById(track.id);
    const entry = trak && trak.mdia && trak.mdia.minf.stbl.stsd.entries[0];
    if (!entry || entry.type !== 'mp4v' || !entry.data) continue;
    // The handler is the file's own statement that this track is visual, and it
    // is right even where mp4box's classification is not.
    if (trak.mdia.hdlr && trak.mdia.hdlr.handler !== 'vide') continue;
    const sampleEntry = readMpeg4VisualSampleEntry(entry.data);
    if (!sampleEntry) continue;
    const width = sampleEntry.width || track.track_width;
    const height = sampleEntry.height || track.track_height;
    if (!width || !height) continue;
    return {
      ...track,
      codec: sampleEntry.codec,
      video: { width, height },
      matrix: track.matrix || (trak.tkhd && trak.tkhd.matrix),
      // Carried here rather than re-read in _codecDescription: the sample entry
      // is one mp4box did not parse, so the bytes come from this walk or from a
      // second identical one.
      decoderSpecificInfo: sampleEntry.decoderSpecificInfo,
    };
  }
  return null;
}
// ------------------------------------------------------------------

// Codecs with no presentation reordering, by WebCodecs codec string: their
// frames are stored in the order they are shown. This is a property of the
// codecs — VP8 has no B-frames at all, and VP9's altref frames are hidden inside
// superframes rather than reordered for display — not a habit of muxers, which
// is why a frame can be settled the moment the next one is read. (AV1 reorders,
// and its sequence header declares no bound we can read.)
function isobmffCodecHasNoPresentationReordering(codec) {
  return /^(vp08|vp8|vp09)/.test(codec);
}

class ContainerIndex extends EventTarget {
  constructor(reader) {
    super();
    this.reader = reader;
    this.timescale = 1;
    this.containerFormat = null;     // 'isobmff' | 'matroska' | 'ogg' | 'avi' | 'gif'

    // Decode-order sample table (no frame bytes): {offset, size, isSync, cts,
    // duration}. The byte ranges the decoder will later fetch on demand.
    this.samples = null;
    this.keyframeDecodeIndices = null;   // sorted decode indices of sync samples

    // Display order (samples sorted by composition time).
    this.presentationTimes = null;   // Float64Array, seconds, frame 0 at t = 0
    this.frameDurations = null;      // Float64Array, seconds
    this.displayToDecode = null;     // Int32Array, displayIndex -> decode index
    this.microsToDisplay = null;     // Map<chunkTimestampMicros, displayIndex>

    this.decoderConfig = null;
    // True when this.samples carry an Annex B bitstream (AVI's H.264) that the
    // decode path must convert to length-prefixed AVCC before feeding the decoder,
    // which is configured in AVCC mode (decoderConfig.description present). False
    // for containers whose samples are already length-prefixed (ISOBMFF).
    this.samplesAreAnnexB = false;
    this.rotation = 0;               // 0/90/180/270
    this.videoWidth = 0;             // upright stored-pixel dimensions (rotation applied)
    this.videoHeight = 0;
    // Width ÷ height of one upright stored pixel as the container says it should
    // be shown. 1 for square pixels (the ordinary case); an anamorphic clip —
    // HandBrake's "automatic anamorphic" output, DV, some broadcast masters —
    // stores fewer or more columns than it displays. videoWidth/videoHeight stay
    // the STORED pixel counts either way, so frame pixels are addressed exactly;
    // the picture is shown videoWidth × pixelAspectRatio wide.
    this.pixelAspectRatio = 1;
    this.numFrames = 0;
    this.duration = 0;               // seconds (sum of real frame durations)
    // True when a trimming edit list excluded samples from the display tables
    // (the sample table still holds them for the decoder). Recorded because not
    // every browser honors a trim the same way — Gecko presents the untrimmed
    // frames, a whole-frame shift no runtime check can see — and the native
    // engine refuses the combination rather than mislabel every frame.
    this.trimmedByEditList = false;

    // Set by fromSource: true when this index was hydrated from the IndexedDB
    // cache rather than parsed out of the container, and (on a build that was
    // stored) the promise of the best-effort cache write, so a caller that wants
    // to observe the store — a test, mainly — can await it. Neither affects the
    // index's contents: a hydrated index answers every query identically to a
    // freshly built one, or it would not have been trusted.
    this.fromCache = false;
    this.cacheWritePromise = null;

    // ----------------------------------------------------------------
    // Growth. An index that comes out of a full-file pass can be published in
    // certified prefixes while the pass is still running, so a host can name and
    // show the opening frames of a two-hour WebM without waiting for its last
    // byte (see the certified-prefix note above _appendDisplayFrames).
    //
    // 'growing'   more frames are still coming
    // 'complete'  the whole container has been read; this table is final
    // 'truncated' the pass stopped early (a budget, a corrupt tail, an ordering
    //             violation). What is here is final; nothing more is coming.
    //
    // A one-shot build is 'complete' from the moment it is handed back, so a host
    // that never opts into growth sees exactly what it always did.
    // ----------------------------------------------------------------
    this.completionState = 'complete';
    this.completionError = null;
    // The presentation time (seconds, on the normalized display timeline) through
    // which this index is certified. Equal to `duration` — named separately
    // because that is the question a host asks of a growing index.
    this.indexedThroughSeconds = 0;
    // The container's DECLARED total duration in seconds, where it states one
    // (Matroska's Info/Duration), so a scrubber can size itself before the pass
    // finishes rather than grow a track under the user's cursor. 0 when the
    // container states none. NEVER used for frame mapping — a declared duration
    // is a claim, and only the scanned table names frames.
    this.expectedDuration = 0;

    // Backing buffers for the display tables, grown by doubling. The public
    // presentationTimes / frameDurations / displayToDecode are subarray VIEWS
    // onto these, so `.length` is always the certified frame count and every
    // existing reader of them (frameAtTime, midpointOfFrame, both engines) works
    // unchanged against a table that is still growing.
    this._presentationTimesBuffer = null;
    this._frameDurationsBuffer = null;
    this._displayToDecodeBuffer = null;
    this._displayCount = 0;
    // The composition time display frame 0 sits at, frozen at the first publish
    // so that t = 0 means one thing for the life of the index.
    this._compositionTimeOrigin = 0;
    this._editWindow = null;
  }

  // Has this index what a VideoDecoder needs — the byte ranges of every sample,
  // and the codec's configuration? True for ISOBMFF, AVI, and Matroska whose
  // codec we could configure; false for Ogg (timestamps only) and for a Matroska
  // track whose codec we could not, both of which can still make the <video>
  // element frame-exact.
  get supportsWebCodecs() { return !!(this.samples && this.decoderConfig); }

  // options.timeoutMilliseconds / options.maxBytes / options.onProgress /
  // options.chunkBytes bound and report the full-file passes (WebM, Ogg, and a
  // FRAGMENTED MP4 — see readMatroskaFrameTable / readOggFrameTable /
  // _demuxIsobmff). They are inert for a classic single-`moov` MP4, which is a
  // handful of range reads however long the clip is.
  // options.publishPartialIndex makes a full-file pass publish each certified
  // prefix as it goes (Matroska only so far), and options.onIndexCreated hands
  // the index over the moment it exists — before a byte has been parsed — so a
  // caller can subscribe to 'extended' / 'complete' / 'truncated' and use the
  // opening frames while the rest of the file is still going past. Without
  // publishPartialIndex the index is handed back finished, exactly as before.
  static async load(reader, options = {}) {
    const index = new ContainerIndex(reader);
    if (typeof options.onIndexCreated === 'function') options.onIndexCreated(index);
    try {
      if (await ContainerIndex._isMatroska(reader)) await index._demuxMatroska(reader, options);
      else if (await ContainerIndex._isOgg(reader)) await index._demuxOgg(reader, options);
      else if (await ContainerIndex._isAvi(reader)) await index._demuxAvi(reader, options);
      else if (await ContainerIndex._isGif(reader)) await index._demuxGif(reader, options);
      else await index._demuxIsobmff(reader, options);
    } catch (err) {
      // One failure is not survivable, and it is the one that says so: a frame
      // turning up before one already published means the watermark that let
      // that frame out was wrong, so the numbers already handed over are wrong
      // too. Keeping them as a truncated index would hand the host exactly the
      // frame numbers this error exists to say cannot be trusted, so it goes
      // straight out and the clip is refused.
      if (err instanceof CertifiedPrefixViolationError) throw err;
      // Everything else is a pass that stopped early rather than one that lied.
      // A pass that had already published a certified prefix keeps it. Those
      // frames were certified BEFORE they went out — the guarantee is that every
      // frame number reported is exact and permanent, not that every clip can be
      // read to the end — so a budget running out or a corrupt tail takes away
      // only the frames we never got to. A build that had published nothing has
      // nothing to stand on and throws, exactly as it always did.
      if (index.completionState === 'growing' && index.numFrames > 0) {
        index._truncateTables(err);
        return index;
      }
      throw err;
    }
    return index;
  }

  // Build an index straight from a source, for hosts that want the frame table
  // without instantiating an engine. This is also where the index cache lives:
  // an expensive build (a full-file pass over a WebM, fragmented MP4, or Ogg)
  // is stored in IndexedDB and reused when the SAME clip is opened again.
  //
  // Sameness is proven, never assumed — a stale cached index is a WRONG index,
  // the silent off-by-one this library exists to prevent — so the key is the
  // source's full identity ((name, size, lastModified) for a File; URL + size +
  // strong ETag/Last-Modified for a URL; see deriveIndexCacheKey), and anything
  // doubtful is a miss and a rebuild. Every cache failure degrades to
  // rebuilding, never to guessing. options.cache: false skips the cache
  // entirely; options.cacheMinimumBuildMilliseconds overrides the store
  // threshold (tests force it to 0 so tiny fixtures exercise the cache path).
  static async fromSource(source, options = {}) {
    const reader = createRangeReader(source);
    await reader.init();

    const cacheKey = (options.cache === false)
      ? null : deriveIndexCacheKey(source, reader);
    if (cacheKey) {
      const payload = await loadCachedIndexPayload(cacheKey);
      if (payload) {
        const cachedIndex = new ContainerIndex(reader);
        // hydrate can still refuse (a schema mismatch that slipped the version
        // check); that is a miss like any other, and we fall through to a build.
        if (hydrateContainerIndex(cachedIndex, payload)) {
          cachedIndex.fromCache = true;
          return cachedIndex;
        }
      }
    }

    const buildStartedAt = performance.now();
    const index = await ContainerIndex.load(reader, options);
    const buildMilliseconds = performance.now() - buildStartedAt;
    const minimumBuildMilliseconds = (options.cacheMinimumBuildMilliseconds === undefined)
      ? CACHE_MINIMUM_BUILD_MILLISECONDS : options.cacheMinimumBuildMilliseconds;
    // A truncated index is the frames we managed to read before the pass died,
    // which is a property of that attempt and not of the clip. Caching it would
    // make a network hiccup permanent: every later open of the same file would
    // get the short table back without even trying to read the rest.
    if (cacheKey && index.completionState === 'complete'
        && buildMilliseconds >= minimumBuildMilliseconds) {
      // Fire-and-forget: the write never throws and the caller is not made to
      // wait on bookkeeping. The promise is exposed for tests that must not
      // race it.
      index.cacheWritePromise =
        storeCachedIndexPayload(cacheKey, serializeContainerIndex(index));
    }
    return index;
  }

  // WebM and MP4 are told apart by their first bytes, not by a file extension or
  // a MIME type: the source may be a Blob with neither.
  static async _isMatroska(reader) {
    if (reader.size < 4) return false;
    const magic = new Uint8Array(await reader.read(0, 3));
    return magic[0] === 0x1A && magic[1] === 0x45
      && magic[2] === 0xDF && magic[3] === 0xA3;   // EBML
  }

  // Ogg is likewise told apart by its first bytes, not an extension: every Ogg
  // file (and every page in it) begins with the "OggS" capture pattern.
  static async _isOgg(reader) {
    if (reader.size < 4) return false;
    const magic = new Uint8Array(await reader.read(0, 3));
    return magic[0] === 0x4F && magic[1] === 0x67
      && magic[2] === 0x67 && magic[3] === 0x53;   // "OggS"
  }

  // AVI is a RIFF file whose form type is `AVI `: bytes 0..3 are "RIFF" and bytes
  // 8..11 are "AVI " (bytes 4..7 are the RIFF size, which we do not need here).
  // Read the 12 bytes that carry both, guarding on the file being that long.
  static async _isAvi(reader) {
    if (reader.size < 12) return false;
    const magic = new Uint8Array(await reader.read(0, 11));
    return magic[0] === 0x52 && magic[1] === 0x49
      && magic[2] === 0x46 && magic[3] === 0x46    // "RIFF"
      && magic[8] === 0x41 && magic[9] === 0x56
      && magic[10] === 0x49 && magic[11] === 0x20; // "AVI "
  }

  // GIF opens with "GIF87a" or "GIF89a".
  static async _isGif(reader) {
    if (reader.size < 6) return false;
    return startsWithGifSignature(new Uint8Array(await reader.read(0, 5)));
  }

  // Largest display frame whose presentation time is <= t (binary search over
  // the real per-frame PTS table — no fps assumption, so constant and variable
  // frame rate alike).
  frameAtTime(t) {
    const times = this.presentationTimes;
    if (!times || !times.length) return 0;
    let lo = 0, hi = times.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  // Frame index plus the fraction elapsed through that frame's real display
  // interval — the continuous playhead a synchronized overlay should follow.
  frameFloatAtTime(t) {
    const times = this.presentationTimes;
    if (!times || !times.length) return 0;
    const n = this.frameAtTime(t);
    const start = times[n];
    const end = (n + 1 < times.length)
      ? times[n + 1] : start + this.frameDurations[n];
    const span = end - start;
    const fraction = span > 0 ? (t - start) / span : 0;
    return n + Math.max(0, Math.min(1, fraction));
  }

  // The frame index of a timestamp that is known to BE a frame's presentation
  // time — what requestVideoFrameCallback reports for the frame on screen.
  //
  // Not the same question as frameAtTime, and it must not be answered the same
  // way. Our table computes each time from the container's integer composition
  // time and timescale; the browser computes its mediaTime (and its duration,
  // which it clamps seeks against) its own way, and the two disagree in the last
  // few microseconds. Under "largest entry at or below t" an undershoot that
  // small reads as the PREVIOUS frame — a whole frame wrong, from a rounding
  // error a thousand times smaller than a frame. Snapping to the entry within a
  // tolerance far below any real frame duration is immune to that.
  frameOfPresentedTime(t) {
    const SNAP_SECONDS = 1e-4;   // ~100x the disagreement, ~1/40th of a 240fps frame
    return this.frameAtTime(t + SNAP_SECONDS);
  }

  // The midpoint of frame n's display interval. Seeking a <video> element here
  // (rather than to the frame's start, which sits exactly on the boundary the
  // browser rounds at) is what makes it land on frame n and not its neighbour.
  midpointOfFrame(n) {
    const times = this.presentationTimes;
    const start = times[n];
    const end = (n + 1 < times.length)
      ? times[n + 1] : start + this.frameDurations[n];
    return (start + end) / 2;
  }

  async _demuxIsobmff(reader, options = {}) {
    if (typeof MP4Box === 'undefined') throw new Error('mp4box.js is not loaded');
    const file = MP4Box.createFile(false);   // false: discard mdat bytes
    let info = null, demuxError = null;
    file.onReady = (i) => { info = i; };
    file.onError = (e) => { demuxError = new Error('mp4box: ' + e); };

    // Phase 1 — feed the container until the moov (index) is parsed. appendBuffer
    // returns the next byte offset it wants, which jumps past the mdat when the
    // moov sits at the end of the file — so we never read frame bytes here. This
    // is the whole cost for a classic single-`moov` MP4, and it stays exactly as
    // cheap as before: a few range reads, no budget, no progress ticks, no yields.
    // 256 KB by default: big enough that a moov at the front of the file arrives
    // in one read. options.chunkBytes overrides it, which is how a test forces a
    // small fixture to be discovered a little at a time instead of whole in the
    // first read — the shape a real file of any size has anyway.
    const readyChunk = options.chunkBytes || (1 << 18);
    let offset = 0;
    while (info === null && demuxError === null && offset < reader.size) {
      const end = Math.min(offset + readyChunk, reader.size) - 1;
      const buffer = await reader.read(offset, end);
      if (!buffer.byteLength) break;
      buffer.fileStart = offset;
      offset = file.appendBuffer(buffer);
    }
    if (demuxError) throw demuxError;
    if (!info) { file.flush(); throw new Error('no moov found (not a valid MP4?)'); }

    const videoTrack = (info.videoTracks && info.videoTracks[0])
      || motionJpegTrack(file, info)
      || mpeg4VisualTrack(file, info);
    if (!videoTrack) { file.flush(); throw new Error('no video track in file'); }

    // Is this a fragmented MP4 (fMP4/CMAF)? Its samples live in `moof` boxes
    // scattered the length of the file rather than in the `moov`, so at onReady
    // the sample table is empty and the real work is still ahead. mp4box reports
    // the presence of an `mvex` box as info.isFragmented; as a belt-and-braces
    // check we also treat an empty video sample table with file still unread as
    // fragmented (a classic file's table is already complete here, even a
    // faststart one whose mdat we have not touched).
    const readySampleCount = file.getTrackSamplesInfo(videoTrack.id).length;
    const isFragmented = !!info.isFragmented || (readySampleCount === 0 && offset < reader.size);

    // Everything that decides what a frame NUMBER means — the codec, the display
    // geometry, the timescale, the edit window — is in the `moov`, which phase 1
    // has already read. Settling it HERE rather than after the fragment pass is
    // what lets that pass publish frames while it is still running: an index
    // cannot hand out a frame before it knows its own geometry.
    this.decoderConfig = {
      codec: isobmffMotionJpegSampleEntry(videoTrack.codec)
        ? MOTION_JPEG_CODEC : videoTrack.codec,
      codedWidth: videoTrack.video.width,
      codedHeight: videoTrack.video.height,
      // A rescued MPEG-4 Part 2 track brings its own setup bytes (mp4box parsed
      // no sample entry to read them back out of); everything else reads its
      // avcC/hvcC/vpcC/av1C out of the stsd.
      description: videoTrack.decoderSpecificInfo
        || this._codecDescription(file, videoTrack.id),
      optimizeForLatency: true,   // emit frames promptly; less internal buffering
    };

    // Display geometry. Phone clips are commonly coded landscape with a 90°
    // track rotation matrix; a <video> tag applies it but VideoDecoder does
    // not, so VideoEngine's presentation (and any consumer annotating over the
    // video) must. videoWidth/videoHeight are the upright stored-pixel
    // dimensions — axes swapped relative to the coded frame when rotation is
    // 90/270 — and mean the same thing in both engines. They count stored
    // pixels even for an anamorphic clip; pixelAspectRatio says how to show them.
    this.rotation = this._trackRotation(videoTrack);
    const swapAxes = this.rotation === 90 || this.rotation === 270;
    this.videoWidth = swapAxes ? videoTrack.video.height : videoTrack.video.width;
    this.videoHeight = swapAxes ? videoTrack.video.width : videoTrack.video.height;
    // The sample entry's pixel shape is in coded orientation; a pixel turned on
    // its side is as much taller than wide as it was wider than tall.
    const codedPixelAspectRatio = this._samplePixelAspectRatio(file, videoTrack.id);
    this.pixelAspectRatio = swapAxes ? 1 / codedPixelAspectRatio : codedPixelAspectRatio;
    this.containerFormat = 'isobmff';
    const editWindow = this._editListWindow(videoTrack);

    if (isFragmented) {
      // A fragmented file is the only ISOBMFF shape whose samples arrive over
      // the length of the file, so it is the only one that can publish early.
      const publisher = options.publishPartialIndex
        ? this._fragmentedPublisher(file, videoTrack, editWindow) : null;
      await this._demuxFragmentedIsobmff(reader, file, videoTrack, options,
        () => demuxError, offset, publisher);
      file.flush();
      if (demuxError) throw demuxError;
      if (publisher) { publisher.finish(); return; }
    } else {
      file.flush();
      if (demuxError) throw demuxError;
    }

    this._buildTables(file.getTrackSamplesInfo(videoTrack.id), editWindow);
  }

  // Publishing a fragmented MP4's frames while the pass that finds them is still
  // going, on the same terms the Matroska scan publishes on: a frame is handed
  // out only once nothing still to be read can present before it (see
  // longestCertifiedRun for the shape of the argument, and the certified-prefix
  // invariant in _appendDisplayFrames for what enforces it).
  //
  // What differs is the proof. Matroska has the signed-16-bit block offset to
  // fall back on; an unread `moof` is bounded by nothing at all, so a fragmented
  // file publishes early only where the stream itself says how far it reorders:
  //
  //   * H.264 and HEVC declare it in the sequence parameter set sitting in the
  //     `stsd` we have already parsed (see src/frame-reorder-bound.js). This is
  //     nearly every fragmented MP4 in existence — it is what CMAF packagers and
  //     MediaRecorder write.
  //   * VP8 and VP9 do not reorder at all, so decode order IS presentation order
  //     and a frame settles the moment the next one is read.
  //   * Anything else (AV1, or an `avc3`/`hev1` track carrying its parameter sets
  //     in-band rather than in the `stsd`) publishes nothing early and indexes in
  //     one pass, which is the correct conservative answer rather than a failure.
  //
  // Unlike Matroska, no frame is ever held back for its duration: an ISOBMFF
  // sample carries its own, so a certified frame is immediately complete.
  _fragmentedPublisher(file, videoTrack, editWindow) {
    const declared = new DeclaredReorderWatermark(
      decoderConfigFrameReorderDepth(videoTrack.codec, this.decoderConfig.description));
    const decodeOrderIsDisplayOrder = isobmffCodecHasNoPresentationReordering(videoTrack.codec);

    let observedCount = 0;      // samples fed to the watermark
    let publishedCount = 0;     // samples appended to the tables
    let certifiedWatermark = -Infinity;
    let samplesAreInPresentationOrder = true;
    let lastCompositionTime = -Infinity;

    // The timescale and edit window are fixed for the life of the index, and both
    // are known now, so the table can be opened before a fragment is read.
    this._beginTables(videoTrack.timescale, editWindow);

    const observe = (samples) => {
      for (; observedCount < samples.length; observedCount++) {
        const compositionTime = samples[observedCount].cts;
        if (compositionTime < lastCompositionTime) samplesAreInPresentationOrder = false;
        lastCompositionTime = compositionTime;
        declared.observe(compositionTime);
      }
    };

    const append = (samples, end) => {
      const decodeIndices = this._appendSamples(samples.slice(publishedCount, end));
      this._appendDisplayFrames(this._presentedInDisplayOrder(decodeIndices));
      publishedCount = end;
    };

    return {
      // Called after each chunk of the file has gone through mp4box.
      certify: () => {
        const samples = file.getTrackSamplesInfo(videoTrack.id);
        observe(samples);
        const watermark = Math.max(
          (decodeOrderIsDisplayOrder && samplesAreInPresentationOrder)
            ? lastCompositionTime : -Infinity,
          declared.watermark);
        const run = longestCertifiedRun((index) => samples[index].cts,
          samples.length, publishedCount, watermark, certifiedWatermark);
        if (!run) return;
        append(samples, run.end);
        certifiedWatermark = run.watermark;
        this._publish();
      },
      // The pass reached the end of the file: whatever the certified runs did not
      // cover is settled now by there being nothing left to read.
      finish: () => {
        const samples = file.getTrackSamplesInfo(videoTrack.id);
        append(samples, samples.length);
        this._finishTables();
      },
    };
  }

  // Phase 2 of the ISOBMFF open, for a fragmented file only: feed the whole file
  // through mp4box so every `moof` box is parsed and the sample table is complete
  // before _demuxIsobmff reads it. This is the expensive path a classic MP4 never
  // touches, so it carries the same budget/progress/yield contract as the WebM and
  // Ogg passes (see readMatroskaFrameTable). Still no frame bytes are decoded —
  // createFile(false) discards mdat payloads and appendBuffer skips past them — so
  // this reads the container's structure, not its pixels.
  //
  // getDemuxError() surfaces a late mp4box parse error from _demuxIsobmff's onError
  // closure; startOffset is where phase 1 left the cursor (just past the moov).
  // publisher, when the caller asked for a growing index, is given each chunk's
  // worth of newly parsed samples to certify and publish (see _fragmentedPublisher).
  async _demuxFragmentedIsobmff(
    reader, file, videoTrack, options, getDemuxError, startOffset, publisher
  ) {
    const maxBytes = (options.maxBytes === undefined) ? Infinity : options.maxBytes;
    // Refuse an oversized file BEFORE the full-file pass, the same gate the
    // Matroska and Ogg scans apply — reading all of it is exactly the cost.
    if (reader.size > maxBytes) {
      throw new IndexBudgetExceededError(
        `fragmented MP4 is ${reader.size} bytes; indexing it means reading all of `
        + `them, and the caller's limit is ${maxBytes}`);
    }
    const timeoutMilliseconds = (options.timeoutMilliseconds === undefined)
      ? Infinity : options.timeoutMilliseconds;
    if (!(timeoutMilliseconds > 0)) {
      throw new IndexBudgetExceededError('no time allowed to index this fragmented MP4');
    }

    const onProgress = (typeof options.onProgress === 'function') ? options.onProgress : null;
    const chunkBytes = options.chunkBytes || (1 << 20);   // 1 MB, like the Matroska pass

    const startedAt = performance.now();
    let lastYieldedAt = startedAt;

    // The same report shape the Matroska/Ogg passes emit. framesFound is
    // best-effort: the number of video samples mp4box has parsed from `moof` boxes
    // so far (a cheap read of the track's growing sample array; 0 before any
    // appear).
    const report = (bytesRead) => {
      if (!onProgress) return;
      const elapsedMs = performance.now() - startedAt;
      const fraction = reader.size ? Math.min(1, bytesRead / reader.size) : 1;
      const etaMs = (fraction > 0 && fraction < 1) ? elapsedMs * (1 - fraction) / fraction : 0;
      try {
        onProgress({
          bytesRead, totalBytes: reader.size, fraction, elapsedMs, etaMs,
          framesFound: file.getTrackSamplesInfo(videoTrack.id).length,
        });
      } catch (progressError) {
        // A throwing indicator is the host's bug, not ours; keep indexing.
      }
    };

    // appendBuffer returns the next byte offset it wants (often skipping an mdat);
    // follow it exactly as phase 1 does. If it fails to advance, step to the end of
    // the chunk ourselves so a stubborn file cannot stall the pass.
    let offset = startOffset;
    while (getDemuxError() === null && offset < reader.size) {
      const now = performance.now();
      if (now - startedAt > timeoutMilliseconds) {
        throw new IndexBudgetExceededError(
          `indexing this fragmented MP4 did not finish within ${timeoutMilliseconds} ms `
          + `(read ${offset} of ${reader.size} bytes)`);
      }
      // A chunk of progress: report it, then let the event loop breathe so a large
      // local file cannot freeze the page (awaiting the read usually yields, but a
      // fast disk can resolve quickly enough to starve rendering).
      report(offset);
      if (now - lastYieldedAt > 16) {
        lastYieldedAt = now;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      const end = Math.min(offset + chunkBytes, reader.size) - 1;
      const buffer = await reader.read(offset, end);
      if (!buffer.byteLength) break;
      buffer.fileStart = offset;
      const next = file.appendBuffer(buffer);
      offset = (next > offset) ? next : end + 1;
      // Whatever that chunk's fragments settled can go out now rather than at
      // the end of the file.
      if (publisher) publisher.certify();
    }
    report(reader.size);   // a final 100% tick, so the host can settle the bar
  }

  // Ogg/Theora: the timestamps and nothing else (see readOggFrameTable) — the one
  // container here that still indexes to a timestamps-only table. samples,
  // keyframeDecodeIndices and decoderConfig stay null, so supportsWebCodecs
  // reports false and the clip plays only through the native <video> element
  // (Firefox). No browser's WebCodecs decodes Theora, so there would be nothing
  // to feed a sample table to.
  async _demuxOgg(reader, options) {
    const table = await readOggFrameTable(reader, options);
    this.containerFormat = 'ogg';
    this.videoWidth = table.videoWidth;
    this.videoHeight = table.videoHeight;
    this.pixelAspectRatio = table.pixelAspectRatio || 1;
    // Ogg carries no display rotation matrix (and the <video> element applies
    // none either, so the two agree).
    this.rotation = 0;

    // readOggFrameTable already returns times in presentation order with the first
    // frame at t = 0 (Theora is constant-frame-duration, so there is no B-frame
    // reordering to undo — unlike the Matroska path, which must sort). Build the
    // display tables directly.
    const times = table.presentationTimes;
    const n = times.length;
    this.presentationTimes = new Float64Array(n);
    this.frameDurations = new Float64Array(n);
    for (let d = 0; d < n; d++) this.presentationTimes[d] = times[d];
    // A frame lasts until the next one starts; the last frame has no next one, so
    // it falls back to the codec's constant frame duration (then, defensively, to
    // the previous frame's, then to a nominal 30fps) — mirroring the Matroska path.
    for (let d = 0; d < n - 1; d++) {
      this.frameDurations[d] = this.presentationTimes[d + 1] - this.presentationTimes[d];
    }
    if (n) {
      this.frameDurations[n - 1] = table.defaultFrameDuration
        || (n > 1 ? this.frameDurations[n - 2] : 1 / 30);
    }

    this.numFrames = n;
    this.duration = n
      ? this.presentationTimes[n - 1] + this.frameDurations[n - 1] : 0;
  }

  // The composition-time window the container's edit list actually presents, in
  // MEDIA timescale units (the same units sample.cts is in), or null for "the
  // whole track". A trimming edit list makes the sample table describe more
  // frames than the element ever shows — the samples before the trim point stay
  // in the table because the decoder needs them, but they are never presented —
  // and _buildTables uses this window to number frames over only the presented
  // ones, so display frame 0 is the first frame the viewer sees on either engine.
  //
  // The returned object also carries leadingGapMediaUnits: the duration of any
  // empty edit(s) ahead of the real media (media_time -1, their own
  // segment_duration). An empty edit presents no media, so it does not move the
  // window — the same samples are shown either way — but it shifts the whole
  // track's presentation timeline later on the composition clock, so frame 0 is
  // reported not at t = 0 but at the gap's duration into the timeline (the value
  // QuickTime and a <video> element both honor). _appendDisplayFrames subtracts
  // it from the composition-time origin. Nearly every AAC-muxed MP4 carries a
  // tiny (~10-20ms) empty edit for the audio codec's encoder priming delay;
  // reporting the true composition time handles that the same way, with no
  // magnitude threshold to draw.
  //
  // Scope is deliberately the common real-world shape: a phone-style trim, which
  // is one normal-rate edit (optionally preceded by a leading empty edit). Anything
  // more elaborate — several presented edits, a rate change — returns null, leaving
  // every frame presented (the pre-existing behaviour): the WebCodecs path shows
  // them all and the native path's duration check still refuses an index it cannot
  // trust.
  _editListWindow(videoTrack) {
    const edits = videoTrack.edits;
    if (!edits || !edits.length) return null;
    const presentedEdits = edits.filter((e) => e.media_time >= 0);
    if (presentedEdits.length !== 1) return null;
    const edit = presentedEdits[0];
    if (edit.media_rate_integer !== undefined && edit.media_rate_integer !== 1) {
      return null;   // a slow/fast edit; not a plain trim
    }
    const mediaTimescale = videoTrack.timescale;
    const movieTimescale = videoTrack.movie_timescale || mediaTimescale;
    // Every edit before the first presented one is an empty edit (media_time < 0);
    // sum their durations for the leading gap. media_time is already in media
    // units; segment_duration is in MOVIE units, so convert it across before adding.
    const firstPresentedIndex = edits.indexOf(edit);
    let leadingGapMovieUnits = 0;
    for (let i = 0; i < firstPresentedIndex; i++) {
      leadingGapMovieUnits += edits[i].segment_duration;
    }
    const toMediaUnits = (movieUnits) => movieUnits * mediaTimescale / movieTimescale;
    const start = edit.media_time;
    const spanMediaUnits = toMediaUnits(edit.segment_duration);
    return {
      start,
      end: start + spanMediaUnits,
      leadingGapMediaUnits: toMediaUnits(leadingGapMovieUnits),
    };
  }

  // WebM/Matroska: a full decode-order sample table, and a decoderConfig
  // whenever the track's codec is one we can configure honestly (H.264, HEVC,
  // VP8, VP9, AV1 — see buildMatroskaDecoderConfig). The scan that reads the
  // timestamps walks past every block header anyway, and a block header is where
  // the frame's byte range and keyframe flag are, so the decode table costs
  // almost nothing on top of the table that makes the <video> element exact.
  //
  // Where this differs from AVI: a Matroska track whose codec we cannot
  // configure still yields a perfectly good index, because Matroska HAS a native
  // tier. decoderConfig stays null, supportsWebCodecs reports false, and the clip
  // plays frame-exact through the <video> element exactly as it did before.
  // Matroska stores no per-frame duration: a frame lasts until the next one
  // starts. So a frame's duration is only final once the frame that shows after
  // it has been read — which is the whole reason this path builds its table in
  // runs rather than in one pass, and why one frame is always held back.
  //
  // With options.publishPartialIndex the same runs are published as they are
  // certified (see readMatroskaFrameTable's onFramesCertified) instead of only at
  // the end. The two orders of arrival go through the identical code below, which
  // is what makes a progressively built index the same table as a one-shot build
  // of the same file rather than merely a similar one.
  async _demuxMatroska(reader, options) {
    // Decode indices read but not yet placed on the display timeline: after each
    // run this holds exactly the frame that shows last, whose duration the next
    // run settles. At the end of the file it is the clip's final frame.
    let heldBack = [];
    let defaultFrameDurationTicks = 0;
    let lastSettledDurationTicks = 0;
    let started = false;

    const begin = (track) => {
      if (started) return;
      started = true;
      this.containerFormat = 'matroska';
      this.videoWidth = track.videoWidth;
      this.videoHeight = track.videoHeight;
      this.pixelAspectRatio = track.pixelAspectRatio || 1;
      // Matroska carries no display rotation matrix (the element applies none
      // either, so the two agree).
      this.rotation = 0;
      this.decoderConfig = track.decoderConfig;
      // Matroska stores H.264 and HEVC the way an MP4 does — length-prefixed, with
      // the parameter sets out of band in CodecPrivate — so unlike AVI there is
      // nothing to convert before the decoder.
      this.samplesAreAnnexB = false;
      this.expectedDuration = track.declaredDuration || 0;
      defaultFrameDurationTicks = track.defaultFrameDuration * track.timescale;
      this._beginTables(track.timescale, null);
    };

    // Take a run of decode-order frames whose display positions are settled,
    // append them to the decode table, and extend the display timeline by every
    // one of them whose duration is now known.
    const extend = (frames) => {
      const decodeIndices = this._appendSamples(frames.map((frame) => ({
        offset: frame.offset,
        size: frame.size,
        is_sync: frame.isSync,
        cts: frame.ticks,
        duration: 0,   // settled below, once the frame that follows it is known
      })));
      const displayOrder = heldBack.concat(decodeIndices)
        .sort((a, b) => this.samples[a].cts - this.samples[b].cts);
      const settled = displayOrder.slice(0, -1);
      for (let d = 0; d < settled.length; d++) {
        lastSettledDurationTicks =
          this.samples[displayOrder[d + 1]].cts - this.samples[settled[d]].cts;
        this.samples[settled[d]].duration = lastSettledDurationTicks;
      }
      heldBack = displayOrder.slice(settled.length);
      this._appendDisplayFrames(settled);
    };

    // The clip's last frame has no next one to measure against: fall back to the
    // track's declared DefaultDuration, then to the frame before it, then to a
    // nominal 30fps.
    const placeFinalFrame = () => {
      for (const k of heldBack) {
        this.samples[k].duration = defaultFrameDurationTicks
          || lastSettledDurationTicks || (this.timescale / 30);
        this._appendDisplayFrames([k]);
      }
      heldBack = [];
    };

    const table = await readMatroskaFrameTable(reader, {
      ...options,
      onFramesCertified: options.publishPartialIndex
        ? (frames, watermarkTicks, track) => {
          begin(track);
          extend(frames);
          this._publish();
        }
        : undefined,
    });

    // Whatever the certified runs did not cover — everything, for a one-shot
    // build; the tail after the last certified run, for a progressive one.
    begin({
      decoderConfig: table.decoderConfig,
      timescale: table.timescale,
      defaultFrameDuration: table.defaultFrameDuration,
      declaredDuration: table.declaredDuration,
      videoWidth: table.videoWidth,
      videoHeight: table.videoHeight,
      pixelAspectRatio: table.pixelAspectRatio,
    });
    extend(table.frames.slice(table.certifiedFrameCount));
    placeFinalFrame();
    this._finishTables();
  }

  // AVI: unlike the WebM and Ogg paths above, this builds a FULL decode-order
  // sample table and a decoderConfig — the ISOBMFF shape, not the timestamps-only
  // one — because AVI has no native <video> fallback, so the WebCodecs engine is
  // the only tier that can ever play it (see readAviFrameTable and the class
  // comment). AVI is constant-frame-rate with no B-frames, so each frame's
  // composition time is synthesized as frameIndex * dwScale in a timescale of
  // dwRate, and there is no edit list to apply (editWindow = null).
  //
  // A clip whose codec we cannot form a decoderConfig for (uncompressed, MJPEG,
  // …) arrives here with decoderConfig === null; we throw a clear error rather
  // than build a half-index that would leave supportsWebCodecs false with nothing
  // to fall back to. createBestEngine turns that into the same clean refusal any
  // unindexable clip gets.
  async _demuxAvi(reader, options) {
    const table = await readAviFrameTable(reader, options);
    this.containerFormat = 'avi';

    if (!table.decoderConfig) {
      throw new Error(
        `this AVI's video codec (${JSON.stringify(table.fourCc)}) is not one this `
        + 'browser can decode, and AVI has no native <video> fallback, so the clip '
        + 'is refused. (H.264 and Motion JPEG are the AVI codecs supported; '
        + 'uncompressed BI_RGB is intentionally out of scope.)');
    }

    // Synthesize the decode-order sample records _buildTables consumes. The frame
    // rate is the rational dwRate/dwScale, so composition time and duration live
    // in a timescale of dwRate: frame n at cts = n * dwScale, each frame lasting
    // dwScale ticks, giving presentation times of exactly n * dwScale / dwRate
    // seconds.
    const scale = table.frameRateDenominator;   // dwScale
    const rate = table.frameRateNumerator;       // dwRate
    const samples = table.frames.map((frame, frameIndex) => ({
      offset: frame.offset,
      size: frame.size,
      is_sync: frame.isSync,
      cts: frameIndex * scale,
      duration: scale,
      timescale: rate,
    }));

    // AVI carries no display rotation matrix, and there is no <video> element to
    // apply one anyway.
    this.rotation = 0;
    this.videoWidth = table.videoWidth;
    this.videoHeight = table.videoHeight;
    this.decoderConfig = {
      codec: table.decoderConfig.codec,
      codedWidth: table.decoderConfig.codedWidth,
      codedHeight: table.decoderConfig.codedHeight,
      optimizeForLatency: true,
    };
    // AVI's H.264 is configured in AVCC mode: the description is an `avcC` built
    // from the first keyframe's SPS/PPS, and the samples (Annex B in the file) are
    // converted to AVCC in the decode path. WebKit's WebCodecs claims to support
    // Annex-B-no-description and then fails the decode, so AVCC is the only path
    // that works on every engine (see src/avi.js and the
    // vid-engine-format-support-per-browser skill).
    if (table.decoderConfig.description !== undefined) {
      this.decoderConfig.description = table.decoderConfig.description;
    }
    this.samplesAreAnnexB = !!table.samplesAreAnnexB;

    this._buildTables(samples, null);
  }

  // GIF: a full sample table and a decoderConfig, as for AVI and for the same
  // reason — no <video> element plays a GIF, so WebCodecs is the only tier (see
  // src/gif.js). Frames are stored in the order they are shown and each lasts its
  // own delay, so composition times are running sums of the delays in a
  // timescale of 100 (GIF delays are hundredths of a second): exact by
  // construction, and variable frame rate costs nothing.
  async _demuxGif(reader, options) {
    const table = await readGifFrameTable(reader, options);
    this.containerFormat = 'gif';
    let compositionTime = 0;
    const samples = table.frames.map((frame) => {
      const sample = {
        offset: frame.offset,
        size: frame.size,
        is_sync: frame.isSync,
        cts: compositionTime,
        duration: frame.delayCentiseconds,
        timescale: 100,
      };
      compositionTime += frame.delayCentiseconds;
      return sample;
    });
    this.rotation = 0;
    this.videoWidth = table.videoWidth;
    this.videoHeight = table.videoHeight;
    this.decoderConfig = { ...table.decoderConfig, optimizeForLatency: true };
    this._buildTables(samples, null);
  }

  _codecDescription(file, trackId) {
    // The avcC/hvcC/etc. box bytes that VideoDecoder.configure needs, serialized
    // and stripped of the 8-byte box header (size + type). Recipe from the W3C
    // WebCodecs mp4-decode sample.
    const trak = file.getTrackById(trackId);
    for (const entry of trak.mdia.minf.stbl.stsd.entries) {
      const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      if (box) {
        const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
        box.write(stream);
        return new Uint8Array(stream.buffer, 8);
      }
    }
    return undefined;   // VP8/VP9/AV1 may legitimately carry no description
  }

  // Width ÷ height of one coded pixel, from the sample entry's `pasp` box
  // (hSpacing:vSpacing), or 1 when there is none. The box is where MP4/MOV
  // writers — ffmpeg, HandBrake, cameras — put an anamorphic clip's pixel
  // shape, and what a <video> element honors. A box with a zero in it states
  // nothing, so it reads as square rather than as a degenerate ratio.
  _samplePixelAspectRatio(file, trackId) {
    const trak = file.getTrackById(trackId);
    const entry = trak && trak.mdia && trak.mdia.minf.stbl.stsd.entries[0];
    const pasp = entry && entry.pasp;
    if (!pasp || !(pasp.hSpacing > 0) || !(pasp.vSpacing > 0)) return 1;
    return pasp.hSpacing / pasp.vSpacing;
  }

  // The track's display rotation in degrees (0/90/180/270), read from the
  // tkhd matrix (2x2 rotation part, 16.16 fixed point). Anything that isn't a
  // clean multiple of 90 is treated as 0.
  _trackRotation(videoTrack) {
    const matrix = videoTrack.matrix;
    if (!matrix || matrix.length < 5) return 0;
    const a = matrix[0] / 65536, b = matrix[1] / 65536;
    const degrees = Math.round(Math.atan2(b, a) * 180 / Math.PI);
    const normalized = ((degrees % 360) + 360) % 360;
    return (normalized % 90 === 0) ? normalized : 0;
  }

  // editWindow (optional): {start, end} in media units, the composition-time
  // range the edit list presents. Frames outside it stay in the DECODE table
  // (the decoder needs them to reconstruct the ones inside) but are left out of
  // the DISPLAY tables, so display frame 0 is the first frame the viewer sees.
  //
  // The whole-table build every container but a progressive Matroska pass uses:
  // begin, append everything, finish. It is the same three calls the progressive
  // path makes, just once instead of many, which is what makes a progressively
  // built index provably identical to the one-shot build of the same file.
  _buildTables(samples, editWindow) {
    this._beginTables(samples.length ? samples[0].timescale : 1, editWindow);
    const decodeIndices = this._appendSamples(samples);
    this._appendDisplayFrames(this._presentedInDisplayOrder(decodeIndices));
    this._finishTables();
  }

  // Start an empty table. timescale and the edit window are fixed for the life of
  // the index: both decide what a frame NUMBER means, so neither may be revised
  // once a single frame has been published under them.
  _beginTables(timescale, editWindow) {
    this.completionState = 'growing';
    this.timescale = timescale || 1;
    this._editWindow = editWindow || null;
    this.samples = [];
    this.keyframeDecodeIndices = [];
    this.microsToDisplay = new Map();
    this._presentationTimesBuffer = null;
    this._frameDurationsBuffer = null;
    this._displayToDecodeBuffer = null;
    this._displayCount = 0;
    this._compositionTimeOrigin = 0;
    this._refreshDisplayViews();
  }

  // Append decode-order sample records, returning the decode indices they landed
  // at. Decode order is scan order and is never revised, so this is a pure
  // append — a frame's decode index, once assigned, is permanent.
  _appendSamples(samples) {
    const base = this.samples.length;
    const decodeIndices = [];
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      const k = base + i;
      const isSync = !!s.is_sync || k === 0;
      if (isSync) this.keyframeDecodeIndices.push(k);   // ascending == decode order
      this.samples.push({
        offset: s.offset, size: s.size, isSync, cts: s.cts, duration: s.duration,
      });
      decodeIndices.push(k);
    }
    return decodeIndices;
  }

  // Which of these decode indices the edit list actually presents, in display
  // order. A frame counts if its composition time falls in the window, with a
  // quarter-frame tolerance to absorb the movie-vs-media timescale rounding in
  // the window's bounds. No window (or one that covers everything, e.g. an
  // identity or shifting edit list) presents every frame.
  _presentedInDisplayOrder(decodeIndices) {
    const window = this._editWindow;
    const presented = window ? decodeIndices.filter((k) => {
      const s = this.samples[k];
      const slack = 0.25 * s.duration;
      return s.cts >= window.start - slack && s.cts < window.end - slack;
    }) : decodeIndices.slice();
    // Display order is composition-time order (B-frame safe) — the same sort the
    // one-shot build has always done, here over one batch at a time.
    return presented.sort((a, b) => this.samples[a].cts - this.samples[b].cts);
  }

  // Extend the display timeline by a batch of decode indices already sorted into
  // composition-time order, each carrying its FINAL duration.
  //
  // THE CERTIFIED-PREFIX INVARIANT. Display indices are append-only and
  // immutable: display frame 412 must mean the same picture for the life of the
  // index, because a host may already have written an annotation against it. A
  // batch may therefore only be appended when no frame still to be scanned can
  // present before its last frame — which is what each container's certified
  // watermark establishes. Here we enforce the consequence of that rather than
  // trust it: a batch whose first frame does not sort after the last frame
  // already published means the watermark that produced it was wrong, and the
  // numbers already handed out are wrong with it. That is not recoverable, so it
  // throws rather than quietly repairing anything.
  _appendDisplayFrames(decodeIndices) {
    if (!decodeIndices.length) return;
    const first = this.samples[decodeIndices[0]];
    if (this._displayCount === 0) {
      // Where display frame 0 lands on the composition clock. With a trim the
      // first presented frame's cts is a nonzero offset, and (independently) with
      // B-frames the first composition time is too; subtracting the first frame's
      // cts alone would put frame 0 at t = 0. But a leading empty edit means the
      // track deliberately shows nothing for its duration before that first frame,
      // so frame 0's true presentation time is the gap, not zero — the number
      // QuickTime and a <video> element both report. Subtract the gap from the
      // origin so it surfaces in presentationTimes. Frozen here, for good.
      const leadingGapMediaUnits = this._editWindow
        ? (this._editWindow.leadingGapMediaUnits || 0) : 0;
      this._compositionTimeOrigin = first.cts - leadingGapMediaUnits;
    } else {
      const lastPublished = this.samples[this._displayToDecodeBuffer[this._displayCount - 1]];
      if (first.cts < lastPublished.cts) {
        throw new CertifiedPrefixViolationError(
          `container index: a frame at composition time ${first.cts} was scanned `
          + `after display frame ${this._displayCount - 1} at ${lastPublished.cts} `
          + 'had already been published, so the certified prefix was not certified '
          + 'and every frame number reported for this clip is unreliable');
      }
    }

    this._ensureDisplayCapacity(this._displayCount + decodeIndices.length);
    for (const k of decodeIndices) {
      const s = this.samples[k];
      const d = this._displayCount;
      this._presentationTimesBuffer[d] = (s.cts - this._compositionTimeOrigin) / this.timescale;
      this._frameDurationsBuffer[d] = s.duration / this.timescale;
      this._displayToDecodeBuffer[d] = k;
      this.microsToDisplay.set(Math.round(s.cts * 1e6 / this.timescale), d);
      this._displayCount = d + 1;
    }
  }

  // Grow the display buffers to hold at least `needed` frames, by doubling. Nine
  // reallocations carry a two-hour 60fps clip, and each is a memcpy of a few
  // megabytes — as against re-deriving the whole table on every publish, which
  // would hold two full sample arrays live at once.
  _ensureDisplayCapacity(needed) {
    const capacity = this._presentationTimesBuffer ? this._presentationTimesBuffer.length : 0;
    if (capacity >= needed) return;
    let grown = capacity || 64;
    while (grown < needed) grown *= 2;
    const times = new Float64Array(grown);
    const durations = new Float64Array(grown);
    const toDecode = new Int32Array(grown);
    if (this._presentationTimesBuffer) {
      times.set(this._presentationTimesBuffer);
      durations.set(this._frameDurationsBuffer);
      toDecode.set(this._displayToDecodeBuffer);
    }
    this._presentationTimesBuffer = times;
    this._frameDurationsBuffer = durations;
    this._displayToDecodeBuffer = toDecode;
  }

  // Point the public tables at the certified prefix of the backing buffers.
  _refreshDisplayViews() {
    const count = this._displayCount;
    this.presentationTimes = this._presentationTimesBuffer
      ? this._presentationTimesBuffer.subarray(0, count) : new Float64Array(0);
    this.frameDurations = this._frameDurationsBuffer
      ? this._frameDurationsBuffer.subarray(0, count) : new Float64Array(0);
    this.displayToDecode = this._displayToDecodeBuffer
      ? this._displayToDecodeBuffer.subarray(0, count) : new Int32Array(0);
  }

  // Make the frames appended since the last publish visible, and say so.
  //
  // Deliberately synchronous from first statement to last: a listener runs inside
  // dispatchEvent, so an engine that re-reads the tables here cannot observe them
  // half-grown. Nothing in this method may await.
  _publish() {
    this._refreshDisplayViews();
    const count = this._displayCount;
    this.numFrames = count;
    this.duration = count
      ? this.presentationTimes[count - 1] + this.frameDurations[count - 1] : 0;
    this.indexedThroughSeconds = this.duration;
    this.dispatchEvent(new Event('extended'));
  }

  // Seal the table: compact the buffers down to the frames actually in them and
  // publish the final state.
  //
  // The compaction is not cosmetic. serializeContainerIndex stores these arrays
  // as they are, and structured-cloning a subarray VIEW clones the whole backing
  // buffer behind it — so an index cached without this would carry its unused
  // capacity into IndexedDB.
  _finishTables() {
    this._sealTables();
    this.completionState = 'complete';
    this.dispatchEvent(new Event('extended'));
    this.dispatchEvent(new Event('complete'));
  }

  // The pass stopped before the end of the container. Everything published stays
  // exactly as published — those frames were certified before they were handed
  // out — but nothing more is coming.
  _truncateTables(error) {
    if (this.completionState !== 'growing') return;
    this._sealTables();
    this.completionState = 'truncated';
    this.completionError = error || null;
    this.dispatchEvent(new Event('extended'));
    this.dispatchEvent(new Event('truncated'));
  }

  // Compact the display buffers down to the frames actually in them and settle
  // the derived totals. Shared by both ways a pass can end.
  _sealTables() {
    const count = this._displayCount;
    this.presentationTimes = this._presentationTimesBuffer
      ? this._presentationTimesBuffer.slice(0, count) : new Float64Array(0);
    this.frameDurations = this._frameDurationsBuffer
      ? this._frameDurationsBuffer.slice(0, count) : new Float64Array(0);
    this.displayToDecode = this._displayToDecodeBuffer
      ? this._displayToDecodeBuffer.slice(0, count) : new Int32Array(0);
    this._presentationTimesBuffer = this.presentationTimes;
    this._frameDurationsBuffer = this.frameDurations;
    this._displayToDecodeBuffer = this.displayToDecode;
    // A trimming edit list is the only thing that leaves the decode table longer
    // than the display one once the pass has finished.
    this.trimmedByEditList = count < this.samples.length;
    this.numFrames = count;
    this.duration = count
      ? this.presentationTimes[count - 1] + this.frameDurations[count - 1] : 0;
    this.indexedThroughSeconds = this.duration;
  }
}

// Frames the cache holds beyond the read-ahead window's far edge. Decoded
// frames arrive a little past the target while the playhead is still catching
// up, and evicting them the moment they land would mean decoding them twice.
const WINDOW_SLACK = 8;
// Never shrink the window below this, whatever the byte budget says: a cache
// that cannot hold the frame being decoded plus its neighbours would evict its
// own read-ahead and thrash.
const MINIMUM_WINDOW_FRAMES = 4;
// How far past a frame we keep feeding the decoder before concluding the frame
// is not going to come out. Decoders hold frames back to settle display order,
// so a frame we asked for can legitimately lag the samples we fed — past that
// lag, it is not in the pipeline: it was decoded earlier and evicted, and it has
// to be decoded again rather than waited for.
//
// The lag is the clip's, not a constant. An H.264 stream that declares no
// max_num_reorder_frames makes the decoder assume its level's whole
// decoded-picture buffer — 15 frames for a level 5.1 screen recording at
// 2606x1172 — and Chrome's decoder was measured holding such a clip's frames
// back by up to 18 samples, past the old fixed bound of 16. Every such frame
// then tripped the restart circuit-breaker as "undecodable", and playback
// updated only once per keyframe. So the bound is the stream's declared reorder
// depth plus DECODER_PIPELINE_SLACK for the decoder's own pipeline, never less
// than MINIMUM_REORDER_DEPTH.
const MINIMUM_REORDER_DEPTH = 16;
const DECODER_PIPELINE_SLACK = 8;
// Encoded bytes are read in blocks of this size — one fat request beats twenty
// thin ones — and never in blocks smaller than MIN_BLOCK, since a round trip
// costs more than those bytes. This is the encoded-byte read-ahead's own budget,
// deliberately separate from cacheBytes: a decoded frame costs about a thousand
// times what its encoded bytes do (a 4 MB block is 4 s of a 1080p clip, four
// decoded 1080p frames are 33 MB), so how far ahead the BYTES are fetched must
// not be governed by how many FRAMES fit in memory. At most four blocks are
// held at once — the one being decoded, the one before it, and one or two
// prefetched behind it (_prefetchDepth) — 16 MB.
const MAX_BLOCK = 1 << 22;   // 4 MB
const MIN_BLOCK = 1 << 18;   // 256 KB
// How many frames back from its target a decode run may have to start before
// the engine warns, once, that seeking this clip will be slow. Only reached
// where runs must begin at an IDR frame and the clip has few (see
// h264RunsMustStartAtIdr); several seconds of frames at typical rates.
const DISTANT_RUN_START_FRAMES = 300;
// How long a paused playhead must sit still before the viewer counts as having
// LANDED somewhere rather than scrubbing through it (see update).
const SETTLE_MILLISECONDS = 500;
// How far ahead of a loop wrap (in composition-time seconds) to begin warming
// the loop origin's encoded bytes, so the read from the start of the file that
// the wrap triggers is already in hand. Enough to cover a round trip to a
// distant bucket, short enough not to fetch on a clip that merely has looping
// enabled but is nowhere near wrapping.
const LOOP_PREFETCH_LEAD_SECONDS = 0.75;
// Rebuffering. While playing, if the frame under the playhead is not decoded
// yet, the owned clock HOLDS on the last frame rather than running on and
// leaving that frame (and every frame until it catches up) undrawn — the
// buffering pause an online player shows, in place of silent frame-dropping.
// The hold releases once REBUFFER_SECONDS worth of frames ahead of the playhead
// are decoded (options.rebufferSeconds; 0 disables the hold and restores the
// old run-the-clock-and-drop behaviour). A hold helps only while WAITING closes
// the gap: a network backlog drains at link speed whether the clock runs or
// not, but a machine that simply cannot decode this clip in real time would
// hold, spurt, drain, and hold again forever — slow motion, not smooth. So a
// decode-bound hold that recurs DECODE_STALL_LIMIT times without a full
// recovery in between concedes the point: the clock is let run and frames are
// dropped (realtime, the browser's own decode-behind behaviour) until decode
// has kept up for DECODE_RECOVERY_SECONDS. Counting a STREAK of un-recovered
// stalls rather than stalls-per-time-window matters because a badly outmatched
// decoder produces long holds — three two-second freezes are not "rapid", but
// they are exactly what the fallback exists to end. A network-bound stall
// always holds — dropping frames with no bytes in hand just races the clock
// past a frozen picture.
const DEFAULT_REBUFFER_SECONDS = 0.3;
const DECODE_STALL_LIMIT = 3;
const DECODE_RECOVERY_SECONDS = 3;   // seconds

// How long the decode driver waits before each retry of an encoded-byte read
// that failed, and so how many retries it makes before declaring the source
// gone. Only a URL source retries: a network blip or a briefly unreachable
// server can recover, and giving up at once would kill a clip over a hiccup. A
// File's read failing means the file on disk was moved, renamed, deleted, or
// changed since it was opened — nothing that waiting fixes — so it fails at
// once. (The retries matter for what they replace, too: before them a failed
// read was logged and retried on the very next tick, forever, from every
// update() call.)
const SOURCE_READ_RETRY_MILLISECONDS = [500, 1000, 2000, 4000];

// A read of the clip's encoded bytes failed: the source itself, not the decoder.
// Thrown from _ensureBytes so the decode driver can tell the two apart.
class SourceReadError extends Error {
  constructor(cause) {
    super(cause && cause.message ? cause.message : String(cause));
    this.name = 'SourceReadError';
    this.cause = cause;
  }
}

// ==================================================================
// VideoEngine — WebCodecs. Authoritative: we decide which frame is on screen.
// ==================================================================
class VideoEngine extends EventTarget {
  // options.windowAhead: how many frames to decode ahead of the playhead. The
  // default (56, ≈2 s) is sized for playback, where read-ahead is what absorbs
  // decode jitter. A host that mostly holds still — a frame-by-frame annotation
  // tool, a thumbnail picker — is buying bandwidth and decode work it will not
  // use, and can turn this down. It does not affect which frames are available,
  // only how eagerly they are fetched: the frame you ask for is always decoded.
  // Infinity means "read as far ahead as cacheBytes allows": the window then
  // fills the whole byte budget instead of stopping at a frame count.
  //
  // options.windowBack: how many decoded frames to KEEP behind the playhead, so
  // a backward scrub finds them resident rather than re-decoding from a keyframe.
  // Default 18. Like windowAhead it is only a target the byte budget can cut, and
  // Infinity likewise means "hold as much history as cacheBytes allows".
  //
  // options.cacheBytes: the memory ceiling for decoded frames (default 96 MB).
  // This, not the windows, is what bounds the engine's memory — each window is
  // cut to fit it, so a 4K clip caches few frames and a 360p clip caches many.
  //
  // options.rebufferSeconds: how far ahead the decode must reach before playback
  // resumes from a buffering hold (default 0.3 s of decoded frames ahead of the
  // playhead). When the frame under the playhead is not yet decoded, the clock
  // holds on the last frame and waits — the buffering pause of an ordinary
  // online player — instead of running on and dropping frames. 0 turns the hold
  // off, restoring the older behaviour where the clock never waits for the
  // decoder. See the DEFAULT_REBUFFER_SECONDS block for how a decode-bound hold
  // that keeps recurring falls back to frame-dropping so a slow machine plays at
  // real time rather than in lurching slow motion.
  //
  // options.imageSmoothingEnabled: true by default, matching every prior
  // release — the presentation canvas is sized to the pane in device pixels
  // (_syncCanvasSize), which on a HiDPI screen is routinely larger than the
  // decoded frame, so the browser's default bilinear resampling makes ordinary
  // upscaled playback look smooth rather than blocky. A host reading or
  // displaying exact pixel values (an annotation tool matching source pixels
  // 1:1, say) wants the opposite: pass false to keep every presented frame an
  // exact, uninterpolated blow-up of the decoded one.
  //
  // options.applyPixelAspectRatio: true by default — an anamorphic clip (see
  // pixelAspectRatio) is letterboxed at the shape it is meant to be SEEN at,
  // as a <video> element shows it. A host that composites the canvas into its
  // own stored-pixel rectangle and applies the pixel shape itself (an
  // annotation tool whose coordinates index stored pixels, say) passes false,
  // and the canvas is letterboxed at the stored-pixel shape instead, so a pane
  // sized videoWidth × videoHeight is filled one stored pixel per pane pixel.
  constructor(presentationCanvas, options = {}) {
    super();
    this.canvas = presentationCanvas;
    this.context = presentationCanvas.getContext('2d');
    this.ready = false;
    this.playing = false;
    this.loop = true;
    this._playbackRate = 1;
    // The optional loop region (see the loopStartFrame/loopEndFrame accessors).
    // Null means "the whole clip", which is the ordinary case.
    this._loopStartFrame = null;
    this._loopEndFrame = null;

    this.playhead = 0;          // seconds on the composition timeline
    this.duration = 0;
    this.numFrames = 0;

    this._index = null;
    this._reader = null;
    this._videoDecoder = null;
    this._decoderConfig = null;
    this._reorderDepth = MINIMUM_REORDER_DEPTH;   // set per clip in _adoptIndex
    this._declaredReorderDepth = 0;               // likewise
    // True when the index's samples are an Annex B bitstream (AVI's H.264) that
    // must be converted to length-prefixed AVCC before the decoder — which is
    // configured in AVCC mode — will accept them. False for ISOBMFF, whose
    // samples are already AVCC. Set from the index in _adoptIndex.
    this._annexBSamples = false;
    // True when a decode run may begin only at an IDR frame, not at any keyframe
    // (H.264 on Blink; see h264RunsMustStartAtIdr). Keyframes are then
    // classified lazily, by the decode driver, the first time a run would start
    // at one: those checked, and of those, the ones that are not IDR, which
    // _decodeRunStartFor steps back over. Kept on the engine rather than in the
    // index's keyframe table, which the index cache shares. Set in _adoptIndex.
    this._runsMustStartAtIdr = false;
    this._keyframesCheckedForIdr = new Set();
    this._keyframesThatCannotStartRun = new Set();
    this._warnedAboutDistantRunStart = false;
    // True once the VideoDecoder has reported an unrecoverable error (see
    // _decoderFailed) or the source's bytes can no longer be read (see
    // _sourceReadFailed); cleared by load()/_teardown().
    this.failed = false;
    this._timescale = 1;

    // Upright display geometry, taken from the container index: the track's
    // rotation metadata (0/90/180/270) and the dimensions consumers should
    // letterbox and annotate against (coded axes swapped when rotation is
    // 90/270). The dimensions count stored pixels; pixelAspectRatio (width ÷
    // height of one upright stored pixel, 1 unless the clip is anamorphic) says
    // what shape to show them at.
    this.rotation = 0;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.pixelAspectRatio = 1;

    // Decode-order sample table, aliased from the index (the decode driver
    // reads these on every tick).
    this._samples = null;
    this._keyframeDecodeIndices = null;
    this._displayToDecode = null;
    this._microsToDisplay = null;

    // Frame-level windowed cache. Single-keyframe ("one GOP") clips are common,
    // so we never hold a whole GOP — only a sliding window of decoded frames
    // around the playhead. Decoding streams forward from a keyframe and only
    // restarts (reset + reconfigure + decode forward) on a backward seek.
    this._cache = new Map();          // displayIndex -> ImageBitmap
    // Frames the decoder has emitted whose ImageBitmap is still being made
    // (createImageBitmap is async). They are on their way into the cache, so the
    // driver must not read their absence from _cache as "never decoded" and go
    // decode them all over again.
    this._pending = new Set();        // displayIndex
    // What the host would LIKE to hold: frames behind the playhead (a backward
    // scrub is then free) and ahead of it (playback doesn't stall on the
    // decoder). These are wishes, not the budget — _sizeWindows() cuts them to
    // what the clip's resolution can afford once the index says how big a frame
    // is. windowAhead: 0 means "no read-ahead at all", and stays 0.
    this._wantedWindowBack = Math.max(0, options.windowBack ?? 18);
    this._wantedWindowAhead = Math.max(0, options.windowAhead ?? 56);   // ≈2 s
    // A decoded frame's memory is width x height x 4, so a frame-counted cache
    // costs whatever the clip decides: 82 frames of 360p is 75 MB and 82 frames
    // of 1080p is 680 MB. On a phone the second one exhausts the surface pool
    // the decoder draws from and WebKit kills the decode session mid-playback
    // ("Decoder failure"), which is why the cache is sized in BYTES and the
    // window in frames falls out of it. The default is deliberately well under
    // iOS Safari's few-hundred-MB ceiling for image memory, which the
    // presentation canvas and the decoder's own frame pool also draw against.
    this._cacheBytes = Math.max(8 << 20, options.cacheBytes ?? (96 << 20));
    this._imageSmoothingEnabled = options.imageSmoothingEnabled ?? true;
    this._applyPixelAspectRatio = options.applyPixelAspectRatio ?? true;
    // Filled in by _sizeWindows() from _cacheBytes and the clip's frame size.
    this._windowBack = this._wantedWindowBack;
    this._windowAhead = this._wantedWindowAhead;
    this._windowSlack = WINDOW_SLACK;
    this._cacheBudget = this._windowBack + 1 + this._windowAhead + WINDOW_SLACK;
    // Cached bitmaps are for display only (frame-index accuracy is independent
    // of their resolution), so cap their long side: a 4K frame is 33 MB and the
    // whole byte budget would buy three of them. The canvas pane is never bigger
    // than the screen, so this is invisible. 1080p and smaller keep full
    // resolution (no downscale).
    this._displayCapPixels = 1920;
    this._runKeyframe = -1;           // decode index the current decode run began at
    this._fedThrough = -1;            // highest decode index fed to the decoder
    this._drained = false;            // flushed: the decoder now demands a key frame
    this._target = 0;                 // display frame the driver is steering toward
    this._driving = false;            // a _drive() loop is active
    this._restartTarget = -1;         // circuit-breaker: target of the last restart
    this._restartCount = 0;           // consecutive restarts for that same target
    this._stalledFrame = -1;          // a frame the circuit-breaker gave up on
    this._sourceReadFailures = 0;     // consecutive failed encoded-byte reads
    this._byteBuffer = null;          // read-ahead buffer of encoded bytes
    this._byteBufferStart = 0;        // its file offset
    // The block before _byteBuffer, kept while playback flows forward across
    // blocks: a decode run restarts from its GOP's keyframe when the target
    // crosses into a new GOP, and that keyframe can sit at the end of the block
    // just left behind. Dropped on a seek (any read that is not a continuation).
    this._previousByteBuffer = null;
    this._previousByteBufferStart = 0;
    this._prefetches = [];            // blocks in flight ahead of _byteBuffer,
                                      // oldest first: { start, end, done, promise }
    // How many blocks to keep banked ahead while playing. One is enough
    // whenever each block arrives before the current one runs out; it becomes
    // two the first time a boundary actually blocks (the prefetch was still in
    // flight when the driver needed it) — evidence of jitter one block of cover
    // cannot absorb, so the extra 4 MB is spent only on links that showed the
    // need.
    this._prefetchDepth = 1;
    // A background read of the loop origin's bytes, armed as a wrap approaches
    // and adopted by _ensureBytes at the wrap: { start, end, originFrame, done,
    // bytes, promise }. See _prefetchLoopOrigin.
    this._loopOriginPrefetch = null;
    // True until the first urgent read after the playhead was MOVED (a seek, a
    // loop wrap, load) rather than advanced by the clock; see _drive and update.
    this._landing = true;
    this._playheadAfterTick = -1;     // where update() last left the playhead
    this._frameAfterTick = -1;        // and which frame that was
    this._playheadMovedAt = 0;        // tick timestamp of the last move of it

    this._shownFrame = -1;
    this._seekOrigin = -1;            // frame a paused seek left; see _noteSeekOrigin
    this._lastBitmap = null;
    this._lastNow = 0;

    // Set while the playhead sits on the last indexed frame of an index that is
    // still growing. Playback is not over and not paused — it is waiting.
    this._waitingForIndex = false;
    // Rebuffering state (see the DEFAULT_REBUFFER_SECONDS block and update).
    this._rebufferSeconds = Math.max(0, options.rebufferSeconds ?? DEFAULT_REBUFFER_SECONDS);
    this._rebuffering = false;          // clock held, waiting for the buffer to refill
    this._droppingFrames = false;       // decode can't keep up: run the clock, drop frames
    this._decodeStallStreak = 0;        // consecutive decode-bound stalls, un-recovered
    this._lastDecodeShortfall = 0;      // performance.now() decode was last behind (recovery)
    // Listeners on the index, kept so _teardown can drop them: an index outlives
    // the engine that adopted it (createBestEngine may hand the same one to a
    // second engine after a WebCodecs load fails).
    this._indexListeners = null;
  }

  get paused() { return !this.playing; }
  get playbackRate() { return this._playbackRate; }
  set playbackRate(rate) { this._playbackRate = rate; }
  // The DOM node this engine presents into (for hosts that show/hide it or
  // position other elements relative to it).
  get displayElement() { return this.canvas; }
  // What this engine got, for dev labels and host-side diagnostics.
  get tier() { return 'webcodecs'; }
  // The clip's codec string as the container declares it (e.g.
  // 'hvc1.2.4.L123.b0'), for hosts that want to predict format trouble —
  // say, flagging 10-bit profiles for server-side conversion. Null until
  // load() has adopted an index.
  get codecString() { return this._decoderConfig ? this._decoderConfig.codec : null; }
  // The engine decodes each frame itself, so its frame indices are exact by
  // construction — there is no browser presentation to be uncertain about. True
  // in all three index states below: a growing index has fewer frames than the
  // clip, not less exact ones.
  get frameIndexIsExact() { return true; }

  // 'complete'  every frame in the clip is indexed (the ordinary case)
  // 'growing'   the index is still being built and numFrames is still rising;
  //             the frames it names are final, and there will be more of them
  // 'truncated' the index pass stopped early. What is here is final and correct;
  //             the rest of the clip is not coming.
  get frameIndexState() {
    return this._index ? this._index.completionState : 'growing';
  }
  // True while playback is pinned at the last indexed frame waiting for the
  // index to catch up — a stall on the indexer, not on the decoder.
  get waitingForIndex() { return this._waitingForIndex; }

  // True while playing but holding the clock on the last frame, waiting for the
  // decoder to catch up — the cue for a buffering spinner. Distinct from
  // `paused` (the host stopped playback) and `waitingForIndex` (pinned on the
  // last indexed frame while the index grows): here `playing` stays true, the
  // last frame stays on screen, and playback resumes on its own once
  // rebufferSeconds of frames ahead are decoded. Never true when the drop-frames
  // fallback has taken over (a decoder that can't keep up plays on, dropping
  // frames, rather than holding).
  get rebuffering() { return this._rebuffering; }

  // The clip's total length in seconds as the CONTAINER DECLARES IT, where it
  // declares one (Matroska's Info/Duration), and 0 where it does not. This is
  // what a host sizes a scrubber against while `frameIndexState` is 'growing',
  // so the track spans the whole clip instead of stretching under the cursor as
  // `duration` — the length actually indexed so far — rises to meet it.
  //
  // It is a claim, not a measurement, so it never names a frame: only the
  // scanned table does that. Fixed from the index's first publish, so it does
  // not wander mid-clip.
  get expectedDuration() { return this._index ? this._index.expectedDuration : 0; }

  frameAtTime(t) { return this._index ? this._index.frameAtTime(t) : 0; }

  get currentFrame() { return this._inVoid ? -1 : this.frameAtTime(this.playhead); }

  // The frame actually painted onto the canvas right now, as opposed to
  // `currentFrame` (the playhead's target, which lands the instant a host
  // seeks — before that frame is necessarily decoded). A host that needs to
  // know whether the pixels on screen have caught up to a seek should compare
  // against this, not `currentFrame`.
  get presentedFrame() { return this._shownFrame; }

  // Continuous playhead in frame units (frame index + fraction through that
  // frame's display interval) — what a host should drive any frame-indexed
  // display it renders in sync with the video (interpolated overlays etc.)
  // from, in place of the drift-prone `currentTime * frameRate`.
  get currentFrameFloat() {
    if (this._inVoid) return -1;
    return this._index ? this._index.frameFloatAtTime(this.playhead) : 0;
  }

  get currentTime() { return this.playhead; }
  set currentTime(t) {
    t = Math.max(0, Math.min(this.duration, t));
    this._noteSeekOrigin(t < this._firstPresentedTime ? -1 : this.frameAtTime(t));
    this.playhead = t;
  }

  // The composition time of display frame 0 — where playback begins and where a
  // loop wraps back to. A leading empty edit puts this past zero: the void
  // before the media is a real part of the timeline (a host can still seek into
  // it), but it is not playable content, so playback neither starts in it nor
  // loops back through it. An ordinary clip's first frame sits at zero.
  get _firstPresentedTime() {
    return this._index && this.numFrames > 0 ? this._index.presentationTimes[0] : 0;
  }

  // The loop region: the span of frames looping playback repeats, in place of
  // the whole clip. `loopStartFrame` is the frame a wrap lands on and
  // `loopEndFrame` is the last frame played before wrapping (inclusive); null
  // means the clip's own first/last frame. Frames, not seconds, because a frame
  // index names exactly one frame and a timestamp does not — a host holding a
  // time converts with frameAtTime(t).
  //
  // These apply only while `loop` is true; with looping off they are inert and
  // playback runs to the end of the clip as usual. They do not bound seeking:
  // seekToFrame outside the region is honored, and playback carries on from
  // there (see the wrap rule in the clock below).
  get loopStartFrame() { return this._loopStartFrame; }
  set loopStartFrame(n) { this._loopStartFrame = n == null ? null : Math.max(0, n | 0); }
  get loopEndFrame() { return this._loopEndFrame; }
  set loopEndFrame(n) { this._loopEndFrame = n == null ? null : Math.max(0, n | 0); }

  // The composition time a wrap lands on: the loop region's first frame, else
  // display frame 0.
  get _loopOriginTime() {
    if (this._loopStartFrame != null && this._index && this.numFrames > 0) {
      return this._index.presentationTimes[Math.min(this._loopStartFrame, this.numFrames - 1)];
    }
    return this._firstPresentedTime;
  }

  // The composition time a wrap fires at: the moment the region's last frame
  // leaves the screen, which is the start of the frame after it. Falls back to
  // the clip's end, so a region ending on the last frame is just ordinary
  // looping.
  get _loopWrapTime() {
    if (this._loopEndFrame != null && this._index
        && this._loopEndFrame < this.numFrames - 1) {
      return this._index.presentationTimes[this._loopEndFrame + 1];
    }
    return this.duration;
  }

  // Wrap back to the loop origin, carrying the overshoot past `wrapAt` with it
  // so the wrap itself costs no time and playback stays smooth across it.
  _wrapToLoopOrigin(wrapAt) {
    const origin = this._loopOriginTime;
    this.playhead -= (wrapAt - origin);
    if (!(this.playhead >= origin && this.playhead < wrapAt)) this.playhead = origin;
  }

  // Playhead in the leading void ahead of the media — the empty edit's gap, where
  // there is no frame to show. Distinct from being on frame 0 (which sits exactly
  // at _firstPresentedTime) and from a target still decoding (a real frame whose
  // pixels have not arrived yet). Here currentFrame reports -1 and the canvas is
  // cleared to an empty, transparent image — nothing, the way QuickTime and a
  // <video> element render an empty edit.
  get _inVoid() { return this.playhead < this._firstPresentedTime; }

  // Land the playhead exactly on the start of display frame n. Because we own
  // frameAtTime there is no browser seek-rounding to dodge, so we use the
  // frame's start directly (no midpoint trick, unlike NativeVideoEngine):
  // frameAtTime(presentationTimes[n]) === n exactly.
  seekToFrame(n) {
    if (!this._index) return;
    n = Math.max(0, Math.min(this.numFrames - 1, n | 0));
    this._noteSeekOrigin(n);
    this.playhead = this._index.presentationTimes[n];
  }

  // A paused seek keeps the frame it left on screen resident (see _evict), so a
  // viewer flipping back and forth between two frames gets each one back from
  // memory instead of re-decoding its run from the keyframe every time. Only
  // the one frame, and only until playback starts: play() releases it.
  _noteSeekOrigin(targetFrame) {
    if (this.playing || this._shownFrame < 0 || targetFrame === this._shownFrame) return;
    this._seekOrigin = this._shownFrame;
  }

  play() {
    if (this.ready && !this.playing) {
      this.playing = true;
      this._lastNow = 0;
      this._seekOrigin = -1;
    }
  }
  pause() { this.playing = false; }

  // Change the decoded-frame memory ceiling at runtime — the same quantity the
  // cacheBytes constructor option sets, clamped the same way. The frame window
  // is re-derived from the new budget and the clip's frame size (_sizeWindows),
  // the cache is trimmed to it at once so a decrease frees memory immediately,
  // and the driver is kicked so an increase starts filling the newly affordable
  // read-ahead without waiting for the next seek. A host can turn this down on a
  // low-memory warning and back up when it has room again.
  setCacheBytes(bytes) {
    this._cacheBytes = Math.max(8 << 20, Math.floor(bytes) || (8 << 20));
    // Before an index is adopted there is no frame size to size the window
    // against; _adoptIndex runs _sizeWindows once it has one, off this value.
    if (!this._index) return;
    this._sizeWindows();
    this._evict();
    if (!this.ready) return;
    // Growing the window can call for frames the driver already STREAMED PAST and
    // eviction has since dropped — a paused viewer who shrank the cache and then
    // widened it again. The forward drive won't reproduce them: it feeds by a
    // high-water mark (_fedThrough) and those frames sit behind it, so it judges
    // them already delivered and streams onward, leaving a hole the read-ahead
    // never heals. Only a run restart from the keyframe re-decodes them. So walk
    // the wanted forward window and invalidate the run if any frame in it is
    // neither resident nor still on its way AND the stream is already past it.
    // (Not "high-water mark past the whole goal": after a partial fill the mark
    // sits BETWEEN the surviving island and the new goal, and resuming from
    // there strands the evicted frames behind it — cache [0-3, 6-112].) Growing
    // mid-playback stays free: wanted frames are ahead of the mark, no restart.
    if (this._cache.size < this._cacheBudget) {
      const aheadFrame = Math.min(this.numFrames - 1, this._target + this._windowAhead);
      for (let frame = this._target; frame <= aheadFrame; frame++) {
        if (this._cache.has(frame) || this._pending.has(frame)) continue;
        if (this._displayToDecode[frame] <= this._fedThrough) {
          this._runKeyframe = -1;
          break;
        }
        // A missing frame the stream has NOT reached yet doesn't settle it:
        // with B-frame reordering a later display frame can still have an
        // earlier decode index, so keep scanning rather than stopping here.
      }
    }
    this._request(this._target);
  }

  // options.index: a ContainerIndex already built for this source (createBestEngine
  // builds one up front and hands the same one to whichever engine plays, so the
  // moov is never parsed twice). Omit it and the engine builds its own.
  async load(source, options = {}) {
    this._teardown();
    try {
      const index = options.index
        || await ContainerIndex.fromSource(source);
      if (!index.supportsWebCodecs) {
        // An Ogg index, or a Matroska one whose codec we could not configure:
        // exact timestamps, but nothing here to decode from. The clip is fine —
        // it belongs on NativeVideoEngine, which the same index makes frame-exact
        // anyway.
        throw new Error(`this ${index.containerFormat} container carries no `
          + 'sample table for WebCodecs to decode from');
      }
      this._adoptIndex(index);

      // A Motion JPEG clip has no VideoDecoder to ask — its frames are whole
      // still images and ImageFrameDecoder reaches the browser's JPEG decoder
      // instead — so the question to ask is whether THAT is available. A GIF
      // likewise decodes in this library's own JavaScript (GifFrameDecoder).
      const codec = this._decoderConfig.codec;
      if (isImageFrameCodec(codec) || isGifCodec(codec)) {
        if (isImageFrameCodec(codec) ? !canDecodeImageFrames() : !canDecodeGifFrames()) {
          throw new UnplayableClipError('this browser cannot decode image frames: '
            + this._decoderConfig.codec,
            { reason: 'codec-not-decodable', codec: this._decoderConfig.codec,
              codecRefusedBySupportCheck: true });
        }
      } else {
        const support = await VideoDecoder.isConfigSupported(this._decoderConfig);
        if (!support.supported) {
          // The decoder's own answer, asked before a byte is decoded: this is
          // POSITIVE evidence that the codec is the problem, as distinct from a
          // decode that failed for some other reason (damaged frame bytes, say).
          // createBestEngine leans on that distinction when the <video> element
          // then fails too — see describeExhaustedLadder.
          throw new UnplayableClipError(
            'codec not supported: ' + this._decoderConfig.codec,
            { reason: 'codec-not-decodable', codec: this._decoderConfig.codec,
              codecRefusedBySupportCheck: true });
        }
      }

      this._configureDecoder();
      this.playhead = this._firstPresentedTime;
      this._shownFrame = -1;
      // Decode and paint frame 0 before resolving (the loadeddata analogue).
      await this.ensureFrame(0);
      this.resizeCanvas();   // size the backing store to the pane before painting
      this._present(0);
      this.ready = true;
      this.dispatchEvent(new Event('loaded'));
    } catch (err) {
      console.error('VideoEngine.load failed:', err);
      this._showError(err && err.message ? err.message : String(err));
      throw err;
    }
  }

  _adoptIndex(index) {
    this._index = index;
    this._reader = index.reader;
    this._decoderConfig = index.decoderConfig;
    // See MINIMUM_REORDER_DEPTH. A codec with no readable declaration (VP8,
    // VP9, AV1, in-band parameter sets) keeps the minimum.
    const declaredReorderDepth = index.decoderConfig ? decoderConfigFrameReorderDepth(
      index.decoderConfig.codec, index.decoderConfig.description) : null;
    this._declaredReorderDepth = declaredReorderDepth ?? 0;
    this._reorderDepth = Math.max(MINIMUM_REORDER_DEPTH,
      this._declaredReorderDepth + DECODER_PIPELINE_SLACK);
    this._annexBSamples = !!index.samplesAreAnnexB;
    this._runsMustStartAtIdr = !!index.decoderConfig && isH264(index.decoderConfig.codec)
      && h264RunsMustStartAtIdr(detectBrowserEngine());
    this._keyframesCheckedForIdr = new Set();
    this._keyframesThatCannotStartRun = new Set();
    this._warnedAboutDistantRunStart = false;
    this._timescale = index.timescale;
    this.rotation = index.rotation;
    this.videoWidth = index.videoWidth;
    this.videoHeight = index.videoHeight;
    this.pixelAspectRatio = index.pixelAspectRatio || 1;
    this._readIndexTables();
    this._sizeWindows();

    // An index that is still being built hands over more frames as it certifies
    // them. Re-read its tables each time rather than reach through the index on
    // the decode driver's hot path.
    if (this._indexListeners || index.completionState !== 'growing') return;
    const onExtended = () => this._indexExtended();
    const onSettled = () => {
      if (index.completionState !== 'truncated') {
        this.dispatchEvent(new Event('indexcomplete'));
        return;
      }
      this.dispatchEvent(new Event('indextruncated'));
      // Not `failed`: the frames this engine has are exact and it will go on
      // playing them. What ended is the clip's growth, and a host showing a
      // scrubber or a frame count needs to hear that in the channel it already
      // watches for trouble.
      const because = index.completionError && index.completionError.message;
      this.dispatchEvent(new CustomEvent('errormessage', {
        detail: {
          message: `Only the first ${this.numFrames} frames of this clip could be `
            + `indexed${because ? ` (${because})` : ''}. Those frames are exact; the `
            + 'rest of the clip is unavailable.',
          fatal: true,
          incomplete: true,
        },
      }));
    };
    this._indexListeners = { index, onExtended, onSettled };
    index.addEventListener('extended', onExtended);
    index.addEventListener('complete', onSettled);
    index.addEventListener('truncated', onSettled);
  }

  // Alias the index's tables. Safe to redo on a growing index precisely because
  // it grows by APPENDING: every entry already read keeps its meaning, so a
  // re-read can only ever add frames, never move one.
  _readIndexTables() {
    const index = this._index;
    this._samples = index.samples;
    this._keyframeDecodeIndices = index.keyframeDecodeIndices;
    this._displayToDecode = index.displayToDecode;
    this._microsToDisplay = index.microsToDisplay;
    this.numFrames = index.numFrames;
    this.duration = index.duration;
  }

  // The index certified more frames. Synchronous from end to end: the index
  // dispatches this from inside its own publish, so anything awaited here would
  // let the host observe a half-grown table.
  _indexExtended() {
    this._readIndexTables();
    // A frame the driver gave up on may simply not have been indexed yet — the
    // decode run ran off the end of a sample table that was still short. Those
    // verdicts are stale now, so clear them rather than leave a frame
    // permanently undecodable for the rest of the session.
    this._stalledFrame = -1;
    this._restartTarget = -1;
    this._restartCount = 0;
    this._drained = false;
    if (this._waitingForIndex) {
      this._waitingForIndex = false;
      this._lastNow = 0;   // do not charge the wait to the playhead
    }
    if (this.ready) this._request(this.frameAtTime(this.playhead));
    this.dispatchEvent(new Event('indexextended'));
  }

  // The size a cached bitmap of this clip's frames comes out at, after the
  // display cap. _absorb downscales to exactly this, so the byte budget below
  // and the memory actually held are the same arithmetic.
  _cachedBitmapSize(width, height) {
    const scale = Math.min(1, this._displayCapPixels / Math.max(width, height));
    return [Math.max(1, Math.round(width * scale)),
            Math.max(1, Math.round(height * scale))];
  }

  // Turn the byte budget into a frame window, now that the index has said how
  // big a frame is. The clip's resolution — not the host — decides how many
  // frames fit: at 96 MB that is ~330 frames of 360p but only ~11 of 1080p.
  _sizeWindows() {
    const [width, height] = this._cachedBitmapSize(this.videoWidth, this.videoHeight);
    const bytesPerFrame = Math.max(1, width * height * 4);
    const affordable = Math.max(MINIMUM_WINDOW_FRAMES,
      Math.floor(this._cacheBytes / bytesPerFrame));

    // Frames resident at once: the ones behind, the centre frame, the ones
    // ahead, and the slack _insideWindow admits past the far edge.
    let back = this._wantedWindowBack;
    let ahead = this._wantedWindowAhead;
    let slack = WINDOW_SLACK;

    if (back + 1 + ahead + slack > affordable) {
      // Everything except the centre frame is negotiable. Read-ahead is bought
      // first — without it playback stalls on the decoder every frame, whereas a
      // short history only costs a re-decode on a backward scrub — and this only
      // ever shrinks the window, so a host that asked for no read-ahead (or a
      // narrow one) keeps what it asked for.
      const spendable = Math.max(0, affordable - 1);
      slack = Math.min(slack, Math.floor(spendable / 3));
      const forWindow = spendable - slack;
      back = Math.min(back, Math.floor(forWindow / 4));
      ahead = Math.min(ahead, forWindow - back);
    }
    this._windowBack = back;
    this._windowAhead = ahead;
    this._windowSlack = slack;
    // Must cover the window on both sides, or the eviction pass would throw away
    // frames the read-ahead just paid to decode.
    this._cacheBudget = back + 1 + ahead + slack;
  }

  // ---- decode (streaming, frame-windowed) ---------------------------------
  // Both decoders are driven identically from here on: same constructor, same
  // configure/decode/flush/reset/close, same decodeQueueSize and output
  // callback. Which frames to decode, and when, is the same problem whether a
  // frame arrives from a VideoDecoder or from the browser's JPEG decoder.
  _configureDecoder() {
    const codec = this._decoderConfig.codec;
    const Decoder = isImageFrameCodec(codec) ? ImageFrameDecoder
      : isGifCodec(codec) ? GifFrameDecoder : VideoDecoder;
    this._videoDecoder = new Decoder({
      output: (frame) => this._absorb(frame),
      error: (e) => this._decoderFailed(e),
    });
    this._videoDecoder.configure(this._decoderConfig);
    this._runKeyframe = -1;
    this._fedThrough = -1;
  }

  // The VideoDecoder error callback fires only for unrecoverable failures (the
  // decoder is closed once it does). The treacherous case is a browser whose
  // isConfigSupported() said yes and whose decoder survived frame 0 but dies
  // once sustained decoding starts — seen on WebKit with 10-bit HEVC — which
  // is AFTER load() resolved, so createBestEngine's load-time fallback cannot
  // catch it. Mark the engine failed so waiters (ensureFrame) fail fast
  // instead of timing out, and tell the host it is fatal: a host holding a
  // <video> element should rebuild with prefer: 'native', which typically
  // plays the same clip fine.
  _decoderFailed(e) {
    console.error('VideoDecoder error:', e);
    this.failed = true;
    const detail = {
      message: e && e.message ? e.message : String(e),
      fatal: true,
      errorName: (e && e.name) || null,
      codec: this._decoderConfig ? this._decoderConfig.codec : null,
      frame: this.currentFrame,
    };
    this.dispatchEvent(new CustomEvent('errormessage', { detail }));
  }

  // Largest keyframe decode index <= decodeIndex (binary search).
  _keyframeForDecode(decodeIndex) {
    const arr = this._keyframeDecodeIndices;
    let lo = 0, hi = arr.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] <= decodeIndex) { ans = arr[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  // The keyframe a decode run must start from for sample decodeIndex to come
  // out of the decoder. Usually the nearest keyframe before it in decode order,
  // but not in an open-GOP stream (every iPhone HEVC clip): there, each keyframe
  // after the first is a recovery point (an HEVC CRA, or an H.264 non-IDR I
  // frame) followed in decode order by "leading" frames that DISPLAY before it
  // and predict from the previous GOP. A run started at that keyframe has no
  // previous GOP, so the decoder drops those frames by design, and the target
  // never surfaces (the driver retries, then holds the frame forever). A frame
  // that displays earlier than its keyframe is such a leading frame, so start one
  // GOP further back, where its references get decoded on the way.
  //
  // Where a run must begin at an IDR frame (see _runsMustStartAtIdr), keyframes
  // the decode driver has found are not IDR are stepped back over too. Until it
  // has looked at a keyframe this answers as if it were IDR, which only the
  // driver acts on, and it looks before starting any run there; the synchronous
  // callers (_keepRanges, _prefetchLoopOrigin) at worst keep or warm the wrong
  // range once.
  _decodeRunStartFor(decodeIndex) {
    const targetTime = this._samples[decodeIndex].cts;
    let keyframe = this._keyframeForDecode(decodeIndex);
    while (keyframe > 0 && (targetTime < this._samples[keyframe].cts
        || this._keyframesThatCannotStartRun.has(keyframe))) {
      keyframe = this._keyframeForDecode(keyframe - 1);
    }
    return keyframe;
  }

  // Whether sample decodeIndex is a leading frame of the keyframe the current
  // decode run started from: in that keyframe's group, but displayed before it.
  _isLeadingFrameOfRunKeyframe(decodeIndex) {
    const runKeyframe = this._runKeyframe;
    return decodeIndex > runKeyframe
      && this._samples[decodeIndex].cts < this._samples[runKeyframe].cts
      && this._keyframeForDecode(decodeIndex) === runKeyframe;
  }

  // The frames worth keeping sit around the playhead AND around whatever frame
  // the decode driver is currently steering toward. Those are usually the same
  // number: a seek moves the playhead and the target together, and playback
  // walks both forward. They come apart when a host asks for a frame WITHOUT
  // moving the playhead — ensureFrame(n) on its own, which is how a thumbnail or
  // an annotation tool grabs a frame's pixels.
  //
  // Windowing on the playhead alone made that case impossible: the driver dutifully
  // decoded toward the target, and every frame it produced arrived here, landed
  // outside the playhead's window, and was dropped on the floor. ensureFrame then
  // waited for a frame that was being decoded and discarded over and over, until
  // it timed out. The bug needed a clip longer than the window (~64 frames) to show
  // itself at all, so short test clips sailed straight past it.
  _windowCenters() {
    const current = this.currentFrame;
    return (this._target === current) ? [current] : [current, this._target];
  }

  // Display index of the keyframe that begins displayIndex's GOP: the frame a
  // backward step can retreat to without crossing into the previous GOP, and so
  // without forcing a re-decode. The keyframe is known in DECODE order
  // (_decodeRunStartFor); its display index is recovered through the same
  // timestamp→display map the decoder output uses (microsToDisplay is keyed by
  // round(cts * 1e6 / timescale), matching the chunk timestamps we feed).
  _keyframeDisplayFor(displayIndex) {
    const decodeIndex = this._displayToDecode[displayIndex];
    if (decodeIndex === undefined) return displayIndex;
    const keyframeSample = this._samples[this._decodeRunStartFor(decodeIndex)];
    const keyframeDisplay = this._microsToDisplay.get(
      Math.round(keyframeSample.cts * 1e6 / this._timescale));
    return keyframeDisplay === undefined ? displayIndex : keyframeDisplay;
  }

  // The frame ranges worth keeping, around each window centre: from that frame's
  // GOP keyframe — or _windowBack, whichever reaches further back — forward
  // through the read-ahead window. The keyframe back-edge is what makes short
  // backward steps after a seek free: the run from the keyframe to the target is
  // decoded on the way to the target anyway, so holding it costs no extra decode
  // (the byte budget still caps how much survives — see _evict). Everything
  // outside every range is stale: a previous seek's island, or history before
  // the current GOP that a backward scrub would re-decode from an earlier
  // keyframe regardless.
  _keepRanges() {
    const ranges = this._windowCenters().map((center) => {
      const back = Math.min(center - this._windowBack,
        this._keyframeDisplayFor(Math.max(0, center)));
      return [back, center + this._windowAhead + this._windowSlack];
    });
    // When looping, keep the WHOLE loop region resident if it fits the budget:
    // the playhead replays every frame in it on the next wrap, so dropping the
    // part beyond the read-ahead window's forward edge — for a single-GOP clip,
    // most of the clip — only forces a re-decode from the keyframe every loop.
    // This is a superset of the normal window, so it never keeps FEWER frames;
    // gated on fitting the budget, so it never lifts the memory ceiling (the
    // budget pass in _evict still enforces it if a seek out of the region pushes
    // the resident set over). When the region does not fit, this adds nothing and
    // the ordinary window plus the budget pass govern, as before.
    if (this.loop && this.numFrames > 0) {
      const loopStart = this._loopStartFrame != null
        ? Math.min(this._loopStartFrame, this.numFrames - 1) : 0;
      const loopEnd = this._loopEndFrame != null
        ? Math.min(this._loopEndFrame, this.numFrames - 1) : this.numFrames - 1;
      if (loopEnd >= loopStart && (loopEnd - loopStart + 1) <= this._cacheBudget) {
        ranges.push([loopStart, loopEnd]);
      }
    }
    return ranges;
  }

  _insideKeepWindow(displayIndex, ranges = this._keepRanges()) {
    return ranges.some(([lo, hi]) => displayIndex >= lo && displayIndex <= hi);
  }

  // A decoded frame arrived. Cache it (as an ImageBitmap, freeing the decoder's
  // bounded frame pool) if it falls inside a window we care about; otherwise drop.
  _absorb(frame) {
    const displayIndex = this._microsToDisplay.get(frame.timestamp);
    if (displayIndex === undefined
        || !this._insideKeepWindow(displayIndex)
        || this._cache.has(displayIndex)) {
      frame.close();
      return;
    }
    const cacheRef = this._cache;   // detect a teardown/reload mid-conversion
    // Downscale oversized frames (e.g. 4K) when caching — display only. Same
    // arithmetic _sizeWindows() budgeted against, so what lands in the cache is
    // the size it was told to expect.
    //
    // Sized from the STORED pixels (the visible rectangle), not displayWidth:
    // a decoder may fold an anamorphic stream's pixel shape into displayWidth,
    // and createImageBitmap would then resample every column into a stretched
    // bitmap. Cached bitmaps hold stored pixels one for one; the pixel shape is
    // applied once, at presentation (_drawBitmap).
    const storedWidth = frame.visibleRect ? frame.visibleRect.width : frame.displayWidth;
    const storedHeight = frame.visibleRect ? frame.visibleRect.height : frame.displayHeight;
    let options;
    const [width, height] = this._cachedBitmapSize(storedWidth, storedHeight);
    if (width !== frame.displayWidth || height !== frame.displayHeight) {
      options = { resizeWidth: width, resizeHeight: height, resizeQuality: 'medium' };
    }
    this._pending.add(displayIndex);
    createImageBitmap(frame, options).then((bitmap) => {
      frame.close();
      this._pending.delete(displayIndex);
      if (cacheRef !== this._cache || cacheRef.has(displayIndex)) { bitmap.close(); return; }
      cacheRef.set(displayIndex, bitmap);
      this._evict();
    }).catch(() => {
      this._pending.delete(displayIndex);
      try { frame.close(); } catch (e) { /* already closed */ }
    });
  }

  _evict() {
    // First shed anything outside the keep window, whatever the budget says. A
    // seek that leaves the cache under budget still drops the pre-seek island
    // (and any history before the current GOP) this way, so the resident frames
    // are the ones around where playback actually is now. Without this pass,
    // budget-only eviction left a disconnected island sitting in the cache until
    // enough new frames were decoded to breach the budget — which on a paused
    // seek often never happened, so stale frames lingered indefinitely.
    const keep = this._keepRanges();
    for (const key of [...this._cache.keys()]) {
      if (this._insideKeepWindow(key, keep)) continue;
      // Never close the frame currently on screen. _lastBitmap aliases this same
      // ImageBitmap, and _syncCanvasSize repaints it on the next canvas resize —
      // closing it here leaves that repaint drawing a detached bitmap, which
      // throws. A loop wrap (or any seek that lands the playhead far from where
      // the picture still shows the previous frame) is exactly when the on-screen
      // frame falls outside the keep window, so guard it until a new frame
      // replaces it. It becomes evictable again the moment _shownFrame moves on.
      if (key === this._shownFrame) continue;
      // Nor the frame a paused seek just left (see _noteSeekOrigin).
      if (key === this._seekOrigin) continue;
      const bitmap = this._cache.get(key);
      if (bitmap) bitmap.close();
      this._cache.delete(key);
    }

    if (this._cache.size <= this._cacheBudget) return;
    // Forward-biased: drop frames BEHIND the playhead first (forward playback
    // won't revisit them), farthest-behind first; only then frames far AHEAD.
    // This protects the read-ahead window we just paid to decode — a symmetric
    // distance metric would instead evict the about-to-be-shown read-ahead.
    //
    // Ranked against the nearest window centre, for the same reason _absorb is:
    // when a host has asked for a frame away from the playhead, that frame and
    // its neighbours are the ones being decoded right now, and evicting them by
    // distance-from-playhead would throw out the very thing we are waiting for.
    const centers = this._windowCenters();
    const distance = (k, center) =>
      (k < center) ? 2e6 + (center - k) : (k - center);
    const rank = (k) => Math.min(...centers.map((center) => distance(k, center)));
    const keys = [...this._cache.keys()].sort((a, b) => rank(b) - rank(a));
    while (this._cache.size > this._cacheBudget) {
      const key = keys.shift();
      if (key === undefined) break;
      // Pinned: see the keep-pass notes. The seek origin still counts toward
      // the budget, so holding it costs one read-ahead frame, not extra memory.
      if (key === this._shownFrame || key === this._seekOrigin) continue;
      const bitmap = this._cache.get(key);
      if (bitmap) bitmap.close();
      this._cache.delete(key);
    }
  }

  _bitmapFor(frameIndex) { return this._cache.get(frameIndex); }

  // Steer decoding toward display frame N: kick the driver loop, which streams
  // samples forward from the right keyframe and fills the cache window.
  _request(frameIndex) {
    if (frameIndex === this._stalledFrame) return;   // known-undecodable; don't spin
    // A failed engine has nothing to decode with, or nothing to read from, and
    // update() calls here every tick: starting the driver again would only fail
    // again, once per frame, for as long as the page stays open.
    if (this.failed) return;
    this._target = frameIndex;
    // Prune to the window centred on the new target now, not only when the next
    // frame is absorbed: a seek onto already-cached frames (or one whose decode
    // has not produced anything yet) would otherwise leave the previous
    // location's frames resident until some later absorb happened to run _evict.
    this._evict();
    if (!this._driving) { this._driving = true; this._drive(); }
  }

  async _drive() {
    try {
      while (this._videoDecoder) {
        const target = this._target;
        const targetDecode = this._displayToDecode[target];
        const keyframe = this._decodeRunStartFor(targetDecode);
        // Read-ahead goal in decode-index terms: enough to also produce the
        // frames ahead of the target (so playback doesn't stall every frame).
        // A decoder releases a frame only once the samples that may reorder
        // ahead of it have gone in, so the read-ahead frames come OUT only if
        // the stream's declared reorder depth is fed past them. Without that, a
        // stream declaring a deep reorder (15 for a level 5.1 screen recording)
        // whose read-ahead the byte budget cut to a few frames never has a frame
        // out before it is due, and plays in the drop-frames fallback throughout.
        const aheadFrame = Math.min(this.numFrames - 1, target + this._windowAhead);
        const lastSample = this._samples.length - 1;
        const decodeGoal = Math.min(lastSample,
          Math.max(targetDecode, this._displayToDecode[aheadFrame])
          + (this._windowAhead > 0 ? this._declaredReorderDepth : 0));
        // Decoded, or decoded and still becoming an ImageBitmap. Either way it is
        // coming, and re-decoding it would be wasted work.
        const haveTarget = this._cache.has(target) || this._pending.has(target);

        // The frame the circuit-breaker was counting restarts against has
        // surfaced, so those restarts SUCCEEDED: clear the breaker. Its job is to
        // give up on a frame that restarts over and over WITHOUT ever appearing
        // (a corrupt sample, an impossible target) — not on one that needs a
        // legitimate restart each time it comes around. A looped clip does
        // exactly that: every wrap, the frame cold at the loop origin (for a clip
        // larger than the cache) or the tail past the read-ahead window (for one
        // that fits) needs one restart from the keyframe. Without this reset those
        // successful restarts accumulate ACROSS loops — the counter only cleared
        // when the target changed — until the breaker passed its limit and
        // wrongly stranded a perfectly decodable frame (see the restart branch).
        if (haveTarget && target === this._restartTarget) {
          this._restartTarget = -1;
          this._restartCount = 0;
        }

        // Before the first run that would start at a keyframe where runs must
        // begin at an IDR frame, read that keyframe (its bytes are needed to
        // decode it anyway) and look. One that is not IDR is recorded, and the
        // loop recomputes, stepping back over it to an earlier keyframe.
        if (this._runKeyframe !== keyframe && this._runsMustStartAtIdr && keyframe > 0
            && !this._keyframesCheckedForIdr.has(keyframe)) {
          const sample = this._samples[keyframe];
          await this._ensureBytes(sample.offset, sample.size, sample.size);
          if (!this._videoDecoder) continue;
          const bytes = this._annexBSamples
            ? convertAnnexBToAvcc(this._sliceSample(keyframe)) : this._sliceSample(keyframe);
          this._keyframesCheckedForIdr.add(keyframe);
          if (!h264AccessUnitIsIdr(bytes, this._avccLengthSize())) {
            this._keyframesThatCannotStartRun.add(keyframe);
          }
          continue;
        }
        // Warn only once a keyframe has been stepped over: a long CLOSED group of
        // pictures puts its run start just as far back, through no fault of the
        // browser, and has nothing to say about it.
        if (this._runsMustStartAtIdr && !this._warnedAboutDistantRunStart
            && this._keyframesThatCannotStartRun.size > 0
            && targetDecode - keyframe > DISTANT_RUN_START_FRAMES) {
          this._warnedAboutDistantRunStart = true;
          console.warn(`VideoEngine: this browser can begin decoding this H.264 clip `
            + `only at an IDR frame, and some of its keyframes are not IDR frames (an `
            + `open-GOP stream), so reaching frame ${target} means decoding the `
            + `${targetDecode - keyframe} frames before it. Seeking will be slow; `
            + `re-encoding with closed GOPs, or opening it in Safari or Firefox, avoids this.`);
        }

        // Hard restart when the target lives in a different GOP than the current
        // run. Backward seeks within the same GOP are handled below.
        if (this._runKeyframe !== keyframe) this._restartRun(keyframe);

        // Need more frames decoded? Feed the next sample (in decode order).
        //
        // Past the read-ahead goal, keep feeding while the target itself has not
        // surfaced. A decoder holds a frame back until enough LATER samples have
        // arrived to settle the display order (B-frames), so more samples -- not
        // a flush -- are what shake it loose. Flushing here instead would empty
        // the decoder and leave it demanding a key frame, which the next delta
        // sample is not: it throws, and the driver dies with the picture frozen
        // on whatever frame was last painted. That was survivable only while the
        // read-ahead was so deep the target always surfaced before we reached
        // the goal; it is the ordinary case once the byte budget cuts the window
        // on a big clip.
        //
        // Bounded by _reorderDepth: a decoder holds only a few frames back, so
        // once we are well past the target with nothing to show for it, the frame
        // is not in the pipeline at all -- it came out earlier and was evicted
        // (a backward seek), and feeding forward would read to the end of the
        // clip to find something that is behind us.
        const stillComing = !haveTarget
          && this._fedThrough < lastSample
          && this._fedThrough < targetDecode + this._reorderDepth;
        if (this._fedThrough < decodeGoal || stillComing) {
          // A drained decoder accepts nothing but a key frame, and the next
          // sample in decode order is a delta. Begin the run again.
          if (this._drained) { this._restartRun(keyframe); continue; }
          // Keep few chunks in flight so few decoded frames (which may be 4K)
          // coexist before we downscale + cache them.
          if (this._videoDecoder.decodeQueueSize > 4) { await this._sleep(0); continue; }
          const k = this._fedThrough + 1;
          const s = this._samples[k];
          // The run's own keyframe's leading frames (see _decodeRunStartFor)
          // predict from a group this run never decoded. An HEVC decoder drops
          // them quietly, but WebKit's and Firefox's H.264 decoders die on them,
          // fatally. Skip them, as the HEVC decoder would: nothing displayed after
          // the keyframe depends on them, and a target among them starts its run
          // a group back.
          if (this._isLeadingFrameOfRunKeyframe(k)) { this._fedThrough = k; continue; }
          // While the viewer is waiting to LAND on a frame -- the first frame of
          // the clip, a paused seek or step, the first read after a seek during
          // playback -- every byte fetched beyond the ones that frame depends on
          // is a byte the viewer waits on for nothing, so read only as far as
          // the target's own sample. On a slow link this is the difference
          // between waiting for one keyframe and waiting for a fixed 4 MB block.
          //
          // But during continuous playback an uncached target means something
          // else: the decoder has fallen behind the wall clock. A small read
          // there is one round trip per quarter megabyte, and the clock runs on
          // through every one of them, so playback never climbs back out. Read
          // full blocks instead, and land only once per move of the playhead.
          const landing = !this.playing || this._shownFrame < 0 || this._landing;
          const urgent = landing && !this._cache.has(target);
          if (urgent && this.playing) this._landing = false;
          await this._ensureBytes(s.offset, s.size,
            urgent ? this._bytesThrough(k, targetDecode) : 0);
          if (!this._videoDecoder || this._fedThrough !== k - 1) continue;  // restarted mid-read
          // AVI stores H.264 as Annex B, but the decoder is configured in AVCC
          // mode (a description is present), so convert this frame's start-code
          // NAL units to length-prefixed form first. ISOBMFF samples are already
          // AVCC and pass through untouched.
          const sampleBytes = this._annexBSamples
            ? convertAnnexBToAvcc(this._sliceSample(k)) : this._sliceSample(k);
          this._videoDecoder.decode(new EncodedVideoChunk({
            type: s.isSync ? 'key' : 'delta',
            timestamp: Math.round(s.cts * 1e6 / this._timescale),
            duration: Math.round(s.duration * 1e6 / this._timescale),
            data: sampleBytes,
          }));
          this._fedThrough = k;
          continue;
        }

        if (!haveTarget && this._target === target) {
          // The clip has no sample left to feed and the target still has not come
          // out: it is held in the pipeline with nothing later to release it. Only
          // here is a flush the right instrument -- it drains what is held. The run
          // is over afterwards (the decoder now wants a key frame), so forget it:
          // anything further restarts from a keyframe.
          if (this._fedThrough >= lastSample && !this._drained) {
            await this._videoDecoder.flush();
            this._drained = true;
            if (this._target !== target) continue;     // playhead moved; re-evaluate
            if (this._cache.has(target) || this._pending.has(target)) continue;
          }
          // The target was decoded earlier and evicted (a backward seek beyond
          // the window), so decode it again from its keyframe. Guard against an
          // impossible target so a bad frame can't spin the loop forever.
          if (this._restartTarget === target && ++this._restartCount > 2) {
            console.warn(`VideoEngine: cannot decode frame ${target}; holding`);
            this._stalledFrame = target;
            this._driving = false;
            return;
          }
          if (this._restartTarget !== target) { this._restartTarget = target; this._restartCount = 0; }
          this._restartRun(keyframe);
          continue;
        }

        // Target is shown and read-ahead is satisfied: idle until next request.
        if (this._target === target) { this._driving = false; return; }
      }
    } catch (err) {
      if (err instanceof SourceReadError) { this._sourceReadFailed(err.cause); return; }
      console.error('decode driver:', err);
    }
    this._driving = false;
  }

  // The decode driver could not read the clip's encoded bytes. For a URL, wait
  // and try again (see SOURCE_READ_RETRY_MILLISECONDS), keeping _driving set
  // through the wait so update() does not start another pass straight into the
  // same failure. Otherwise, or once the retries run out, the source is gone:
  // mark the engine failed, which stops the driver for good and makes waiters
  // (ensureFrame) fail fast, and tell the host. The event is fatal like a dead
  // decoder's, but carries sourceUnavailable so a host can tell them apart —
  // rebuilding on the native tier cures a decoder that died, but not a file that
  // is no longer there; that wants the person to open it again.
  _sourceReadFailed(cause) {
    const attempt = this._sourceReadFailures++;
    const fromUrl = this._reader instanceof UrlRangeReader;
    if (fromUrl && attempt < SOURCE_READ_RETRY_MILLISECONDS.length) {
      const delay = SOURCE_READ_RETRY_MILLISECONDS[attempt];
      console.warn(`VideoEngine: reading the clip failed (${cause}); retrying in ${delay} ms`);
      const decoder = this._videoDecoder;
      setTimeout(() => {
        // Torn down or reloaded during the wait: that session's driver is gone.
        if (this._videoDecoder !== decoder || !decoder || this.failed) return;
        this._drive();
      }, delay);
      return;
    }
    console.error('VideoEngine: the clip\'s source can no longer be read:', cause);
    this._driving = false;
    this.failed = true;
    const message = fromUrl
      ? 'This video\'s URL stopped answering requests for its data, so it cannot '
        + 'be played any further.'
      : 'This video\'s file can no longer be read. It was probably moved, renamed, '
        + 'or deleted after it was opened; open it again to keep playing.';
    this.dispatchEvent(new CustomEvent('errormessage', { detail: {
      message,
      fatal: true,
      sourceUnavailable: true,
      errorName: (cause && cause.name) || null,
      sourceErrorMessage: (cause && cause.message) || String(cause),
      frame: this.currentFrame,
    } }));
  }

  _restartRun(keyframe) {
    this._videoDecoder.reset();
    this._videoDecoder.configure(this._decoderConfig);
    this._runKeyframe = keyframe;
    this._fedThrough = keyframe - 1;
    this._drained = false;
  }

  // Encoded bytes from sample `from` through sample `through`, inclusive — what
  // it costs to decode `through`, given a decode run that starts at `from`.
  // Samples are contiguous in decode order, so this is just the span between
  // them; it is what the urgent read below asks for.
  _bytesThrough(from, through) {
    const first = this._samples[from];
    const last = this._samples[Math.max(from, through)];
    return (last.offset + last.size) - first.offset;
  }

  // Ensure the encoded bytes for [offset, offset+size) are in the read-ahead
  // buffer, fetching a larger block (covering many subsequent samples) on a miss.
  //
  // `wanted` is how far ahead this particular read is worth taking: pass 0 (the
  // default) for background read-ahead, which takes a big block because the
  // viewer is not waiting on it and one fat request beats twenty thin ones; pass
  // a byte count while a frame is outstanding, and the block shrinks to just the
  // samples that frame depends on. A fixed block here used to make the first
  // frame of a clip wait on 4 MB when a single keyframe would have done.
  //
  // It is still a floor-and-ceiling, not an exact read: never less than this
  // sample (or the slice below would run off the end of the buffer), never more
  // than MAX_BLOCK, and never so small that a GOP costs one request per frame.
  //
  // During playback the block AFTER the current one is fetched in the background
  // (_prefetchNextBlock), so the driver crosses a block boundary by adopting
  // bytes already in hand instead of stopping to wait for them: a blocking
  // refill here is a round trip plus the transfer with nothing decoding, and
  // the few frames of decoded read-ahead a 1080p clip can afford under
  // cacheBytes cover about 0.2 s of it.
  async _ensureBytes(offset, size, wanted = 0) {
    if (this._bufferHolding(offset, size)) {
      this._prefetchNextBlock();
      return;
    }
    // Somebody is waiting on this one. Say so, so that an index pass still
    // streaming the rest of the container out of the same source stands aside
    // rather than racing us for the pipe (see read-priority-gate).
    beginPriorityRead();
    try {
      // Adopt prefetched blocks, oldest first, while the bytes begin in the
      // current buffer or in the block under adoption. Usually one adoption; a
      // sample straddling into the block after takes two, and the stitch in
      // _bytesAt covers each crossed boundary.
      while (!this._bufferHolding(offset, size)) {
        const next = this._prefetches[0];
        const beginsInCurrent = this._byteBuffer && offset >= this._byteBufferStart
          && offset < this._byteBufferStart + this._byteBuffer.length;
        if (!next || offset >= next.end + 1
            || (offset < next.start && !beginsInCurrent)) break;
        // Having to wait here is the evidence _prefetchDepth asks for: one
        // block of cover was not enough for this link. But only a boundary
        // crossed out of a FULL block says that -- the prefetch then had a
        // whole block's consumption time as head start. Running out of a
        // partial buffer (the landing read, moments after play begins) says
        // nothing about the link.
        if (!next.done && this._byteBuffer
            && this._byteBuffer.length >= MAX_BLOCK) {
          this._prefetchDepth = 2;
        }
        const bytes = await next.promise;
        // Nothing else drops queued prefetches but this method and a reset, so
        // a different head here means the engine was reset under the wait.
        if (this._prefetches[0] !== next) return;
        this._prefetches.shift();
        if (!bytes) break;   // the prefetch failed; read directly below
        // A continuation: keep the block being left behind (see the field).
        this._previousByteBuffer = this._byteBuffer;
        this._previousByteBufferStart = this._byteBufferStart;
        this._byteBuffer = bytes;
        this._byteBufferStart = next.start;
      }
      // A wrap's read from the loop origin: adopt the background prefetch that
      // warmed it (see _prefetchLoopOrigin) instead of blocking on a fresh read.
      if (!this._bufferHolding(offset, size) && this._loopOriginPrefetch
          && offset >= this._loopOriginPrefetch.start
          && offset + size <= this._loopOriginPrefetch.end + 1) {
        const origin = this._loopOriginPrefetch;
        const bytes = origin.done ? origin.bytes : await origin.promise;
        if (this._loopOriginPrefetch === origin) {   // not reset under the await
          this._loopOriginPrefetch = null;
          if (bytes) {
            this._previousByteBuffer = null;
            this._byteBuffer = bytes;
            this._byteBufferStart = origin.start;
          }
        }
      }
      if (!this._bufferHolding(offset, size)) {
        // Anything still queued is for somewhere the playhead no longer is.
        this._prefetches = [];
        const block = wanted > 0
          ? Math.min(MAX_BLOCK, Math.max(size, Math.min(wanted, MAX_BLOCK), MIN_BLOCK))
          : MAX_BLOCK;
        const end = Math.min(this._reader.size, offset + block) - 1;
        let bytes;
        try {
          bytes = new Uint8Array(await this._reader.read(offset, end));
        } catch (err) {
          throw new SourceReadError(err);
        }
        this._sourceReadFailures = 0;
        this._previousByteBuffer = null;
        this._byteBuffer = bytes;
        this._byteBufferStart = offset;
      }
    } finally {
      endPriorityRead();
    }
    this._prefetchNextBlock();
  }

  // Keep the queue of blocks ahead of the current buffer topped up, to `depth`
  // blocks. While playing that is _prefetchDepth; while paused it is nothing at
  // all, because a viewer stepping or dragging the scrubber would have 4 MB
  // fetched past every landing and the next seek's read would have to share the
  // pipe with it. The one exception is a playhead that has settled (update
  // passes depth 1 then), where the next thing to happen is usually play.
  //
  // A new block is started only once every queued one has resolved, so a
  // struggling link never has speculative requests stacked on it. Not bracketed
  // as a priority read -- nobody is waiting on it yet; if the driver catches up
  // to it, the wait in _ensureBytes is. Never rejects: a failure resolves to
  // null and the driver reads directly.
  _prefetchNextBlock(depth = this.playing ? this._prefetchDepth : 0) {
    if (!this._byteBuffer || !this._reader) return;
    if (this._prefetches.length >= depth) return;
    const last = this._prefetches[this._prefetches.length - 1];
    if (last && !last.done) return;
    const start = last ? last.end + 1
      : this._byteBufferStart + this._byteBuffer.length;
    if (start >= this._reader.size) return;
    const end = Math.min(this._reader.size, start + MAX_BLOCK) - 1;
    const record = { start, end, done: false, promise: null };
    record.promise = this._reader.read(start, end)
      .then((bytes) => { record.done = true; return new Uint8Array(bytes); },
            () => { record.done = true; return null; });
    this._prefetches.push(record);
  }

  // Warm the loop origin's encoded bytes as a wrap approaches. The origin sits at
  // the start of the file, behind the tail the driver is streaming, so the read
  // the wrap triggers — the decode run restarts from the origin's keyframe — is a
  // blocking round trip, seconds of frozen picture on a distant bucket. Fetch it
  // in the background instead, into a side buffer _ensureBytes adopts at the wrap.
  //
  // A no-op when the origin frame is already decoded: a clip small enough to stay
  // cached across the wrap (see _keepRanges) needs no byte read there, so this
  // spends bytes only for a clip too large to keep resident — the case that
  // stalls. Never rejects; a failed read resolves to null and the wrap reads
  // directly, exactly as it does today.
  _prefetchLoopOrigin() {
    if (!this.loop || !this._reader || !this._index || !this._samples
        || !this._displayToDecode) return;
    const originFrame = this._loopStartFrame != null
      ? Math.min(this._loopStartFrame, this.numFrames - 1) : 0;
    // The wrap will show this frame from the cache — no byte read to warm.
    if (this._cache.has(originFrame)) return;
    const decodeIndex = this._displayToDecode[originFrame];
    if (decodeIndex === undefined) return;
    const sample = this._samples[this._decodeRunStartFor(decodeIndex)];
    if (!sample) return;
    // Already in the read-ahead buffer, or already armed for this origin.
    if (this._bufferHolding(sample.offset, sample.size)) return;
    if (this._loopOriginPrefetch
        && this._loopOriginPrefetch.originFrame === originFrame) return;
    const start = sample.offset;
    const end = Math.min(this._reader.size, start + MAX_BLOCK) - 1;
    const record = { start, end, originFrame, done: false, bytes: null, promise: null };
    record.promise = this._reader.read(start, end).then(
      (bytes) => { record.done = true; record.bytes = new Uint8Array(bytes); return record.bytes; },
      () => { record.done = true; return null; });
    this._loopOriginPrefetch = record;
  }

  // Are the bytes [offset, offset+size) resident — in the current block, in the
  // previous one, or (when the two are contiguous) spanning both?
  _bufferHolding(offset, size) {
    return this._bytesAt(offset, size, false) !== null;
  }

  // The resident bytes [offset, offset+size): a view into whichever block holds
  // them whole, or, for a sample straddling the boundary between the previous
  // block and the current one, a fresh copy stitched from both (a sample is a
  // few kilobytes to a few hundred, so the copy is nothing). Null when they are
  // not all resident. `materialize: false` only asks the question.
  _bytesAt(offset, size, materialize = true) {
    const current = this._byteBuffer, currentStart = this._byteBufferStart;
    const previous = this._previousByteBuffer, previousStart = this._previousByteBufferStart;
    const end = offset + size;
    if (current && offset >= currentStart && end <= currentStart + current.length) {
      return materialize ? current.subarray(offset - currentStart, end - currentStart) : current;
    }
    if (previous && offset >= previousStart && end <= previousStart + previous.length) {
      return materialize ? previous.subarray(offset - previousStart, end - previousStart) : previous;
    }
    if (current && previous && previousStart + previous.length === currentStart
        && offset >= previousStart && offset < currentStart && end <= currentStart + current.length) {
      if (!materialize) return current;
      const stitched = new Uint8Array(size);
      const head = previous.subarray(offset - previousStart);
      stitched.set(head, 0);
      stitched.set(current.subarray(0, end - currentStart), head.length);
      return stitched;
    }
    return null;
  }
  // Bytes in each NAL unit's length prefix: the avcC description's
  // lengthSizeMinusOne + 1, or 4 for samples converted from Annex B (which
  // convertAnnexBToAvcc always writes with 4-byte lengths).
  _avccLengthSize() {
    const description = this._decoderConfig && this._decoderConfig.description;
    if (this._annexBSamples || !description) return 4;
    const bytes = ArrayBuffer.isView(description)
      ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
      : new Uint8Array(description);
    return (bytes[4] & 0x03) + 1;
  }
  _sliceSample(k) {
    const s = this._samples[k];
    return this._bytesAt(s.offset, s.size);
  }
  _sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  // Block until display frame N is decoded and cached (used to paint frame 0
  // on load, and by consumers that grab a frame's pixels — e.g. thumbnail
  // capture). Bounded so a bad clip fails instead of hanging.
  async ensureFrame(frameIndex) {
    this._request(frameIndex);
    const startedAt = performance.now();
    while (!this._cache.has(frameIndex)) {
      // A dead decoder will never produce this frame; fail now, not at the
      // timeout. This is also what lets load() (frame 0 goes through here)
      // reject promptly when the decoder dies during load, so
      // createBestEngine's fallback fires without a 5-second stall.
      if (this.failed) throw new Error('decoder failed');
      await this._sleep(8);
      if (performance.now() - startedAt > 5000) throw new Error('decode timed out');
    }
  }

  // The decoded ImageBitmap for display frame N, if resident in the cache
  // (call ensureFrame first to guarantee it). NOTE: the bitmap is in CODED
  // orientation and may be downscaled to _displayCapPixels on its long side —
  // consumers must apply `rotation` themselves and treat coordinates as
  // relative, not absolute pixels. NativeVideoEngine has no equivalent (a
  // <video> element cannot hand back a frame you can name), so hosts that need
  // pixels should check `frameIndexIsExact` or `tier` first.
  bitmapForFrame(frameIndex) { return this._cache.get(frameIndex); }

  // ---- rebuffering ---------------------------------------------------------
  // A display frame is "buffered" once it is decoded — resident in the cache, or
  // emitted and still becoming an ImageBitmap (_pending): either way it will
  // paint within a tick or two, so both count toward the lookahead the clock
  // waits for.
  _buffered(frame) { return this._cache.has(frame) || this._pending.has(frame); }

  // Seconds of contiguously-COVERED frames at and ahead of `frame`, where a
  // frame counts as covered if it can be shown without waiting on the network —
  // already decoded, OR its encoded bytes are resident and only need decoding.
  // (Both halves are needed: a frame just played has been decoded but its bytes
  // are long since freed, while a frame further ahead has bytes but is not
  // decoded yet — a bytes-only test would stop at the first already-played frame
  // and read zero.) This is the buffer that refills during a stall and the one a
  // normal player's buffer bar shows; the DECODED-frame cache alone cannot serve
  // here, because the bytes-not-frames memory ceiling keeps it to a handful of
  // frames on an HD clip (well under any reasonable rebufferSeconds), so gating
  // resume on decoded lookahead would hold such a clip for ever. Decode keeping
  // pace is a separate concern, answered by the drop-frames fallback.
  //
  // Infinity when the run reaches the last frame this engine can currently name
  // (the loop region's end, or the last indexed frame): there is no more to
  // download, so a short tail — or the growing edge of an index still being
  // built — must not hold the clock for ever. Reaching the growing edge resumes
  // the clock into the accumulation step's own `_waitingForIndex` wait, the
  // right instrument for a stall on the indexer rather than on bytes or decode.
  // The scan stops the moment it clears rebufferSeconds, so it never walks the
  // whole clip.
  _downloadedAheadSeconds(frame) {
    if (!this._index) return 0;
    const times = this._index.presentationTimes;
    const lastPlayable = this._loopEndFrame != null
      ? Math.min(this._loopEndFrame, this.numFrames - 1)
      : this.numFrames - 1;
    let m = frame;
    while (m <= lastPlayable) {
      const s = this._samples[this._displayToDecode[m]];
      const covered = this._buffered(m) || (s && this._bufferHolding(s.offset, s.size));
      if (!covered) break;
      const ahead = times[m] - times[frame];
      if (m > frame && ahead >= this._rebufferSeconds) return ahead;
      m++;
    }
    if (m > lastPlayable) return Infinity;
    return m > frame ? times[m - 1] - times[frame] : 0;
  }

  // Decide, at the top of a playing tick, whether the clock must HOLD this tick
  // rather than advance. Called before the playhead is advanced, so `frame` is
  // where playback currently sits. Sets this._rebuffering and returns it.
  //
  // Entering a hold takes a single undecoded frame under the playhead; LEAVING
  // one takes rebufferSeconds of decoded frames ahead of it. That hysteresis is
  // the point: resuming the instant the current frame alone decodes would
  // re-stall on the very next frame, so a hold refills a cushion before it lets
  // go — the way a buffering player waits past the first frame it recovers.
  _rebufferHold(now) {
    if (this._rebufferSeconds <= 0 || !this._index) { this._rebuffering = false; return false; }
    const frame = this.frameAtTime(this.playhead);
    // A void position (a leading empty edit) has no frame to wait on, and a
    // frame the decode circuit-breaker gave up on will never arrive — never
    // freeze on either.
    const unwaitable = this._inVoid || frame === this._stalledFrame;
    const buffered = this._buffered(frame);
    // Decode is behind (as opposed to the network) when the current frame is not
    // decoded but its ENCODED bytes are already resident: waiting on the network
    // would not be what unblocks it. Classified every tick, so the recovery
    // timer below measures real elapsed time since decode last fell short —
    // including the ticks spent holding.
    let decodeBehind = false;
    if (!unwaitable && !buffered) {
      const sample = this._samples[this._displayToDecode[frame]];
      decodeBehind = !!(sample && this._bufferHolding(sample.offset, sample.size));
    }
    if (decodeBehind) this._lastDecodeShortfall = now;
    // Decode has kept up for a full recovery interval: retire the drop-frames
    // fallback and clear the streak, so a later transient stall buffers cleanly
    // again. (The streak also clears when no fallback is active, so isolated
    // stalls spread across a session never accumulate into one.)
    else if (now - this._lastDecodeShortfall >= DECODE_RECOVERY_SECONDS * 1000) {
      this._droppingFrames = false;
      this._decodeStallStreak = 0;
    }

    if (this._rebuffering) {
      // Mid-hold: resume once the current frame is decoded (something to show)
      // AND the download has refilled to rebufferSeconds ahead of it (a cushion,
      // so we do not re-stall on the very next frame). A decode-bound hold has
      // its bytes already resident, so this reduces to "resume when the frame
      // decodes" — the drop-frames fallback, not a longer hold, is what answers
      // a decoder that cannot keep up.
      const resume = unwaitable
        || (buffered && this._downloadedAheadSeconds(frame) >= this._rebufferSeconds);
      if (resume) {
        this._rebuffering = false;
        return false;
      }
      return true;
    }

    // Not holding, and not stalled: advance.
    if (unwaitable || buffered) return false;

    // A fresh stall.
    if (decodeBehind && !this._droppingFrames) {
      // Count consecutive decode stalls not separated by a recovery; enough of
      // them means decode simply cannot keep up here.
      if (++this._decodeStallStreak >= DECODE_STALL_LIMIT) this._droppingFrames = true;
    }
    // In the fallback: let the clock run and drop frames rather than lurch. The
    // present step below holds the last frame until a newer one decodes. Only a
    // decode-bound stall drops — a network-bound one always holds, since
    // dropping frames with no bytes in hand just races the clock past a freeze.
    if (decodeBehind && this._droppingFrames) return false;
    this._rebuffering = true;
    return true;
  }

  // ---- per-tick clock + presentation --------------------------------------
  // Called once per render tick with the rAF timestamp. Advances the owned
  // playhead, drives decoding of the surrounding window, and paints the frame.
  update(now) {
    if (!this.ready) return;
    // The pane can get its size, or change it, after the clip was loaded — a host
    // that reveals the player only once the clip is ready, a CSS transition, a
    // flex reflow. Nothing announces that, so check it here rather than rely on
    // the host to call resizeCanvas() at exactly the right moment.
    this._syncCanvasSize();
    // A playhead that is not where the last tick left it was moved by the host
    // (seekToFrame, currentTime, playhead) rather than by the clock. The driver
    // then LANDS on the new frame -- a small, urgent read -- instead of treating
    // it as playback that fell behind (see _drive).
    if (this.playhead !== this._playheadAfterTick) {
      this._landing = true;
      this._playheadMovedAt = now;
    }
    if (this.playing) {
      // Hold the clock on the last frame instead of advancing into a frame that
      // is not decoded yet: playback buffers, the way an online player does,
      // rather than running the clock on and dropping every frame until decode
      // catches up (see _rebufferHold). _lastNow is still stamped below whether
      // we hold or not, so releasing the hold resumes without a time jump.
      const holdForBuffer = this._rebufferHold(now);
      if (this._lastNow && !holdForBuffer) {
        const previousPlayhead = this.playhead;
        this.playhead += (now - this._lastNow) / 1000 * this._playbackRate;
        // A loop region wraps early — but only for a playhead that reached its
        // end by playing forward. One that is already past the region (a host
        // seeked out of it) plays on to the clip's end and wraps back into the
        // region from there, rather than being yanked back the instant it lands.
        const wrapAt = this._loopWrapTime;
        if (this.loop && wrapAt < this.duration
            && previousPlayhead < wrapAt && this.playhead >= wrapAt) {
          this._wrapToLoopOrigin(wrapAt);
        } else if (this.playhead >= this.duration) {
          if (this.frameIndexState === 'growing') {
            // Not the end of the clip — the end of what has been indexed so far.
            // Hold on the last frame we can name and keep playing: the index
            // publishing its next run releases us (see _indexExtended). Looping
            // here would restart a clip the viewer is still in the middle of.
            this.playhead = Math.max(0, this.duration - 1e-6);
            this._waitingForIndex = true;
          } else if (this.loop) {
            // Wrap over the presented span only, not the whole timeline: a clip
            // with a leading empty edit loops back to its first frame's time,
            // never through the empty lead ahead of it. With a loop region set
            // this is the seeked-past-the-region case, and it lands on the
            // region's start — the one place every wrap goes.
            this._wrapToLoopOrigin(this.duration);
          } else {
            this.playhead = Math.max(0, this.duration - 1e-6);
            this.playing = false;
          }
        }
      }
      this._lastNow = now;
    } else {
      this._lastNow = 0;
      this._rebuffering = false;
    }

    const frame = this.frameAtTime(this.playhead);
    // A loop wrap moves the playhead inside this tick; it is a jump like any other.
    if (frame < this._frameAfterTick) this._landing = true;
    this._playheadAfterTick = this.playhead;
    this._frameAfterTick = frame;
    this._request(frame);   // streams/prefetches the window around `frame`
    // A paused playhead that has sat still this long belongs to a viewer who
    // landed somewhere, not one dragging the scrubber through it, and the play
    // that usually follows starts from a landing read only a fraction of a
    // block long. Bank the block after it now, while nothing is waiting on the
    // pipe. Half a second of stillness is what separates the two: a drag moves
    // the playhead far more often than that, so nothing is fetched under it.
    if (!this.playing && this._playheadMovedAt
        && now - this._playheadMovedAt >= SETTLE_MILLISECONDS) {
      this._prefetchNextBlock(1);
    }
    // Approaching a loop wrap while playing: warm the origin's bytes so the wrap
    // does not stall on a read from the start of the file (_prefetchLoopOrigin).
    if (this.playing && this.loop) {
      const untilWrap = this._loopWrapTime - this.playhead;
      if (untilWrap > 0 && untilWrap <= LOOP_PREFETCH_LEAD_SECONDS) {
        this._prefetchLoopOrigin();
      }
    }
    if (this._inVoid) {
      // No frame at this time — show an empty image, not frame 0 held. Frame 0's
      // window is still warmed above, so leaving the void paints instantly.
      if (this._shownFrame !== -1) this._presentEmpty();
    } else if (frame !== this._shownFrame) {
      const bitmap = this._cache.get(frame);
      if (bitmap) this._present(frame, bitmap);   // else hold last frame (stall)
    }
  }

  _present(frameIndex, bitmap) {
    bitmap = bitmap || this._bitmapFor(frameIndex);
    if (!bitmap) return;
    this._lastBitmap = bitmap;
    this._shownFrame = frameIndex;
    this._drawBitmap(bitmap);
  }

  // Clear the canvas to an empty (transparent) image and report no frame on
  // screen. Used when the playhead sits in a leading empty edit's void, where
  // there is no frame to present (see _inVoid) — the RGBA canvas makes "nothing"
  // a real value, distinct from a frame still decoding.
  _presentEmpty() {
    this._shownFrame = -1;
    this._lastBitmap = null;   // so a later resize does not repaint a stale frame
    const cw = this.canvas.width, ch = this.canvas.height;
    if (cw && ch) this.context.clearRect(0, 0, cw, ch);
  }

  // Size the canvas backing store to the pane (device pixels) and repaint the
  // current frame. Safe to call at any time; update() also calls it every tick,
  // so a host does not have to get the timing right.
  resizeCanvas() { this._syncCanvasSize(); }

  _syncCanvasSize() {
    // No pane at all: the canvas is not in a document tree. That is a real way
    // to use this engine — a host that only wants pixels (bitmapForFrame) and
    // never shows the canvas, e.g. generating a thumbnail during an upload — so
    // it is not an error, it is the 0x0 case below with nothing to measure.
    // Reading clientWidth off the null parent instead would throw out of
    // load(), which createBestEngine catches and reports as "WebCodecs cannot
    // play this clip": a silent, permanent fallback to the <video> element for
    // every offscreen host, on every clip.
    const pane = this.canvas.parentElement;
    if (!pane) return;

    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(pane.clientWidth * dpr);
    const height = Math.round(pane.clientHeight * dpr);

    // A pane with no layout — display:none, not yet in the document, a host that
    // reveals its player only once the clip is ready — measures 0x0. Leave the
    // canvas alone and wait to be called again once it has a box. Sizing it to
    // 1x1 here (the obvious clamp) would quietly replace the frame with a single
    // pixel of its average colour, which CSS then stretches across the pane: a
    // flat wash that looks like a decode failure but is a layout bug.
    //
    // Both early returns self-heal: update() calls this every animation frame,
    // so a canvas that later gains a parent, or a box, starts painting then.
    if (!width || !height) return;

    if (this.canvas.width === width && this.canvas.height === height) return;
    // Assigning either dimension clears the canvas, so this must repaint.
    this.canvas.width = width;
    this.canvas.height = height;
    if (this._lastBitmap) this._drawBitmap(this._lastBitmap);
  }

  _drawBitmap(bitmap) {
    // Letterbox the frame inside the canvas (like <video>'s object-fit:
    // contain), centered, preserving the source aspect — so a host aligning
    // other elements to the video can compute the same rectangle. The track's
    // display rotation is applied here: cached bitmaps stay in coded
    // orientation, and the upright (display) aspect drives the letterbox. So is
    // an anamorphic clip's pixel shape, unless the host asked to be handed
    // stored pixels (applyPixelAspectRatio: false).
    const cw = this.canvas.width, ch = this.canvas.height, ctx = this.context;
    if (!cw || !ch) return;   // pane not laid out yet; resizeCanvas will repaint
    ctx.clearRect(0, 0, cw, ch);
    // Assigning canvas.width/height (_syncCanvasSize, on every real resize)
    // resets all context state back to its defaults, imageSmoothingEnabled
    // included — so this must be reasserted on every draw, not just once.
    ctx.imageSmoothingEnabled = this._imageSmoothingEnabled;
    const rotation = this.rotation || 0;
    const swapAxes = rotation === 90 || rotation === 270;
    const displayW = swapAxes ? bitmap.height : bitmap.width;
    const displayH = swapAxes ? bitmap.width : bitmap.height;
    const pixelAspectRatio = this._applyPixelAspectRatio ? (this.pixelAspectRatio || 1) : 1;
    const sourceAspect = displayW * pixelAspectRatio / displayH, paneAspect = cw / ch;
    let drawWidth, drawHeight;
    if (paneAspect > sourceAspect) { drawHeight = ch; drawWidth = ch * sourceAspect; }
    else { drawWidth = cw; drawHeight = cw / sourceAspect; }
    ctx.save();
    ctx.translate(cw / 2, ch / 2);
    if (rotation) ctx.rotate(rotation * Math.PI / 180);
    // Inside the rotated frame the bitmap's own axes apply, so its draw box
    // is the display box with width/height swapped back when rotated 90/270.
    const bitmapDrawW = swapAxes ? drawHeight : drawWidth;
    const bitmapDrawH = swapAxes ? drawWidth : drawHeight;
    ctx.drawImage(bitmap, -bitmapDrawW / 2, -bitmapDrawH / 2, bitmapDrawW, bitmapDrawH);
    ctx.restore();
  }

  // Release the decoder and all cached bitmaps. Call when done with the
  // engine (e.g. closing the dialog that hosts it) — decoders are a limited
  // browser resource, so discarded engines must not wait for garbage
  // collection. The engine remains usable: load() creates a fresh decoder.
  destroy() { this._teardown(); }

  _teardown() {
    this.ready = false;
    this.playing = false;
    this.failed = false;
    this._waitingForIndex = false;
    // Rebuffering conclusions are per-clip: a new load may be a different
    // resolution/codec the machine decodes at a different rate.
    this._rebuffering = false;
    this._droppingFrames = false;
    this._decodeStallStreak = 0;
    this._lastDecodeShortfall = 0;
    // Stop listening to the index before letting go of it: the same index can be
    // handed on to another engine (createBestEngine falls back to the <video>
    // element after a WebCodecs load failure), and a torn-down engine must not
    // still be reacting to it.
    if (this._indexListeners) {
      const { index, onExtended, onSettled } = this._indexListeners;
      index.removeEventListener('extended', onExtended);
      index.removeEventListener('complete', onSettled);
      index.removeEventListener('truncated', onSettled);
      this._indexListeners = null;
    }
    if (this._videoDecoder) {
      try { this._videoDecoder.close(); } catch (e) { /* already closed */ }
      this._videoDecoder = null;
    }
    // Swap in a fresh cache map so any createImageBitmap still resolving from
    // the old session (see _absorb's cacheRef check) closes its bitmap instead
    // of populating the new clip's cache.
    for (const bitmap of this._cache.values()) bitmap.close();
    this._cache = new Map();
    this._pending.clear();
    this._driving = false;
    this._runKeyframe = -1;
    this._fedThrough = -1;
    this._drained = false;
    this._restartTarget = -1;
    this._restartCount = 0;
    this._stalledFrame = -1;
    this._sourceReadFailures = 0;
    this._byteBuffer = null;
    this._byteBufferStart = 0;
    this._previousByteBuffer = null;
    this._previousByteBufferStart = 0;
    this._prefetches = [];
    this._loopOriginPrefetch = null;
    // _prefetchDepth is kept: it describes the link, not the clip.
    this._landing = true;
    this._playheadAfterTick = -1;
    this._frameAfterTick = -1;
    this._playheadMovedAt = 0;
    this._lastBitmap = null;
    this._shownFrame = -1;
    this._seekOrigin = -1;
    this._hideError();
  }

  // Error display is the host page's job (it owns the DOM and any i18n):
  // detail.message is the human-readable reason, or null to clear a
  // previously shown error.
  _showError(message) {
    this.dispatchEvent(new CustomEvent('errormessage', { detail: { message } }));
  }
  _hideError() {
    this.dispatchEvent(new CustomEvent('errormessage', { detail: { message: null } }));
  }
}

// ==================================================================
// NativeVideoEngine — a <video> element behind the same surface as VideoEngine.
//
// Observational, not authoritative: the browser decides which frame is on
// screen and we find out afterwards. Two things make that good enough to
// annotate against.
//
// 1. The presented-frame clock. requestVideoFrameCallback hands us, for each
//    frame as it is presented, that frame's exact presentation timestamp
//    (`mediaTime`) and the wall-clock moment it appeared. video.currentTime is
//    unusable for frame mapping twice over: it keeps advancing through decoder
//    stalls (e.g. the restart when a looping clip wraps to 0) while the
//    displayed frame is frozen, which lets a synchronized overlay run away from
//    the pixels; and on iOS WebKit it only refreshes at coarse uneven
//    intervals, which makes between-frame motion jerky. So we extrapolate a
//    smooth playhead from the last presented frame using performance.now()
//    (which advances perfectly evenly), and clamp it to the hold interval of
//    the frame actually on screen — a no-op in steady playback, and during a
//    stall it pins the overlay to the visible frame, so motion degrades to
//    whole-frame steps but stays in sync with the equally stuttering video.
//
// 2. The container index, which is mandatory. `mediaTime` is an exact timestamp,
//    but turning a timestamp into a frame *index* needs the table of every
//    frame's PTS, which a <video> element never exposes. Given a ContainerIndex
//    we binary-search it and the index is exact on variable-frame-rate clips —
//    MP4 and WebM alike, which is the whole reason both are indexed. This engine
//    has no inexact mode to fall back to: load() requires both an index (built
//    here if the caller did not supply one) and the presented-frame clock, and
//    refuses the clip otherwise rather than report guessed frame numbers.
// ==================================================================
// How long the <video> element may go with no sign of progress — no bytes
// arriving, no frame, no error — before load() gives up on it (see
// _loadElement, which rearms this on every 'progress' event, so a slow download
// is never cut off by it).
const LOAD_STALL_MILLISECONDS = 10000;

// Shared by both ways the native engine learns that a local file has gone.
const SOURCE_FILE_UNREADABLE_MESSAGE = 'This video\'s file can no longer be read. '
  + 'It was probably moved, renamed, or deleted after it was opened; open it '
  + 'again to keep playing.';

class NativeVideoEngine extends EventTarget {
  constructor(videoElement) {
    super();
    this.video = videoElement;
    this.ready = false;
    this.numFrames = 0;
    this.rotation = 0;
    // Latched true if the runtime watcher later catches the index disagreeing
    // with the frames the element presents during playback (see
    // _checkPresentedFrame). Mirrors VideoEngine.failed: the API stays functional
    // but frameIndexIsExact goes false and a fatal errormessage fires.
    this.failed = false;

    this._index = null;
    // Seconds to add to a container-index time to get a time on the element's
    // own timeline. Nonzero when the container carries an edit list or a
    // nonzero start time; calibrated at load (see _calibrateTimeOffset).
    this._timeOffset = 0;
    this._indexStrikes = 0;        // consecutive presented frames that missed the table

    this._loop = true;
    // Firefox's element loop is unusable here: after it wraps, the presented
    // frame's mediaTime keeps counting up from where the last pass ended instead
    // of starting over, by a period that can be neither the element's duration
    // nor the index's (it runs to the end of the longest track, so a clip whose
    // audio outlasts its video by 20 ms loops 20 ms late). Frame numbers read
    // from that clock are wrong, and the disagreement watcher fails the engine
    // a few frames into every second pass. So on Firefox the element never
    // loops itself: every wrap is a seek of ours (see the 'ended' listener),
    // after which mediaTime is back on the index's timeline.
    this._wrapsBySeeking = detectBrowserEngine() === 'gecko';
    // The optional loop region (see the loopStartFrame/loopEndFrame accessors).
    // While one is set the element's own loop is off and both wraps — the
    // region's end and the clip's end — are ours to fire.
    this._loopStartFrame = null;
    this._loopEndFrame = null;
    this._rate = 1;                // reapplied after each load (src reset clears it)
    this._objectUrl = null;
    this._sourceFile = null;       // the File/Blob being played, when it is one

    // The presented-frame clock: the exact PTS of the frame currently on screen
    // and the wall-clock moment it was presented. Both stay null/0 until the
    // first frame presents. requestVideoFrameCallback is required (load() refuses
    // without it), so unlike VideoEngine there is no clockless mode here.
    this._presentedMediaTime = null;
    this._presentedAt = 0;
    this._presentWaiters = [];

    videoElement.muted = true;
    videoElement.playsInline = true;   // iOS: play inline, no auto-fullscreen
    videoElement.addEventListener('dblclick', (e) => e.preventDefault());

    // Reset the runtime index-vs-reality strike counter the instant a seek
    // begins: post-seek presented frames are not evidence against the table (see
    // _checkPresentedFrame). Registered once on the element so it cannot pile up
    // across load()s.
    videoElement.addEventListener('seeking', () => { this._indexStrikes = 0; });

    // When the element's native loop is off while looping (_syncNativeLoop),
    // reaching the clip's end is ours to handle: on Firefox always, elsewhere in
    // the seeked-past-the-region case. Wrap to the region's start, the one
    // place every wrap goes (frame 0 when there is no region).
    videoElement.addEventListener('ended', () => {
      if (!this._loop || this.video.loop) return;
      this.seekToFrame(this._loopStartFrame ?? 0);
      const promise = this.video.play();
      if (promise) promise.catch(() => {});
    });

    // An element error AFTER load: the browser has given up on the clip partway
    // through. Registered once here, like the listeners above; errors during
    // load are _loadElement's to report and arrive while `ready` is still false.
    videoElement.addEventListener('error', () => this._elementFailed());
    // A local file moved, renamed, or deleted while it plays does NOT reliably
    // produce that error: Chromium sometimes gives up and fires it, and
    // sometimes just parks the element at HAVE_METADATA for good, which is a
    // silent freeze. So whenever the element goes looking for data it does not
    // have, ask the file directly whether it can still be read (see
    // _checkSourceReadable). A URL source has no such cheap question to ask, and
    // for it a wait is ordinary buffering.
    for (const type of ['waiting', 'stalled', 'seeking', 'error']) {
      videoElement.addEventListener(type, () => this._checkSourceReadable());
    }

    this.hasPresentedFrameClock = 'requestVideoFrameCallback' in videoElement;
    this._clockStopped = false;
    if (this.hasPresentedFrameClock) {
      this._onPresentedFrame = this._onPresentedFrame.bind(this);
      videoElement.requestVideoFrameCallback(this._onPresentedFrame);
    }
  }

  // The presented-frame callback re-registers itself, so it would outlive a
  // destroyed engine and keep a reference to it alive. There is no way to cancel
  // a pending requestVideoFrameCallback, so destroy() sets this and the callback
  // declines to re-register; load() starts it up again if it had stopped.
  _startPresentedFrameClock() {
    if (!this.hasPresentedFrameClock || !this._clockStopped) return;
    this._clockStopped = false;
    this.video.requestVideoFrameCallback(this._onPresentedFrame);
  }

  get displayElement() { return this.video; }
  get paused() { return this.video.paused; }
  // Parity with VideoEngine.rebuffering, so a host can bind one buffering
  // spinner to either tier. The <video> element owns its own clock here, so this
  // only OBSERVES that it wants to play but has stalled for data — it is not a
  // clock this engine holds, and there is no rebufferSeconds to tune (the
  // browser decides when it has buffered enough). HAVE_FUTURE_DATA is the
  // readyState below which the element cannot advance to the next frame.
  get rebuffering() {
    return !this.video.paused && !this.video.ended
      && this.video.readyState < this.video.HAVE_FUTURE_DATA;
  }
  play() { const p = this.video.play(); if (p) p.catch(() => {}); }
  pause() { this.video.pause(); }
  get playbackRate() { return this.video.playbackRate; }
  set playbackRate(rate) { this._rate = rate; this.video.playbackRate = rate; }
  get loop() { return this._loop; }
  set loop(value) { this._loop = value; this._syncNativeLoop(); }

  // The loop region — same contract as VideoEngine.loopStartFrame/loopEndFrame:
  // inclusive frame bounds that looping playback repeats in place of the whole
  // clip, inert while `loop` is false, and no constraint on seeking.
  get loopStartFrame() { return this._loopStartFrame; }
  set loopStartFrame(n) {
    this._loopStartFrame = n == null ? null : Math.max(0, n | 0);
    this._syncNativeLoop();
  }
  get loopEndFrame() { return this._loopEndFrame; }
  set loopEndFrame(n) {
    this._loopEndFrame = n == null ? null : Math.max(0, n | 0);
    this._syncNativeLoop();
  }

  get _hasLoopRegion() {
    return this._loopStartFrame != null || this._loopEndFrame != null;
  }

  // The element can only loop the whole clip, so a loop region means taking its
  // native loop away and firing both wraps ourselves — the region's end from the
  // presented-frame clock, the clip's end from the 'ended' listener. Firefox
  // never gets the native loop (see _wrapsBySeeking).
  _syncNativeLoop() {
    this.video.loop = this._loop && !this._hasLoopRegion && !this._wrapsBySeeking;
  }

  // The composition time a wrap fires at: the start of the frame after the
  // region's last, or the clip's end when the region runs to it. Mirrors
  // VideoEngine._loopWrapTime.
  get _loopWrapTime() {
    const frameCount = this._index ? this._index.numFrames : 0;
    if (this._loopEndFrame != null && this._index
        && this._loopEndFrame < frameCount - 1) {
      return this._index.presentationTimes[this._loopEndFrame + 1];
    }
    return this.duration;
  }

  // Upright stored-pixel dimensions — the same meaning VideoEngine's
  // videoWidth/videoHeight carry. Read from the index first: the element's own
  // videoWidth/videoHeight already account for rotation, but ALSO for an
  // anamorphic clip's pixel shape (a 1472-wide clip of 0.54-wide pixels reports
  // 801), which would make the same file's coordinates depend on the tier that
  // happened to play it. The element is only the fallback for a load without
  // an index.
  get videoWidth() {
    return (this._index ? this._index.videoWidth : 0) || this.video.videoWidth;
  }
  get videoHeight() {
    return (this._index ? this._index.videoHeight : 0) || this.video.videoHeight;
  }

  // Width ÷ height of one upright stored pixel (1 unless the clip is
  // anamorphic). The element already shows the clip at this shape.
  get pixelAspectRatio() {
    return (this._index && this._index.pixelAspectRatio) || 1;
  }

  get duration() {
    // The index's duration is the sum of the real frame durations, which is
    // what VideoEngine reports; fall back to the element's own.
    if (this._index) return this._index.duration;
    return this.video.duration || 0;
  }

  // The clip's length as the container declares it, 0 where it declares none —
  // same meaning as VideoEngine.expectedDuration, so a host can read it off
  // either engine without asking which one it got. This path only ever holds a
  // finished index, so it equals `duration` for every clip that declares one;
  // it is here for that symmetry, not because the two can differ.
  get expectedDuration() { return this._index ? this._index.expectedDuration : 0; }

  // Normalized to the content timeline (display frame 0 at t = 0), so that
  // currentTime, duration, frameAtTime and seekToFrame mean exactly what they
  // mean on VideoEngine and a host can swap one engine for the other blindly.
  get currentTime() { return this.video.currentTime - this._timeOffset; }
  set currentTime(t) {
    const clamped = Math.max(0, Math.min(this.duration, t));
    this.video.currentTime = clamped + this._timeOffset;
  }

  // Composition time of display frame 0 — nonzero when a leading empty edit puts
  // a void ahead of the media (see VideoEngine._firstPresentedTime).
  get _firstPresentedTime() {
    return this._index && this._index.numFrames > 0 ? this._index.presentationTimes[0] : 0;
  }

  // The element's clock is before the first frame's presentation time: the
  // leading void of an empty edit, where there is no frame. currentFrame reports
  // -1 here, distinct from frame 0. Unlike VideoEngine this tier cannot clear the
  // picture — the <video> element renders the void black on its own and fires no
  // requestVideoFrameCallback in it, so this is read from the element clock, not
  // from a presented frame. seekToFrame(0) lands on frame 0's midpoint, safely
  // past _firstPresentedTime, so frame 0 is never mistaken for the void.
  get _inVoid() { return this.currentTime < this._firstPresentedTime; }

  // What this engine got, for dev labels and host-side diagnostics. Always the
  // exact pairing now — the only native tier that exists.
  get tier() {
    return 'native (container index, presented clock)';
  }
  // Same contract as VideoEngine.codecString. Null when the index carries no
  // decoder configuration (Ogg's does not, nor a Matroska track whose codec we
  // could not configure).
  get codecString() {
    return (this._index && this._index.decoderConfig)
      ? this._index.decoderConfig.codec : null;
  }
  // The span the frames actually occupy, in seconds. index.duration is the whole
  // composition timeline, which a leading empty edit stretches by its gap (a value
  // frame 0's presentation time carries); the frames sit only in the part after
  // it. Rate and per-frame-scale derivations divide by this, not the full
  // duration, so three seconds of leading black ahead of one second of 30 fps
  // video still reads as 30 fps rather than 7.5. Zero for no frames.
  _presentedSpan() {
    if (!this._index || !this._index.numFrames) return 0;
    return this._index.duration - this._index.presentationTimes[0];
  }

  // Informational only, never a mapping input: the clip's average frame rate,
  // derived from the index (frames over the span they occupy). A host may show it;
  // frame indices come from the index's real per-frame timestamps, not from this.
  // Zero when the index is unavailable or reports no span.
  get framesPerSecond() {
    const span = this._presentedSpan();
    return span > 0 ? this._index.numFrames / span : 0;
  }

  // Average frame duration in seconds, for slack/tolerance computations that need
  // a per-frame scale. Derived from the index and guarded against a zero frame
  // count so tolerances never blow up to Infinity.
  _averageFrameDuration() {
    const span = this._presentedSpan();
    return span > 0 ? span / this._index.numFrames : 0;
  }

  // The permanent invariant guard. True for every engine createBestEngine hands
  // back — it never returns an unindexed native engine. Goes false only if the
  // runtime watcher later catches the index disagreeing with the frames the
  // element actually presents during playback (see _checkPresentedFrame), which
  // also latches `failed` and fires a fatal errormessage.
  get frameIndexIsExact() { return this._index !== null && !this.failed; }

  frameAtTime(t) {
    return this._index.frameAtTime(t);
  }

  // Frame index + fraction, for a time on the *element's* timeline.
  _frameFloatAtVideoTime(videoSeconds) {
    return this._index.frameFloatAtTime(videoSeconds - this._timeOffset);
  }

  // The frame on screen, from its own presentation timestamp. Null until one has
  // been presented. Integer and exact, read from the container index.
  _presentedFrame() {
    if (this._presentedMediaTime === null) return null;
    const t = this._presentedMediaTime - this._timeOffset;
    return this._index.frameOfPresentedTime(t);
  }

  get currentFrameFloat() {
    // No frame in the leading void — report -1, the same sentinel VideoEngine
    // uses, rather than clamping up to frame 0 as the arithmetic below would.
    if (this._inVoid) return -1;
    // While paused, currentTime is exact and authoritative — a sub-frame seek
    // must land where it aimed. While playing, extrapolate from the last
    // presented frame instead (see the class comment).
    const smoothVideoTime = (this._presentedMediaTime === null || this.video.paused)
      ? this.video.currentTime
      : this._presentedMediaTime
        + (performance.now() - this._presentedAt) / 1000 * this.video.playbackRate;

    let frameFloat = this._frameFloatAtVideoTime(smoothVideoTime);

    const presented = this._presentedFrame();
    if (presented !== null) {
      // Clamp to the hold interval [P, P+1] of the frame actually on screen, so
      // the reported playhead can never run past the pixels — nor lag behind
      // them, which is what rescues the last frame of a clip: the element clamps
      // a seek there to its own duration, which can land a rounding error below
      // the frame's start, and only the presented frame says which frame that
      // really is.
      frameFloat = Math.max(presented, Math.min(presented + 1, frameFloat));
    }
    return Math.max(0, Math.min(Math.max(0, this.numFrames - 1), frameFloat));
  }

  get currentFrame() { return Math.floor(this.currentFrameFloat); }

  // The frame actually painted onto the element right now. Unlike VideoEngine
  // this engine's own `currentFrame` is already clamped to what has been
  // presented (see the class comment), so this is mostly `_presentedFrame()`
  // by another name — exposed under a shared name with `VideoEngine.presentedFrame`
  // so a host can tell "has my seek landed on screen yet" without branching on
  // `tier`. -1 (matching VideoEngine's sentinel), not null, until a first
  // frame has presented.
  get presentedFrame() { return this._presentedFrame() ?? -1; }

  seekToFrame(n) {
    n = Math.max(0, Math.min(Math.max(0, this.numFrames - 1), n | 0));
    // Seek to the midpoint of the frame's display interval, not its start: the
    // start sits exactly on the boundary the browser rounds at, so aiming there
    // can land on frame n-1. The interval is the frame's real one, from the index.
    const midpoint = this._index.midpointOfFrame(n) + this._timeOffset;
    this.video.currentTime = midpoint;
  }

  // Best effort: seek to frame n and wait until it is the frame on screen.
  // Unlike VideoEngine.ensureFrame there is no decoded bitmap to hand back —
  // a <video> element cannot give you a frame you can name — so this only
  // guarantees the element has settled on it.
  async ensureFrame(frameIndex) {
    this.seekToFrame(frameIndex);
    const startedAt = performance.now();
    while (this.currentFrame !== frameIndex) {
      await new Promise((resolve) => setTimeout(resolve, 8));
      if (performance.now() - startedAt > 5000) throw new Error('seek timed out');
    }
  }

  // options.index: a ContainerIndex already built for this source (createBestEngine
  // builds one up front and hands the same one to whichever engine plays, so the
  // container is never parsed twice). Omit it and the engine builds its own. The
  // index is mandatory: this engine has no inexact mode without it. The import of
  // ContainerIndex is safe because the shipped bundle orders container-index
  // before this file (mirroring VideoEngine.load).
  async load(source, options = {}) {
    this._teardown();
    this._startPresentedFrameClock();   // in case a previous destroy() stopped it
    // Enforce item 1b's invariant at the engine level too, since a host can
    // construct a NativeVideoEngine directly rather than through createBestEngine.
    // Without requestVideoFrameCallback there is no exact presented-frame clock to
    // tell us which frame is on screen, and this engine no longer has any inexact
    // mapping to fall back to — so refuse rather than play inexactly.
    if (!this.hasPresentedFrameClock) {
      throw new UnplayableClipError(
        'NativeVideoEngine: this browser lacks requestVideoFrameCallback, '
        + 'so there is no exact presented-frame clock and no inexact mode to fall back '
        + 'to. Use a current browser (Safari 15.4+, Firefox 132+, or any recent '
        + 'Chromium).', { reason: 'no-presented-frame-clock' });
    }
    try {
      this._index = options.index || await ContainerIndex.fromSource(source);
      // A <video> element plays the whole clip whether or not we have finished
      // reading the container, so an index still growing underneath it would be
      // asked, within seconds, which frame is on screen for a part of the clip it
      // has not certified. The WebCodecs engine can hold the playhead at the last
      // indexed frame because it owns the clock; this one cannot. So refuse a
      // partial index here rather than answer for frames it has not read.
      if (this._index.completionState === 'growing') {
        throw new Error('NativeVideoEngine: this index is still being built, and a '
          + '<video> element plays past whatever has been indexed so far — it '
          + 'cannot be held at the last certified frame the way the WebCodecs '
          + 'engine can. Wait for the index to finish before loading it here.');
      }
      this.numFrames = this._index.numFrames;
      this.rotation = this._index.rotation;

      // Gecko does not honor a trimming edit list: it presents the untrimmed
      // frames while reporting the trimmed duration, so the element shows frame
      // k where the table (and every other browser) shows frame k + trim. That
      // is a whole-frame shift, which no residual or duration check can see —
      // the shifted timestamps still land exactly on table entries — so it must
      // be refused up front, the same way the WebKit reachability guard below
      // refuses that browser's inconsistent trimmed timeline. The WebCodecs path
      // decodes the trim itself and plays it frame-exact on Firefox, so the auto
      // ladder still plays these clips there; only the native fallback refuses.
      if (this._index.trimmedByEditList && detectBrowserEngine() === 'gecko') {
        throw new UnplayableClipError('NativeVideoEngine: this browser (Gecko) presents a clip '
          + 'with a trimming edit list untrimmed, shifting every frame relative to '
          + 'the container\'s presentation window, so exact frame numbers are '
          + 'impossible on the native path. The clip is refused here rather than '
          + 'mislabeled; the WebCodecs path plays the trim frame-exact.',
          { reason: 'timeline-unmappable' });
      }

      await this._loadElement(source);

      // The container's frame table must describe the same content the element
      // presents; a trimming edit list makes it describe frames the element never
      // shows, which would shift every reported index. Refuse if so — but only
      // after the element's duration has settled (see the race handling inside).
      if (!(await this._indexDescribesElement())) {
        throw new UnplayableClipError('NativeVideoEngine: the container\'s frame table does not '
          + 'describe what this element presents — the element\'s duration is '
          + 'shorter, the signature of a trimming edit list that cuts frames the '
          + 'decoder still needs but never shows. Reporting frame numbers from the '
          + 'table would shift every index, so the clip is refused rather than '
          + 'played with wrong frame numbers.', { reason: 'timeline-unmappable' });
      }

      await this._calibrateTimeOffset();
      // WebKit runs currentTime on the MEDIA timeline for a trimming edit list (so
      // the calibrated offset is the trim) but reports the shorter EDITED duration,
      // which leaves the late frames past the end and unreachable — a seek to them
      // clamps. Trusting the index then would report exact frame numbers for frames
      // the element can never show, so refuse rather than be confidently wrong.
      // (Chromium keeps currentTime and duration on the same timeline, so this
      // never fires there and its trimmed clips play fine.)
      if (!this._calibratedTimelineReachable()) {
        throw new UnplayableClipError('NativeVideoEngine: the calibrated container timeline runs '
          + 'past what this element will seek to (an edit-list clip whose currentTime '
          + 'and duration disagree, seen on WebKit), so its late frames are '
          + 'unreachable. The clip is refused rather than played with frame numbers '
          + 'the element cannot reach.', { reason: 'timeline-unmappable' });
      }

      this.ready = true;
      this.dispatchEvent(new Event('loaded'));
    } catch (err) {
      console.error('NativeVideoEngine.load failed:', err);
      this._showError(err && err.message ? err.message : String(err));
      throw err;
    }
  }

  // Hand the clip to the element and wait for its first frame ('loadeddata'), an
  // error, or a stall.
  //
  // The stall case is not theoretical and is not covered by 'error': a browser
  // that can DEMUX a container but cannot DECODE what is inside it parses the
  // metadata, reports no error at all, and simply never produces a frame. (WebKit
  // does exactly this with AV1 in WebM: readyState stops at HAVE_METADATA,
  // networkState goes idle with every byte already in hand, and nothing further
  // ever happens.) With no deadline that is an unbounded await inside load() —
  // the host's spinner spins forever, with no error to show and no fallback to
  // take. So the wait is bounded, and the bound is on a LACK OF PROGRESS rather
  // than on wall-clock time: a media element fires 'progress' while bytes are
  // arriving, so a genuinely slow download keeps rearming the deadline and is
  // never cut off, while an element that has gone quiet without a frame is
  // refused with an error naming the likely cause.
  _loadElement(source) {
    this._sourceFile = (typeof source === 'string') ? null : source;
    const url = (typeof source === 'string')
      ? source : (this._objectUrl = URL.createObjectURL(source));
    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => {
        clearTimeout(timer);
        this.video.removeEventListener('loadeddata', onLoaded);
        this.video.removeEventListener('error', onError);
        this.video.removeEventListener('progress', onProgress);
      };
      const onLoaded = () => {
        cleanup();
        // Reassigning src resets playbackRate/loop to defaults; reapply.
        this.video.playbackRate = this._rate;
        this._syncNativeLoop();
        resolve();
      };
      // The element's own error, kept rather than discarded. It is not worth
      // showing a user — Chromium's is a pipeline status string, Gecko's is
      // frequently empty, and neither is comparable with the other — but it is
      // exactly what someone reading a bug report wants, so it rides along as a
      // diagnostic field while createBestEngine composes the message a person
      // actually reads out of what the ENGINE knows.
      //
      // The reason is the CONSERVATIVE one. An element error says the clip did
      // not load; it does not say why, and the two candidates want opposite
      // advice. An undecodable codec and a file with its frame bytes truncated
      // away both land here, on the same MediaError code — so claiming the codec
      // here would tell someone holding a damaged H.264 file to re-encode it to
      // H.264. createBestEngine upgrades this to 'codec-not-decodable' only when
      // it has positive evidence, which is a decoder support check saying no.
      const onError = () => {
        const mediaError = this.video.error;
        cleanup();
        reject(new UnplayableClipError('native <video> load failed', {
          reason: 'decode-failed',
          codec: this.codecString || undefined,
          nativeErrorCode: mediaError ? mediaError.code : undefined,
          nativeErrorMessage: (mediaError && mediaError.message) || undefined,
        }));
      };
      const onStalled = () => {
        const readyState = this.video.readyState;
        cleanup();
        reject(new UnplayableClipError(
          'NativeVideoEngine: this browser loaded the clip\'s metadata '
          + `but never presented a frame (readyState ${readyState}), and reported no `
          + 'error — the signature of a container it can demux carrying a codec it '
          + 'cannot decode. The clip is refused rather than left loading forever.', {
            reason: 'codec-not-decodable',
            codec: this.codecString || undefined,
            nativeErrorCode: undefined,   // the element reported none; that is the tell
          }));
      };
      const armStallTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(onStalled, LOAD_STALL_MILLISECONDS);
      };
      const onProgress = () => armStallTimer();   // bytes arriving: keep waiting
      this.video.addEventListener('loadeddata', onLoaded);
      this.video.addEventListener('error', onError);
      this.video.addEventListener('progress', onProgress);
      armStallTimer();
      this.video.src = url;
      this.video.load();
    });
  }

  // Does the sample table describe the same content the element will present?
  //
  // The calibration below anchors on "the first frame the element presents is
  // display frame 0 of the table". An edit list that trims into the middle of a
  // GOP breaks that: the samples before the trim point stay in the table (the
  // decoder needs them) but are never presented, so the first presented frame
  // is really frame k, and every index we report would be shifted by k. A
  // whole-frame shift is invisible to _checkPresentedFrame — a table shifted by
  // whole frames still has every mediaTime landing exactly on an entry — so it
  // has to be caught here or not at all.
  //
  // Durations are the tell. A shifting edit list (the common one: it
  // compensates for the composition offset B-frames introduce) leaves the
  // presented duration equal to the table's. A trimming one makes the element's
  // duration shorter by everything it cut, which is at least a GOP. Anything
  // beyond a couple of frames of container rounding, we do not trust the table.
  //
  // A LEADING EMPTY EDIT is the exception the two-sided comparison below exists
  // for. It shifts every presentation time (and so index.duration) later by the
  // gap, which frame 0's time now carries (presentationTimes[0]). Browsers
  // disagree on whether a <video> element's duration counts that leading black:
  // Chromium does, and so does any clip with another track (audio) spanning the
  // gap, but Firefox on a video-only clip reports just the media, gap excluded.
  // Both are the same 30 frames correctly numbered, so accept the element
  // matching EITHER the full table span or the span minus the leading gap. A
  // trimming list makes the element shorter than even the gap-less span, so it
  // still fails — which is the whole-frame shift this guard exists to catch.
  //
  // Async, and it rides out a known Chromium race before believing a
  // disagreement: right after 'loadeddata', video.duration for an edit-list clip
  // is transiently the (shorter) MEDIA duration and only later updates to the
  // longer edit-list-extended value (see the long note in
  // test/frame-index-test.mjs around MAX_ATTEMPTS). Under the old design this
  // race caused an occasional silent drop to the declared rate; now that a
  // disagreement is fatal, believing the transient would instead spuriously
  // REFUSE a perfectly good clip, which is unacceptable. So on an initial
  // disagreement we wait for the element's duration to settle and re-check,
  // throwing only if it still disagrees.
  async _indexDescribesElement() {
    const agrees = () => {
      const elementDuration = this.video.duration;
      if (!isFinite(elementDuration) || elementDuration <= 0) return true;
      const slack = 2 * this._averageFrameDuration();
      // The leading gap frame 0's time carries: 0 for a clip without an empty
      // edit, so the two comparisons collapse to one and nothing changes there.
      const leadingGap = this._index.numFrames ? this._index.presentationTimes[0] : 0;
      return Math.abs(this._index.duration - elementDuration) <= slack
        || Math.abs((this._index.duration - leadingGap) - elementDuration) <= slack;
    };
    if (agrees()) return true;
    await this._waitForDurationToSettle(700);
    if (agrees()) return true;
    console.warn('NativeVideoEngine: the container\'s frame table spans '
      + `${this._index.duration.toFixed(3)}s but the element presents `
      + `${(this.video.duration || 0).toFixed(3)}s even after its duration `
      + 'settled, so the table describes frames the element never shows (a '
      + 'trimming edit list?).');
    return false;
  }

  // Wait until the element's reported duration stops changing, up to a timeout.
  // Resolves on the first 'durationchange' after now, or when a short poll sees
  // the value change, or on timeout — whichever comes first. Used only to ride
  // out the Chromium edit-list duration race above before judging agreement.
  _waitForDurationToSettle(timeoutMilliseconds) {
    return new Promise((resolve) => {
      const startDuration = this.video.duration;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.video.removeEventListener('durationchange', onChange);
        clearInterval(poll);
        clearTimeout(timer);
        resolve();
      };
      const onChange = () => finish();
      const poll = setInterval(() => {
        if (this.video.duration !== startDuration) finish();
      }, 50);
      const timer = setTimeout(finish, timeoutMilliseconds);
      this.video.addEventListener('durationchange', onChange);
    });
  }

  // Does the calibrated timeline stay within the range the element will seek to?
  //
  // Calibration anchors the first presented frame; this checks the far end. The
  // last frame's presentation time, shifted by the offset, must be a currentTime
  // the element can actually reach — i.e. within its duration. It usually is (the
  // offset is zero or the duration accommodates it), but a trimming edit list on
  // WebKit breaks the assumption: WebKit puts currentTime on the media timeline
  // (nonzero offset) yet reports the shorter edited duration, so the tail frames
  // sit past the end and clamp. A generous slack keeps the ordinary last-frame
  // rounding (which the presented-frame clamp already rescues) from tripping it.
  _calibratedTimelineReachable() {
    const elementDuration = this.video.duration;
    if (!isFinite(elementDuration) || elementDuration <= 0) return true;
    const n = this._index.numFrames;
    if (!n) return true;
    const lastFrameStart = this._index.presentationTimes[n - 1];
    const slack = 1.5 * this._averageFrameDuration();
    return this._timeOffset + lastFrameStart <= elementDuration + slack;
  }

  // Find the constant offset between the container index's timeline and the
  // element's own.
  //
  // The first frame the element presents after load is display frame 0, and
  // requestVideoFrameCallback reports its exact PTS on the element's timeline.
  // Our table puts frame 0 at t = 0 by construction, so that reported PTS *is*
  // the offset (it is nonzero when the container carries an edit list or a
  // nonzero start time). Anchoring on a frame whose identity we already know is
  // what makes this immune to whole-frame errors — a residual check alone
  // cannot catch those, because a table shifted by exactly one frame still has
  // every mediaTime landing precisely on an entry.
  async _calibrateTimeOffset() {
    const mediaTime = await this._nextPresentedMediaTime(2000);
    if (mediaTime === null) {
      // The presented-frame clock exists (load() refuses without it) but no frame
      // presented within the timeout — a transient, not a missing feature: an
      // autoplay-blocked or not-yet-painting element. The timelines coincide for
      // ordinary clips, so assume a zero offset, but say so, because an edit list
      // would then silently shift every frame number.
      console.warn('NativeVideoEngine: no presented frame within the calibration '
        + 'timeout; assuming the container timeline matches the element\'s. If this '
        + 'clip carries an edit list, frame numbers may be shifted until a frame '
        + 'presents.');
      this._timeOffset = 0;
      return;
    }
    this._timeOffset = mediaTime - this._index.presentationTimes[0];
  }

  // Resolves with the mediaTime of the next presented frame, or null if the
  // clock is unavailable or nothing presents within timeoutMilliseconds.
  _nextPresentedMediaTime(timeoutMilliseconds) {
    if (!this.hasPresentedFrameClock) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), timeoutMilliseconds);
      this._presentWaiters.push(finish);
    });
  }

  _onPresentedFrame(now, metadata) {
    if (this._clockStopped) return;   // destroyed; stop the self-perpetuating loop
    const previousMediaTime = this._presentedMediaTime;
    this._presentedMediaTime = metadata.mediaTime;
    this._presentedAt = now;

    this._checkPresentedFrame();
    this._applyLoopRegion(previousMediaTime);

    const waiters = this._presentWaiters;
    this._presentWaiters = [];
    for (const resolve of waiters) resolve(metadata.mediaTime);

    this.video.requestVideoFrameCallback(this._onPresentedFrame);
  }

  // Fire the loop region's wrap off the presented-frame clock, which reports the
  // exact PTS of each frame as it goes on screen — so the wrap lands on a real
  // presented frame rather than on a polled, rounded element clock.
  //
  // Only a playhead that reached the region's end by playing forward wraps (the
  // previous presented frame was still inside it). One that is already past the
  // region — a host seeked out of it — plays on to the clip's end, where the
  // 'ended' listener wraps it back to the region's start. Same rule as
  // VideoEngine's clock; the two engines stay swappable.
  _applyLoopRegion(previousMediaTime) {
    if (!this._loop || this._loopEndFrame == null || !this._index) return;
    if (this.video.paused || this.video.seeking) return;
    const wrapAt = this._loopWrapTime;
    if (wrapAt >= this.duration) return;      // ends at the clip's end; 'ended' has it
    if (previousMediaTime == null) return;
    const presented = this._presentedMediaTime - this._timeOffset;
    const previous = previousMediaTime - this._timeOffset;
    if (previous >= wrapAt || presented < wrapAt) return;
    this.seekToFrame(this._loopStartFrame ?? 0);
  }

  // A presented frame's mediaTime IS some frame's exact PTS, so once calibrated
  // it must land essentially on an entry of our table. Persistent misses DURING
  // PLAYBACK mean the table does not describe what the element is actually
  // presenting (a different track, or a container we mis-parsed), and indexing
  // from it would report confidently wrong frame numbers.
  //
  // Only playback frames count. We skip while the element is paused or seeking,
  // and the constructor's 'seeking' listener resets the strike counter, because
  // after a programmatic seek Firefox's requestVideoFrameCallback echoes the seek
  // TARGET rather than the presented frame's true presentation timestamp — so a
  // post-seek readback is not evidence against the table. During real playback
  // mediaTime is exact on every engine, so a sustained miss there is real. (This
  // deliberately replaces the old behavior, where Firefox's post-seek echoes
  // could deterministically knock out the index.)
  //
  // There is no fallback mapping to drop to anymore, so on strike-out we do NOT
  // null the index: we keep it in place so the API stays functional and let the
  // host decide what to do. Instead we latch `failed` (which turns
  // frameIndexIsExact false, mirroring VideoEngine) and fire a fatal errormessage.
  _checkPresentedFrame() {
    if (!this._index || this.failed) return;
    if (this.video.paused || this.video.seeking) return;
    const t = this._presentedMediaTime - this._timeOffset;
    const n = this._index.frameOfPresentedTime(t);
    const residual = Math.abs(t - this._index.presentationTimes[n]);
    const tolerance = 0.25
      * (this._index.frameDurations[n] || this._averageFrameDuration() || 1);
    if (residual <= tolerance) { this._indexStrikes = 0; return; }
    if (++this._indexStrikes < 5) return;   // tolerate a transient straggler
    this.failed = true;
    const message = 'This video\'s container index disagrees with the frames the '
      + 'element is presenting during playback, so its reported frame numbers can '
      + 'no longer be trusted.';
    console.warn('NativeVideoEngine: ' + message);
    this.dispatchEvent(new CustomEvent('errormessage', { detail: {
      message,
      fatal: true,
      inexact: true,
    } }));
  }

  // The element reported an error after the clip loaded. Chromium does this when
  // a local file is moved, renamed, or deleted while it plays (a network error,
  // once its own retries run out); a URL that stops answering does the same.
  // Left alone, the element just sits on its last frame, which looks exactly
  // like a pause. Latch `failed` and fire a fatal errormessage, as VideoEngine
  // does, with sourceUnavailable set when the element could not READ the clip
  // (as opposed to decode it) — rebuilding the engine cannot help that case; the
  // person has to open the file again.
  _elementFailed() {
    if (!this.ready || this.failed) return;
    const mediaError = this.video.error;
    const code = mediaError ? mediaError.code : undefined;
    const sourceUnavailable = code === MediaError.MEDIA_ERR_NETWORK;
    let message;
    if (!sourceUnavailable) {
      message = 'The browser stopped playing this video partway through, so it '
        + 'cannot be played any further.';
    } else if (this._sourceFile) {
      message = SOURCE_FILE_UNREADABLE_MESSAGE;
    } else {
      message = 'This video\'s URL stopped answering requests for its data, so it '
        + 'cannot be played any further.';
    }
    this._failMidPlayback(message, {
      sourceUnavailable,
      nativeErrorCode: code,
      nativeErrorMessage: (mediaError && mediaError.message) || undefined,
    });
  }

  // Can the File being played still be read? One byte answers it: the browser
  // re-checks the file on disk for every read of a File, and a moved, renamed,
  // or deleted one throws (NotFoundError), as does one modified since it was
  // picked (NotReadableError). An in-memory Blob always answers.
  async _checkSourceReadable() {
    const file = this._sourceFile;
    if (!file || !this.ready || this.failed) return;
    try {
      await file.slice(0, 1).arrayBuffer();
    } catch (error) {
      // Reloaded or failed some other way while the read was out.
      if (this._sourceFile !== file || !this.ready || this.failed) return;
      this._failMidPlayback(SOURCE_FILE_UNREADABLE_MESSAGE, {
        sourceUnavailable: true,
        errorName: (error && error.name) || null,
        sourceErrorMessage: (error && error.message) || String(error),
      });
    }
  }

  // Latch `failed` and tell the host, fatally, as VideoEngine does.
  _failMidPlayback(message, fields) {
    this.failed = true;
    console.error('NativeVideoEngine: ' + message);
    this.dispatchEvent(new CustomEvent('errormessage', { detail: {
      message,
      fatal: true,
      ...fields,
      frame: this.currentFrame,
    } }));
  }

  update() {}          // the <video> element advances its own clock
  resizeCanvas() {}    // CSS object-fit handles letterboxing
  setCacheBytes() {}   // no decoded-frame cache here; the browser buffers itself

  // Drop the element's decoded media and stop the presented-frame clock, rather
  // than wait for garbage collection. Like VideoEngine, the engine stays usable:
  // load() restarts both.
  destroy() {
    this._clockStopped = true;
    this._teardown();
    this.video.removeAttribute('src');
    this.video.load();
  }

  _teardown() {
    this.ready = false;
    try { this.video.pause(); } catch (e) { /* not loaded */ }
    if (this._objectUrl) { URL.revokeObjectURL(this._objectUrl); this._objectUrl = null; }
    this._sourceFile = null;
    // The previous clip's clock says nothing about the next one's.
    this._presentedMediaTime = null;
    this._presentedAt = 0;
    for (const resolve of this._presentWaiters) resolve(null);
    this._presentWaiters = [];
    this._index = null;
    this._timeOffset = 0;
    this._indexStrikes = 0;
    this.failed = false;
    this._hideError();
  }

  _showError(message) {
    this.dispatchEvent(new CustomEvent('errormessage', { detail: { message } }));
  }
  _hideError() {
    this.dispatchEvent(new CustomEvent('errormessage', { detail: { message: null } }));
  }
}

// ==================================================================
// createBestEngine — walk the ladder and return a loaded engine.
//
// The container index is built once, up front, and handed to whichever engine
// ends up playing: it is what WebCodecs decodes from, and it is also what gives
// the <video> path exact per-frame timestamps. So it is worth building even when
// WebCodecs is nowhere in sight, and it is never built twice. An index is
// mandatory: a container we cannot index is refused, since this engine reports
// only true frame indices, never inferred ones.
//
//   createBestEngine(source, {canvas, video})  ->  VideoEngine | NativeVideoEngine
//
// The returned engine is loaded and ready. `engine.displayElement` is the one of
// the two elements the host should show; `engine.tier` says what it got, and
// `engine.frameIndexIsExact` whether frame numbers can be trusted absolutely.
// ==================================================================
async function createBestEngine(source, options = {}) {
  const {
    canvas = null,
    video = null,
    // 'auto' (default) tries WebCodecs first; 'native' skips it; 'webcodecs'
    // still falls back if WebCodecs cannot play the clip — there is no point
    // refusing to show a video the browser can play perfectly well.
    prefer = 'auto',
    // Passed through to VideoEngine; ignored by the <video> element, which does
    // its own buffering. See the VideoEngine constructor.
    windowAhead,
    windowBack,
    cacheBytes,
    // Passed through to VideoEngine; the <video> element has no comparable
    // control (the browser resamples its own decoded frames, not us), so this
    // is a no-op on that tier. See the VideoEngine constructor.
    imageSmoothingEnabled,
    // Passed through to VideoEngine: false letterboxes an anamorphic clip at its
    // stored-pixel shape rather than its display shape. The <video> element
    // always shows the display shape, so this is a no-op on that tier; a host
    // drawing that element into a rectangle of its own choosing gets whatever
    // shape it draws it at. See the VideoEngine constructor.
    applyPixelAspectRatio,
    // Passed through to VideoEngine: how far ahead the decode must reach before
    // playback resumes from a buffering hold (seconds; 0 disables the hold). The
    // <video> element buffers on its own clock, so this is a no-op on that tier.
    // See the VideoEngine constructor.
    rebufferSeconds,
    // How long the WebM index is allowed to take. Building it means reading the
    // whole file (Matroska keeps no central sample table), which is quick from
    // disk and as slow as the network from a URL — so it gets a deadline. A clip
    // that blows through it is now REFUSED (the throw below) rather than played
    // with guessed frame numbers; the index cache (added separately) is what
    // softens the repeat-visit cost of a full-file parse. Infinity to let it run
    // as long as it needs; indexMaxBytes refuses outsized files before reading a
    // byte of them. Neither touches the MP4 path, which is a few range reads
    // either way.
    indexTimeoutMilliseconds = 10000,
    indexMaxBytes = Infinity,
    // Called ~once per megabyte while a WebM is being indexed (the one pass long
    // enough to be worth showing), and once more at 100% when it finishes, with
    // a progress report: { bytesRead, totalBytes, fraction, elapsedMs, etaMs,
    // framesFound }. formatProgress() turns one into "Indexing… 42% (~8s left)".
    // An MP4's index is a few range reads however long the clip is, so it emits
    // no ticks — drive a bar's visibility off this promise and let onProgress
    // fill in the WebM case. Ignored when a prebuilt index is passed in.
    onProgress,
    // A caller that has already built the index for this source passes it here,
    // so the moov is not parsed twice. Passing null means "already tried, not
    // available" — which is different from leaving it out, which means "build it
    // for me". A host that wants to report whether the container could be indexed
    // needs that distinction.
    index: providedIndex,
    // Hand back a playable engine as soon as enough of the clip has been indexed
    // to be worth showing, instead of waiting for the whole container to be read.
    // Only a full-file pass has anything to wait for (WebM/MKV and fragmented
    // MP4; a classic MP4 indexes in a few range reads however long the clip is,
    // and an AVI reads its own index rather than the file), and only the
    // WebCodecs tier can use a partial index — the <video> element plays the
    // whole clip whether or not we have named its frames yet, so an index still
    // growing underneath it would have to answer for frames it has not certified.
    //
    // What the host gets is an engine whose numFrames GROWS: every frame number
    // it reports is exact and permanent, and the set of frames it will report
    // widens as the pass goes on. Watch engine.frameIndexState and its
    // 'indexextended' / 'indexcomplete' / 'indextruncated' events. Off by
    // default, because a growing numFrames is not what existing callers expect.
    playWhileIndexing = false,
    // How much of the clip must be indexed before that early engine comes back.
    // An engine that can show one frame is not worth the complexity of handling
    // one; a second or so of video is.
    minimumIndexedFramesBeforePlayback = 30,
  } = options;

  // A File the browser cannot read fails every later step too, and the failure
  // would surface as an unindexable container — advice about formats for a file
  // whose format was never looked at. One byte up front tells the two apart, and
  // covers a cached index too, whose hydration never touches the file.
  if (typeof source !== 'string') await refuseUnreadableSource(source);

  let index = (providedIndex !== undefined) ? providedIndex : null;
  // The build error, kept so the refusal below can name what actually went wrong
  // (an unsupported container, mp4box.js absent, or the WebM pass timing out).
  let indexBuildError = null;
  if (providedIndex === undefined) {
    // Publishing certified prefixes is only worth asking for when there is a
    // WebCodecs tier for them to land on.
    const wantCertifiedPrefixes = playWhileIndexing && prefer !== 'native'
      && !!canvas
      && (typeof VideoDecoder !== 'undefined' || canDecodeImageFrames());
    let earlyIndex = null;
    let onIndexExtended = null;
    const readyToPlay = new Promise((resolve) => {
      onIndexExtended = (growing) => {
        if (earlyIndex || growing.completionState !== 'growing') return;
        if (growing.numFrames < minimumIndexedFramesBeforePlayback) return;
        // The same two gates the ladder below applies, asked early: without a
        // sample table and a decoder configuration there is no WebCodecs tier
        // for a partial index to play on, and a codec this browser accepts and
        // then dies on belongs on the <video> element, which needs the whole
        // index. Either way, wait for the finished build.
        const growingCodec = growing.decoderConfig && growing.decoderConfig.codec;
        if (!growing.supportsWebCodecs
            || webCodecsMayFailMidStream(growingCodec, detectBrowserEngine())) return;
        earlyIndex = growing;
        resolve(growing);
      };
    });

    const buildPromise = ContainerIndex.fromSource(source, {
      timeoutMilliseconds: indexTimeoutMilliseconds,
      maxBytes: indexMaxBytes,
      onProgress,
      publishPartialIndex: wantCertifiedPrefixes,
      onIndexCreated: wantCertifiedPrefixes ? (created) => {
        created.addEventListener('extended', () => onIndexExtended(created));
      } : undefined,
    }).then((built) => { index = built; return built; },
      (err) => { indexBuildError = err; return null; });

    // Whichever comes first: enough of the clip to play, or the whole pass.
    if (wantCertifiedPrefixes) await Promise.race([readyToPlay, buildPromise]);
    else await buildPromise;
    if (!index) index = earlyIndex;
  }

  // Index or refuse. Every engine this function returns reports true per-frame
  // indices read from the container, never numbers inferred from an assumed
  // frame rate — so a container we could not index has no engine we are willing
  // to hand back. This fires when the build failed above or when the caller
  // explicitly passed index: null. A WebM whose indexing pass exceeded
  // indexTimeoutMilliseconds lands here too: it now refuses rather than falling
  // back to a declared rate, and the index cache (added separately) is what
  // softens the cost the next time the same clip is opened.
  if (!index) {
    let message = 'createBestEngine: no index could be built for this container; '
      + 'it is not a format we can index (supported: MP4/MOV, WebM/MKV, Ogg, and AVI). '
      + 'Without a per-frame timestamp table there is no way to report exact frame '
      + 'numbers, so this clip is refused rather than played with guesses.';
    if (indexBuildError && indexBuildError.message) {
      message += ` (underlying error: ${indexBuildError.message})`;
    }
    throw new UnplayableClipError(message, {
      reason: 'container-not-indexable',
      indexBuildMessage: indexBuildError ? indexBuildError.message : undefined,
    });
  }

  // Proactively route away from WebCodecs for combinations it is known to
  // accept and then fail on mid-stream (WebKit + 10-bit HEVC — the iPhone HDR
  // default). Left to the normal ladder, isConfigSupported() and the frame-0
  // decode both pass, so the load-time fallback below never fires and the user
  // gets a hard crash a second or two into playback. The <video> element plays
  // the same clip fine, and the index still makes it frame-exact. This is the
  // proactive half of the mid-stream-death handling; VideoEngine's fatal
  // errormessage remains the reactive net for anything this table does not name.
  const codec = index && index.decoderConfig && index.decoderConfig.codec;
  const webCodecsUnreliable = webCodecsMayFailMidStream(codec, detectBrowserEngine());
  if (webCodecsUnreliable && prefer !== 'native') {
    console.info('exact-video-engine: routing this clip to the native <video> '
      + `element up front — ${codec} on this browser passes WebCodecs support `
      + 'checks and then dies mid-stream. The container index keeps it '
      + 'frame-exact.');
  }

  // A Motion JPEG clip decodes through the browser's JPEG decoder rather than a
  // VideoDecoder (see src/image-frame-decoder.js), so it is the wrong thing to
  // feature-detect for one — and the right thing is available in browsers where
  // WebCodecs decoding is not. The same goes for a GIF, which decodes in this
  // library's own JavaScript (see src/gif.js).
  const decoderIsAvailable = isImageFrameCodec(codec) ? canDecodeImageFrames()
    : isGifCodec(codec) ? canDecodeGifFrames() : typeof VideoDecoder !== 'undefined';

  // Why the WebCodecs tier did not take the clip, kept for the refusal below.
  // If the <video> element then fails too, this is half the story of why the
  // clip is unplayable, and it used to go only to the console — leaving the
  // thrown error to report the element's failure as if WebCodecs had never been
  // asked. A host cannot tell "this browser lacks a decoder for this codec" from
  // "this file is broken" without both halves.
  let webCodecsMessage;
  let webCodecsWasTried = false;
  // Whether that failure was the decoder's own support check saying no, as
  // opposed to a decode that started and went wrong. Only the former is evidence
  // about the CODEC; see describeExhaustedLadder.
  let codecRefusedBySupportCheck = false;

  if (prefer !== 'native' && !webCodecsUnreliable
      && canvas && index && index.supportsWebCodecs && decoderIsAvailable) {
    webCodecsWasTried = true;
    const engine = new VideoEngine(canvas,
      { windowAhead, windowBack, cacheBytes, imageSmoothingEnabled,
        applyPixelAspectRatio, rebufferSeconds });
    try {
      await engine.load(source, { index });
      return engine;
    } catch (err) {
      // Container parsed but the codec will not decode here (an unsupported
      // profile, or a browser with a partial WebCodecs). The element may well
      // play it natively, and we keep the exact index either way.
      engine.destroy();
      webCodecsMessage = err && err.message;
      codecRefusedBySupportCheck = !!(err && err.codecRefusedBySupportCheck);
      console.warn('exact-video-engine: WebCodecs could not play this clip; '
        + 'falling back to the native <video> element.', err);
      // The <video> element plays the whole clip regardless of how far the index
      // has got, so it needs a finished one to name frames against — see the
      // refusal in NativeVideoEngine.load. Wait for the pass we left running.
      if (index.completionState === 'growing') {
        await new Promise((resolve) => {
          index.addEventListener('complete', resolve, { once: true });
          index.addEventListener('truncated', resolve, { once: true });
        });
      }
    }
  }

  if (!video) {
    throw new UnplayableClipError(
      'createBestEngine: no <video> element supplied to fall back to', {
        reason: 'no-fallback-element',
        codec: codec || undefined,
        codecName: describeCodec(codec) || undefined,
        containerFormat: index.containerFormat,
        numFrames: index.numFrames,
        triedWebCodecs: webCodecsWasTried,
        webCodecsMessage,
      });
  }

  // The native <video> path reads which frame is on screen out of
  // requestVideoFrameCallback's presented-frame clock, whose mediaTime is the
  // exact presentation timestamp of the displayed frame. Without that clock there
  // is no way to know which indexed frame the element is actually showing (raw
  // currentTime keeps advancing through decoder stalls while the picture is
  // frozen, and refreshes at coarse uneven intervals on older WebKit), so a
  // perfect index is not enough — refuse rather than report inexact frame
  // numbers. This gate is only on the native fallback: the WebCodecs path above
  // owns its own clock and needs no requestVideoFrameCallback, so it is never
  // gated on it.
  if (!('requestVideoFrameCallback' in video)) {
    throw new UnplayableClipError(
      'createBestEngine: this browser lacks requestVideoFrameCallback, '
      + 'which the exact native <video> path requires to know which frame is on '
      + 'screen. Please use a current browser (Safari 15.4+, Firefox 132+, or any '
      + 'recent Chromium).', {
        reason: 'no-presented-frame-clock',
        codec: codec || undefined,
        codecName: describeCodec(codec) || undefined,
        containerFormat: index.containerFormat,
        numFrames: index.numFrames,
      });
  }

  const engine = new NativeVideoEngine(video);
  try {
    await engine.load(source, { index });
  } catch (nativeError) {
    throw await describeExhaustedLadder(nativeError, {
      index, codec, webCodecsWasTried, webCodecsMessage, codecRefusedBySupportCheck,
    });
  }
  return engine;
}

// Is this codec one WebCodecs will not decode here? Asked only on the failure
// path, and only when the ladder has not already found out — the WebCodecs tier
// answers this on its way past, but `prefer: 'native'` and a host with no canvas
// both skip it, and a refusal should not be less informative for those callers.
// A browser with no VideoDecoder at all cannot answer, which is honestly
// "unknown" rather than "supported". Motion JPEG and GIF never go near a
// VideoDecoder, so its answer about them (always no) is no evidence at all.
async function webCodecsRejectsCodec(decoderConfig) {
  if (!decoderConfig || typeof VideoDecoder === 'undefined') return false;
  if (isImageFrameCodec(decoderConfig.codec) || isGifCodec(decoderConfig.codec)) return false;
  try {
    const support = await VideoDecoder.isConfigSupported(decoderConfig);
    return support.supported !== true;
  } catch {
    return false;   // a config it could not even evaluate proves nothing
  }
}

// Throw if the browser will not hand over this File's bytes. A moved or deleted
// file throws NotFoundError. Anything else (NotReadableError, mostly) means the
// operating system blocked the read — on macOS, typically a symlink or alias
// whose target sits in a protected folder such as Dropbox's, since dropping the
// link grants access to the link and not to what it points at.
async function refuseUnreadableSource(source) {
  try {
    await source.slice(0, 1).arrayBuffer();
  } catch (error) {
    const sourceErrorName = (error && error.name) || undefined;
    const message = (sourceErrorName === 'NotFoundError')
      ? 'createBestEngine: this file could not be found. It may have been moved, '
        + 'renamed, or deleted.'
      : 'createBestEngine: the browser was blocked from reading this file. If it\'s '
        + 'a link or a shortcut, try loading the original file instead.';
    throw new UnplayableClipError(message, {
      reason: 'source-not-readable',
      sourceErrorName,
      sourceErrorMessage: (error && error.message) || String(error),
    });
  }
}

// The last tier has failed, so the clip will not play here at all. This is the
// only point that knows the WHOLE ladder — what the codec is, that the container
// indexed cleanly, whether WebCodecs was asked and what it said, and what the
// element then did — and it is the message a host shows, so it is worth
// composing properly rather than passing the last failure through.
//
// The message is built from what we reasoned, not from the browser's error
// text: that text is not comparable across engines and is often empty. What the
// browser said travels as a field instead.
async function describeExhaustedLadder(nativeError, context) {
  const { index, codec, webCodecsWasTried, webCodecsMessage } = context;
  const detail = {
    reason: (nativeError && nativeError.reason) || 'decode-failed',
    codec: codec || undefined,
    codecName: describeCodec(codec) || undefined,
    containerFormat: index.containerFormat,
    numFrames: index.numFrames,
    triedWebCodecs: webCodecsWasTried,
    webCodecsMessage,
    nativeErrorCode: nativeError ? nativeError.nativeErrorCode : undefined,
    nativeErrorMessage: nativeError ? nativeError.nativeErrorMessage : undefined,
  };

  // A refusal about the TIMELINE keeps its own explanation: the browser decodes
  // the clip perfectly well, and pointing at the codec would send someone
  // somewhere useless.
  if (detail.reason === 'timeline-unmappable'
      || detail.reason === 'no-presented-frame-clock') {
    return new UnplayableClipError(nativeError.message, detail);
  }

  // Is the CODEC the problem, or merely the clip? Both arrive here as "the
  // element failed to load", and the two want opposite advice — re-encode, or
  // go find an intact copy of the file. So blame the codec only on positive
  // evidence: a decoder support check that said no. The WebCodecs tier
  // establishes that on its way past when it ran; ask directly when it did not.
  const codecIsTheProblem = context.codecRefusedBySupportCheck
    || (nativeError && nativeError.reason === 'codec-not-decodable')
    || await webCodecsRejectsCodec(index.decoderConfig);

  if (!codecIsTheProblem) {
    // The honest version of "we do not know why". Everything observed is named,
    // nothing is diagnosed, and no re-encode is suggested for a file whose codec
    // was never in question.
    detail.reason = 'decode-failed';
    let message = 'createBestEngine: this clip indexed cleanly as '
      + `${index.containerFormat} with ${index.numFrames} frames`
      + `${codec ? ` of ${namePlusCodecString(codec)}` : ''}, and then would not `
      + 'play. The codec is one this browser can decode, so the frame data itself '
      + 'is the suspect — a truncated or damaged file most often.';
    if (detail.nativeErrorMessage) {
      message += ` The <video> element reported: ${detail.nativeErrorMessage}`;
    }
    return new UnplayableClipError(message, detail);
  }

  // The codec case, which is the one worth spelling out. Naming the frame count
  // is not decoration: it is the evidence that the container was read fine and
  // the codec alone is the problem.
  detail.reason = 'codec-not-decodable';
  let message = 'createBestEngine: this clip cannot be played in this browser. '
    + `Its codec, ${namePlusCodecString(codec)}, is not one this browser can decode`;
  message += webCodecsWasTried
    ? ' — WebCodecs rejected it and the <video> element could not play it either.'
    : ' — a decoder support check rejects it, and the <video> element could not '
      + 'play it either.';
  message += ` The container itself is fine: it indexed cleanly as ${index.containerFormat}`
    + ` with ${index.numFrames} frames, so nothing is wrong with the file. `
    + reEncodeSuggestion();
  detail.suggestion = reEncodeSuggestion();
  return new UnplayableClipError(message, detail);
}
