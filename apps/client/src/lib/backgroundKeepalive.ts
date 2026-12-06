// Background playback keepalive + MediaSession controller (#140).
//
// On Android Chrome, raw Web Audio (AudioContext + AudioWorklet) stops rendering
// ~15 seconds after the screen turns off because Chrome only grants background
// media classification to pages with an active file-backed <audio> element.
// Playing a looping 40 KB silent MP3 (/silence.mp3) keeps the main-thread
// fetch+decode producer AND AudioWorklet running for 10+ minutes screen-off.
//
// On iOS 16.4+, navigator.audioSession.type = "playback" handles background
// Web Audio natively (and an extra <audio> element can conflict with Web Audio
// routing), so the silent element is skipped there.

type PauseHandler = () => void;

class BackgroundKeepalive {
  private audioEl: HTMLAudioElement | null = null;
  private refCount = 0;
  private onPause: PauseHandler | null = null;

  private shouldUseSilentElement(): boolean {
    if (typeof window === "undefined" || typeof document === "undefined") return false;
    // iOS 16.4+ uses navigator.audioSession natively — don't add a competing <audio>.
    // @ts-expect-error audioSession is iOS Safari 16.4+
    if (navigator.audioSession) return false;
    return true;
  }

  private ensureElement(): HTMLAudioElement | null {
    if (!this.shouldUseSilentElement()) return null;
    if (this.audioEl) return this.audioEl;
    const el = document.createElement("audio");
    el.src = "/silence.mp3";
    el.loop = true;
    el.preload = "auto";
    el.setAttribute("playsinline", "");
    el.style.display = "none";
    document.body.appendChild(el);
    this.audioEl = el;
    return el;
  }

  /**
   * Call when at least one map zone starts playing. Ref-counted so multiple
   * zones share one keepalive element and stop it only when all zones pause.
   */
  acquire(onPause?: PauseHandler): void {
    if (onPause) this.onPause = onPause;
    this.refCount++;
    if (this.refCount > 1) return;

    const el = this.ensureElement();
    if (el) {
      el.volume = 1;
      void el.play().catch(() => {
        // Autoplay gesture not yet granted; safe to ignore — next gesture/play retries.
      });
    }

    if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: "HearHere",
          artist: "Synchronized spatial audio",
        });
        navigator.mediaSession.playbackState = "playing";
        // Wire lock-screen Pause so tapping it actually pauses the room's local zones.
        navigator.mediaSession.setActionHandler("pause", () => {
          this.onPause?.();
        });
        navigator.mediaSession.setActionHandler("play", () => {
          // No-op: resumption is driven by room state / proximity.
        });
      } catch {
        // MediaSession action handlers are optional across browsers.
      }
    }
  }

  /** Call when a zone pauses or unloads. Stops keepalive once count hits 0. */
  release(): void {
    if (this.refCount <= 0) return;
    this.refCount--;
    if (this.refCount > 0) return;

    if (this.audioEl) {
      try {
        this.audioEl.pause();
      } catch {
        /* ignore */
      }
    }
    if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
      try {
        navigator.mediaSession.playbackState = "paused";
      } catch {
        /* ignore */
      }
    }
  }

  /** Force-stop (e.g. room reset / unmount). */
  reset(): void {
    this.refCount = 0;
    this.onPause = null;
    if (this.audioEl) {
      try {
        this.audioEl.pause();
      } catch {
        /* ignore */
      }
    }
    if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
      try {
        navigator.mediaSession.playbackState = "none";
      } catch {
        /* ignore */
      }
    }
  }
}

export const backgroundKeepalive = new BackgroundKeepalive();
