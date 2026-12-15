import { ContainerIndex } from './container-index.js';
import { detectBrowserEngine } from './decode-support.js';
import { UnplayableClipError } from './unplayable-clip.js';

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

export class NativeVideoEngine extends EventTarget {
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

