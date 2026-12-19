"use client";

import { create } from "zustand";
import type { TrackDTO } from "@/lib/types";

/** What the current queue represents — shown as "Up next: …" and switchable. */
export type PlayContextKind = "station" | "album" | "playlist" | "list";

type PlayerState = {
  queue: TrackDTO[];
  index: number;
  /** Tracks played before the current one (oldest → newest). Kept across
   *  queue replacements, so a song from minutes ago stays replayable even
   *  after the queue itself is gone. */
  history: TrackDTO[];
  playing: boolean;
  position: number;
  duration: number;
  contextKind: PlayContextKind | null;
  /** Full-screen "now playing + queue" view is open (YouTube Music style). */
  nowPlayingOpen: boolean;
  setNowPlaying: (open: boolean) => void;
  /** Pixels the Now Playing sheet has been dragged up while closed (0 = none) —
   *  lets the sheet rise under the thumb during the drag-up-to-open gesture. */
  sheetDrag: number;
  setSheetDrag: (px: number) => void;
  playQueue: (tracks: TrackDTO[], startIndex?: number, kind?: PlayContextKind) => void;
  /** Play one track immediately, then continue with a popularity-weighted "radio" queue drawn from all songs. */
  playStation: (seed: TrackDTO) => void;
  /** Swap the queue behind the currently playing song (it keeps playing, uninterrupted). */
  switchToQueue: (tracks: TrackDTO[], kind: PlayContextKind) => void;
  /** Rebuild the queue behind the current song as a fresh radio mix. */
  regenerateStation: () => void;
  /** Loop the current song when it ends (manual skips still advance). */
  repeatOne: boolean;
  setRepeatOne: (on: boolean) => void;
  /** Swap the queue behind the current song to its album, in order. */
  switchToAlbum: () => Promise<void>;
  /** Move a queued track to a new position (drag-to-reorder in Up next). */
  moveQueueItem: (from: number, to: number) => void;
  /** Replay a track from the played-history: it starts immediately and what
   *  was up next stays queued, just shifted down one spot. */
  playPast: (track: TrackDTO) => void;
  toggle: () => void;
  next: () => void;
  prev: () => void;
  seek: (sec: number) => void;
};

/**
 * Two <audio> elements at module level (never remounted by React). Track
 * changes play the OTHER element — the next track is preloaded into it —
 * rather than swapping src on the playing one. iOS eventually silences
 * background playback after several src swaps on the same element (the
 * clock keeps ticking with no sound); alternating preloaded elements keeps
 * the audio session genuinely alive with the screen off.
 * crossOrigin="anonymous" lets the service worker read/slice audio responses
 * (needs CORS enabled on the storage origin in r2 mode; same-origin in local).
 */
const els: HTMLAudioElement[] =
  typeof window === "undefined"
    ? []
    : [0, 1].map(() => {
        const a = new Audio();
        a.preload = "auto";
        a.crossOrigin = "anonymous";
        return a;
      });
let active = 0;

/** The element currently (or about to be) playing. */
export function getAudio(): HTMLAudioElement | null {
  return els[active] ?? null;
}

/** The idle element — preloads the upcoming track between swaps. */
export function getIdleAudio(): HTMLAudioElement | null {
  return els[1 - active] ?? null;
}

function sameUrl(a: string | undefined, b: string) {
  try {
    return !!a && new URL(a).href === new URL(b, location.href).href;
  } catch {
    return false;
  }
}

/** How many played tracks stay replayable above the queue. */
const HISTORY_CAP = 100;

/** Append a track to the played-history, dropping the oldest past the cap. */
function remember(history: TrackDTO[], track: TrackDTO): TrackDTO[] {
  const next =
    history.length >= HISTORY_CAP ? history.slice(history.length - HISTORY_CAP + 1) : history.slice();
  next.push(track);
  return next;
}

/** Switch playback to a URL: prefer the idle element if it already holds it. */
function playUrl(url: string) {
  const cur = els[active];
  const idle = els[1 - active];
  if (!cur || !idle) return;
  const target = sameUrl(idle.src, url) ? idle : cur;
  const other = target === cur ? idle : cur;
  if (target === cur && !sameUrl(cur.src, url)) cur.src = url;
  if (target !== cur) {
    // release the old element so it can preload the track after this one
    other.pause();
    other.removeAttribute("src");
    other.load();
    active = 1 - active;
  }
  startAudio();
}

/** Preload a URL into the idle element (buffers without playing). */
export function preloadUrl(url: string) {
  const idle = els[1 - active];
  if (!idle || sameUrl(idle.src, url)) return;
  idle.src = url;
  idle.load(); // preload="auto" → browser buffers it
}

/**
 * Start playback, with a retry: Safari/WebView sometimes refuses a play()
 * that races an in-flight src change (e.g. clicking a new song while paused).
 * The audio element is already unlocked by earlier playback, so the retry
 * once the track has loaded is allowed without a fresh gesture. If it still
 * fails, the store reflects the truth (paused) instead of showing a silent
 * "playing" state.
 */
function startAudio() {
  const el = els[active];
  if (!el) return;
  el.play().catch(() => {
    const retry = () => {
      if (!usePlayer.getState().playing) return; // user changed their mind
      el.play().catch(() => usePlayer.setState({ playing: false }));
    };
    if (el.readyState >= 1) retry();
    else el.addEventListener("loadeddata", retry, { once: true });
  });
}

/** Fetch a popularity-weighted sample; null on any failure. */
function fetchShuffleSample(): Promise<TrackDTO[] | null> {
  return fetch(`/api/shuffle?client=${encodeURIComponent(getClientUuid())}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((j: { tracks?: TrackDTO[] } | null) => j?.tracks?.length ? j.tracks : null)
    .catch(() => null);
}

/**
 * Replace the queue with a fresh mix after the station's last song ends —
 * unless the listener intervened while the sample was loading (played
 * something else, replayed the ended song). audio.ended stays true only
 * until a seek or a new load, so it is the precise "nothing happened" signal.
 */
function continueStationAfter() {
  fetchShuffleSample().then((tracks) => {
    if (!tracks) return;
    const s = usePlayer.getState();
    if (s.contextKind !== "station") return;
    const el = els[active];
    if (!el || !el.ended) return; // user replayed/switched — leave it
    const endedId = s.queue[s.index]?.id;
    s.playQueue(tracks.filter((t) => t.id !== endedId), 0, "station");
  });
}

export const usePlayer = create<PlayerState>((set, get) => ({
  queue: [],
  index: 0,
  history: [],
  playing: false,
  position: 0,
  duration: 0,
  contextKind: null,
  nowPlayingOpen: false,
  setNowPlaying: (open) => set({ nowPlayingOpen: open }),
  sheetDrag: 0,
  setSheetDrag: (px) => set({ sheetDrag: Math.max(0, px) }),

  playQueue: (tracks, startIndex = 0, kind = "list") => {
    if (tracks.length === 0) return;
    const index = Math.min(Math.max(startIndex, 0), tracks.length - 1);
    // the song being left becomes history — it stays replayable from the
    // queue panel even when this call replaces the queue outright
    const s = get();
    const outgoing = s.queue[s.index];
    set({
      queue: tracks,
      index,
      position: 0,
      contextKind: kind,
      history:
        outgoing && outgoing.id !== tracks[index].id
          ? remember(s.history, outgoing)
          : s.history,
    });
    playUrl(tracks[index].audioUrl);
    set({ playing: true });
  },

  playStation: (seed) => {
    // start the seed immediately with a one-track queue…
    const s = get();
    const outgoing = s.queue[s.index];
    set({
      queue: [seed],
      index: 0,
      position: 0,
      contextKind: "station",
      history: outgoing && outgoing.id !== seed.id ? remember(s.history, outgoing) : s.history,
    });
    playUrl(seed.audioUrl);
    set({ playing: true });

    // …then extend with a popularity-weighted sample of everything, so the
    // queue (and next-track preload) is ready long before the seed ends.
    fetchShuffleSample().then((tracks) => {
      if (!tracks) return;
      const s = usePlayer.getState();
      // only extend if the seed is still what's on
      if (!s.playing || s.queue[s.index]?.id !== seed.id) return;
      const seen = new Set(s.queue.map((t) => t.id));
      const rest = tracks.filter((t) => !seen.has(t.id));
      if (rest.length > 0) usePlayer.setState({ queue: [...s.queue, ...rest] });
    });
  },

  switchToQueue: (tracks, kind) => {
    const s = usePlayer.getState();
    const cur = s.queue[s.index];
    const pos = cur ? tracks.findIndex((t) => t.id === cur.id) : -1;
    if (pos >= 0) {
      // keep the current song playing (same audio, same position); the queue
      // becomes the album rotated to start from it, wrapping past the end
      const rotated = [...tracks.slice(pos), ...tracks.slice(0, pos)];
      usePlayer.setState({ queue: rotated, index: 0, contextKind: kind });
    } else {
      usePlayer.getState().playQueue(tracks, 0, kind);
    }
  },

  regenerateStation: () => {
    const cur = usePlayer.getState().queue[usePlayer.getState().index];
    if (!cur) return;
    fetchShuffleSample().then((tracks) => {
      if (!tracks) return;
      const s = usePlayer.getState();
      if (s.queue[s.index]?.id !== cur.id) return;
      const rest = tracks.filter((t) => t.id !== cur.id);
      usePlayer.setState({ queue: [cur, ...rest], index: 0, contextKind: "station" });
    });
  },

  repeatOne: (() => {
    try {
      return typeof window !== "undefined" && localStorage.getItem("ls-repeat-one") === "1";
    } catch {
      return false;
    }
  })(),

  setRepeatOne: (on) => {
    set({ repeatOne: on });
    try {
      localStorage.setItem("ls-repeat-one", on ? "1" : "0");
    } catch {
      /* storage unavailable — session-only */
    }
  },

  switchToAlbum: async () => {
    const cur = get().queue[get().index];
    if (!cur?.albumId) return;
    const j = (await fetch(`/api/albums/${cur.albumId}/tracks`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)) as { tracks?: TrackDTO[] } | null;
    // switchToQueue keeps the current song playing; only what follows changes
    if (j?.tracks?.length) get().switchToQueue(j.tracks, "album");
  },

  moveQueueItem: (from, to) => {
    const { queue, index } = get();
    if (from === to || from <= index || to <= index) return; // current song stays put
    if (from >= queue.length || to >= queue.length) return;
    const q = queue.slice();
    const [item] = q.splice(from, 1);
    q.splice(to, 0, item);
    set({ queue: q }); // index unchanged: from/to are both after it
  },

  playPast: (track) => {
    const { queue, index, contextKind } = get();
    // slot it in right after the current song and advance to it: the
    // upcoming queue is preserved (shifted down one), and when the replay
    // ends playback continues from what was next anyway
    const q = queue.slice();
    q.splice(index + 1, 0, track);
    get().playQueue(q, index + 1, contextKind ?? "list");
  },

  toggle: () => {
    const el = els[active];
    if (!el) return;
    const t = get().queue[get().index];
    if (!t) return;
    if (el.paused) startAudio();
    else el.pause();
    // playing state is synced by the play/pause events in bindAudio()
  },

  next: () => {
    const { index, queue, position, duration, playing } = get();
    const cur = queue[index];

    // skipping a song early (well before its end) tells the radio to play it
    // less for this listener — natural track-end never triggers this
    if (cur && playing) {
      const dur = duration || cur.durationSec || 0;
      const threshold = Math.min(20, Math.max(2, dur * 0.35));
      if (position < threshold) recordPreference(cur.id, "skip");
    }

    if (index + 1 < queue.length) {
      get().playQueue(queue, index + 1, get().contextKind ?? "list");
    } else if (get().contextKind === "station") {
      // the radio mix never ends: draw a fresh weighted sample and continue
      continueStationAfter();
    } else {
      // lists (albums, playlists, artist songs) wrap back to the top
      get().playQueue(queue, 0, get().contextKind ?? "list");
    }
  },

  prev: () => {
    const { index, position, queue } = get();
    if (position > 3 || index === 0) {
      get().seek(0);
    } else {
      get().playQueue(queue, index - 1, get().contextKind ?? "list");
    }
  },

  seek: (sec) => {
    const el = els[active];
    if (el && Number.isFinite(sec)) {
      el.currentTime = sec;
      set({ position: sec });
    }
  },
}));

let bound = false;
/** Wire both audio elements' events to the store (only the active one is
 *  heeded). Call once from a client effect. */
export function bindAudio() {
  if (els.length === 0 || bound) return;
  bound = true;

  // attach the elements to the DOM: media events from detached elements
  // fire on the element and never reach document, so the delegated
  // capture-phase listeners (store sync + play-count beacons) would see
  // nothing. hidden keeps them invisible and out of the a11y tree.
  for (const el of els) {
    if (!el.isConnected) {
      el.setAttribute("hidden", "");
      document.body.appendChild(el);
    }
  }

  let consecutiveErrors = 0;

  for (const el of els) {
    // events from the idle element are ignored — only the active one drives
    // the store
    const isActive = () => els[active] === el;

    el.addEventListener("play", () => {
      if (!isActive()) return;
      usePlayer.setState({ playing: true });
      // playbackState marks the session as actively audible — this is what
      // Android keys its ongoing-media-notification exemption off
      if (navigator.mediaSession) navigator.mediaSession.playbackState = "playing";
    });
    el.addEventListener("pause", () => {
      if (!isActive()) return;
      usePlayer.setState({ playing: false });
      if (navigator.mediaSession) navigator.mediaSession.playbackState = "paused";
    });
    el.addEventListener("ended", () => {
      if (!isActive()) return;
      const s = usePlayer.getState();
      if (s.repeatOne) {
        s.seek(0);
        el.play().catch(() => {});
      } else {
        s.next();
      }
    });
    el.addEventListener("playing", () => {
      if (!isActive()) return;
      consecutiveErrors = 0;
    });

    // a track that fails to load (bad file, offline, codec) must not silently
    // stop the queue — skip to the next one, give up after 5 in a row
    el.addEventListener("error", () => {
      if (!isActive()) return;
      const s = usePlayer.getState();
      if (s.index + 1 < s.queue.length && consecutiveErrors < 5) {
        consecutiveErrors++;
        s.next();
      } else {
        usePlayer.setState({ playing: false });
      }
    });

    el.addEventListener("timeupdate", () => {
      if (!isActive()) return;
      usePlayer.setState({ position: el.currentTime });
    });
    el.addEventListener("loadedmetadata", () => {
      if (!isActive()) return;
      usePlayer.setState({ duration: el.duration || 0 });
    });
  }
}

// ---------- auth probe (shared, cached for the page lifetime) ----------

let authedProbe: Promise<boolean> | null = null;

/**
 * One /api/me probe per page load, shared by the mini bar and the Now Playing
 * overlay (login/logout always triggers a navigation, so no live refresh).
 */
export function probeAuthed(): Promise<boolean> {
  if (!authedProbe) {
    authedProbe = fetch("/api/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { authed?: boolean } | null) => !!j?.authed)
      .catch(() => false);
  }
  return authedProbe;
}

// ---------- play-count beacon accounting ----------

export function getClientUuid(): string {
  if (typeof window === "undefined") return "server";
  let id = localStorage.getItem("ls-client-uuid");
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem("ls-client-uuid", id);
  }
  return id;
}

/** Fire-and-forget taste signal (skip / like / unlike) for radio weighting. */
export function recordPreference(trackId: string, kind: "skip" | "like" | "unlike") {
  try {
    const body = JSON.stringify({ trackId, kind, clientUuid: getClientUuid() });
    if (navigator.sendBeacon) {
      navigator.sendBeacon("/api/preferences", new Blob([body], { type: "application/json" }));
    } else {
      fetch("/api/preferences", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        keepalive: true,
      }).catch(() => {});
    }
  } catch {
    /* best effort */
  }
}

/** Approximate listened-seconds accumulator for the current track. */
const acc = { last: -1, seconds: 0, trackId: null as string | null };

export function observeTime(currentTime: number) {
  const { last } = acc;
  if (last >= 0 && Math.abs(currentTime - last) < 1.5) {
    acc.seconds += currentTime - last;
  }
  acc.last = currentTime;
}

export function startAccumulating(trackId: string | null) {
  acc.last = -1;
  acc.seconds = 0;
  acc.trackId = trackId;
}

/** Returns and resets the accumulated seconds for the current track. */
export function drainAccumulator(): { trackId: string | null; seconds: number } {
  const out = { trackId: acc.trackId, seconds: Math.floor(acc.seconds) };
  acc.last = -1;
  acc.seconds = 0;
  return out;
}
