import { execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Constants (ported from TagFix src/spotify.rs)
// ---------------------------------------------------------------------------

const TOTP_VERSION = 61;
const TOTP_SECRET_V61 = [
  44, 55, 47, 42, 70, 40, 34, 114, 76, 74, 50, 111, 120, 97, 75, 76, 94, 102,
  43, 69, 49, 120, 118, 80, 64, 78,
];

const SEARCH_DESKTOP_HASH =
  "fcad5a3e0d5af727fb76966f06971c19cfa2275e6ff7671196753e008611873c";
const GET_ALBUM_HASH =
  "b9bfabef66ed756e5e13f68a942deb60bd4125ec1f1be8cc42769dc0259b4b10";

const OPEN_SPOTIFY_URL = "https://open.spotify.com";
const TOKEN_URL = "https://open.spotify.com/api/token";
const CLIENT_TOKEN_URL = "https://clienttoken.spotify.com/v1/clienttoken";
const PATHFINDER_URL = "https://api-partner.spotify.com/pathfinder/v2/query";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const SUPPORTED_AUDIO_EXTS = new Set([
  ".mp3",
  ".flac",
  ".m4a",
  ".mp4",
  ".m4b",
  ".ogg",
  ".opus",
  ".wav",
  ".wave",
  ".aiff",
  ".aif",
  ".aac",
  ".wv",
]);

const COVER_SUPPORTED_EXTS = new Set([".mp3", ".flac", ".m4a", ".mp4", ".m4b"]);
const VORBIS_STYLE_EXTS = new Set([".flac", ".ogg", ".opus"]);

const SEARCH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const ALBUM_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 600;
const MAX_QUEUE_RETRIES = 3;
const DRAIN_DEBOUNCE_MS = 300;
let refreshDebounceMs = 12_000;
const HTTP_TIMEOUT_MS = 15_000;
const COVER_API_TIMEOUT_MS = 6_000;
const MAX_COVER_BYTES = 6 * 1024 * 1024;
const MIN_COVER_BYTES = 2 * 1024;
const FFMPEG_TIMEOUT_MS = 60_000;

const ITUNES_SEARCH_URL = "https://itunes.apple.com/search";
const DEEZER_ALBUM_SEARCH_URL = "https://api.deezer.com/search/album";
const ALBUM_SUFFIX_RE = /\s*[-–—]\s*(?:single|ep)\s*$/i;

const LYRICS_USER_AGENT = "TagFix/2.0 (https://github.com/tagfix)";
const LYRICS_TIMEOUT_MS = 6_500;
const LYRICS_MISS_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_LYRICS_BYTES = 24_000;
const VALID_LYRICS_PROVIDERS = new Set([
  "applemusic",
  "lrcred",
  "lyricsplus",
  "betterlyrics",
  "unison",
  "lrclib",
  "qqmusic",
  "kugou",
  "netease",
]);
const DEFAULT_LYRICS_PROVIDERS = [
  "applemusic",
  "lrcred",
  "lyricsplus",
  "betterlyrics",
  "unison",
  "lrclib",
  "qqmusic",
  "kugou",
];
const LRC_LINE_TS_RE = /\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/;
const LRC_WORD_TS_RE = /<\d{1,2}:\d{2}(?:[.:]\d{1,3})?>/;
const LRC_TS_STRIP_RE =
  /(?:\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]|<\d{1,2}:\d{2}(?:[.:]\d{1,3})?>)\s*/g;

const APP_CONFIG_RE =
  /<script id="appServerConfig" type="text\/plain">([^<]+)<\/script>/;
const YEAR_RE = /\d{4}/;
const PAREN_COLLAB_RE =
  /\s*[(\[]\s*(?:feat\.?|ft\.?|featuring|with|con)\s+([^)\]]+)[)\]]/gi;
const TRAILING_COLLAB_RE = /\s+(?:feat\.?|ft\.?|featuring|with)\s+(.+)$/i;
const ARTIST_SPLIT_RE =
  /\s*(?:,|;|&|\||\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b|\bx\b)\s*|\s+\/\s+/i;

const VARIANT_PATTERNS = [
  [
    "remix",
    /\b(?:remix|rmx|rework|bootleg|vip mix|club mix|extended mix|sped up|slowed)\b/,
  ],
  ["live", /\b(?:live|en vivo|ao vivo|unplugged|concert|concierto)\b/],
  ["acoustic", /\b(?:acoustic|acustica|acustico)\b/],
  ["demo", /\b(?:demo|rough mix)\b/],
  ["instrumental", /\b(?:instrumental|karaoke)\b/],
];

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function parseConfig(settings = {}) {
  const rawSep =
    typeof settings.artistSeparator === "string"
      ? settings.artistSeparator
      : "";
  const artistSeparator = rawSep.length > 0 ? rawSep : ", ";

  const embedCover = Boolean(settings.embedCover);
  const parsedCoverRes = Number(settings.coverResolution);
  const coverResolution =
    Number.isFinite(parsedCoverRes) && parsedCoverRes >= 600 && parsedCoverRes <= 3000
      ? Math.round(parsedCoverRes)
      : 1400;
  const embedLyrics = Boolean(settings.embedLyrics);
  const saveLrcFile = Boolean(settings.saveLrcFile);
  let lyricsProviders = DEFAULT_LYRICS_PROVIDERS;
  if (typeof settings.lyricsProviders === "string" && settings.lyricsProviders.trim()) {
    const parsedList = settings.lyricsProviders
      .split(/[,;\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((id) => VALID_LYRICS_PROVIDERS.has(id));
    const unique = [...new Set(parsedList)];
    if (unique.length) lyricsProviders = unique;
  }
  const preferAlbumVersions = !Boolean(settings.keepSingles);

  const parsedMin = Number(settings.minConfidence);
  const minConfidence =
    Number.isFinite(parsedMin) && parsedMin >= 0 && parsedMin <= 100
      ? Math.round(parsedMin)
      : 70;

  const parsedDelay = Number(settings.requestDelayMs);
  const requestDelayMs =
    Number.isFinite(parsedDelay) && parsedDelay >= 100
      ? Math.round(parsedDelay)
      : 250;

  let protectedArtists = [];
  if (Array.isArray(settings.protectedArtists)) {
    protectedArtists = settings.protectedArtists
      .map((s) => String(s).trim())
      .filter(Boolean);
  } else if (typeof settings.protectedArtists === "string") {
    protectedArtists = settings.protectedArtists
      .split(/\r?\n|;/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const ffmpegPath =
    typeof settings.ffmpegPath === "string" && settings.ffmpegPath.trim()
      ? settings.ffmpegPath.trim()
      : "ffmpeg";

  return {
    artistSeparator,
    embedCover,
    coverResolution,
    embedLyrics,
    saveLrcFile,
    lyricsProviders,
    preferAlbumVersions,
    minConfidence,
    requestDelayMs,
    protectedArtists,
    ffmpegPath,
  };
}

// ---------------------------------------------------------------------------
// Text normalization & TagFix scoring (40 / 35 / 25)
// ---------------------------------------------------------------------------

function stripAccents(text) {
  return String(text || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
}

function normalizeText(text) {
  if (!text) return "";
  return stripAccents(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeIdentityKey(text) {
  if (!text) return "";
  const mapped = String(text)
    .normalize("NFC")
    .replace(/[\u200B\u200C\u200D\uFEFF]/g, "")
    .replace(/[\u00A0\u202F\u2007]/g, " ")
    .replace(/[\u2018\u2019\u02BC\u00B4`]/g, "'")
    .replace(/[\u201C\u201D\u201E\u00AB\u00BB]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, "-");
  return stripAccents(mapped)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeArtistKey(name) {
  if (!name) return "";
  return stripAccents(name)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitArtistTokens(artistStr, protectedArtists = []) {
  const raw = String(artistStr || "").trim();
  if (!raw) return [];

  const placeholders = [];
  let masked = raw;
  const sortedProtected = [...protectedArtists]
    .map((s) => s.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  for (const name of sortedProtected) {
    const escaped = escapeRegExp(name).replace(/\\ /g, "\\s+");
    const re = new RegExp(escaped, "gi");
    masked = masked.replace(re, (match) => {
      const token = `__PROT_${placeholders.length}__`;
      placeholders.push(match);
      return token;
    });
  }

  const parts = masked.split(ARTIST_SPLIT_RE);
  const out = [];
  const seen = new Set();

  for (let part of parts) {
    part = part.trim();
    if (!part) continue;
    for (let i = 0; i < placeholders.length; i++) {
      part = part.replaceAll(`__PROT_${i}__`, placeholders[i]);
    }
    const key = normalizeArtistKey(part);
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(part);
    }
  }
  return out;
}

function splitTitleAndCollabs(title, artist, protectedArtists = []) {
  let cleanTitle = String(title || "").trim();
  const artists = splitArtistTokens(artist, protectedArtists);
  const seen = new Set(artists.map(normalizeArtistKey));

  const addExtra = (chunk) => {
    for (const extra of splitArtistTokens(chunk, protectedArtists)) {
      const k = normalizeArtistKey(extra);
      if (k && !seen.has(k)) {
        seen.add(k);
        artists.push(extra);
      }
    }
  };

  cleanTitle = cleanTitle.replace(PAREN_COLLAB_RE, (_, inner) => {
    addExtra(inner);
    return "";
  });
  cleanTitle = cleanTitle.replace(TRAILING_COLLAB_RE, (_, inner) => {
    addExtra(inner);
    return "";
  });

  return { title: cleanTitle.trim(), artists };
}

function sequenceRatio(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;

  // Ratcliff/Obershelp recursive longest-common-substring ratio
  function matchCount(s1, s2) {
    let bestLen = 0;
    let bestI = 0;
    let bestJ = 0;
    const prev = new Int32Array(s2.length + 1);
    let curr = new Int32Array(s2.length + 1);
    for (let i = 1; i <= s1.length; i++) {
      curr.fill(0);
      for (let j = 1; j <= s2.length; j++) {
        if (s1[i - 1] === s2[j - 1]) {
          const val = prev[j - 1] + 1;
          curr[j] = val;
          if (val > bestLen) {
            bestLen = val;
            bestI = i - val;
            bestJ = j - val;
          }
        }
      }
      prev.set(curr);
    }
    if (bestLen === 0) return 0;
    let total = bestLen;
    if (bestI > 0 && bestJ > 0) {
      total += matchCount(s1.slice(0, bestI), s2.slice(0, bestJ));
    }
    if (bestI + bestLen < s1.length && bestJ + bestLen < s2.length) {
      total += matchCount(
        s1.slice(bestI + bestLen),
        s2.slice(bestJ + bestLen),
      );
    }
    return total;
  }

  return (2 * matchCount(a, b)) / (a.length + b.length);
}

function textSimilarity(a, b) {
  let na = normalizeText(a);
  let nb = normalizeText(b);
  if (!na || !nb) {
    na = normalizeIdentityKey(a);
    nb = normalizeIdentityKey(b);
  }
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  return sequenceRatio(na, nb);
}

function artistSimilarity(localArtists, spotifyArtists) {
  if (!localArtists.length || !spotifyArtists.length) return 0;
  const localKeys = localArtists.map(normalizeArtistKey).filter(Boolean);
  const spotKeys = spotifyArtists.map(normalizeArtistKey).filter(Boolean);
  if (!localKeys.length || !spotKeys.length) return 0;
  if (
    localKeys.length === spotKeys.length &&
    localKeys.every((k, i) => k === spotKeys[i])
  ) {
    return 1;
  }
  const setL = new Set(localKeys);
  const setS = new Set(spotKeys);
  let inter = 0;
  for (const k of setL) if (setS.has(k)) inter++;
  const union = new Set([...setL, ...setS]).size;
  const overlap = union > 0 ? inter / union : 0;
  const mainSim = sequenceRatio(localKeys[0], spotKeys[0]);
  let sim = Math.min(1, 0.65 * overlap + 0.35 * mainSim);

  // Do not penalize when Spotify enriches a track with featured collaborators
  // while every local artist (including the primary artist) already matches.
  if (inter === setL.size && setL.size < setS.size && mainSim >= 0.9) {
    sim = Math.max(sim, 0.88);
  }
  return sim;
}

function isAlbumMatch(m) {
  if (!m) return false;
  const atype = String(m.albumType || "").toUpperCase();
  if (atype === "ALBUM") return true;
  if (atype === "SINGLE" || atype === "COMPILATION") return false;
  return (m.totalTracks || 0) > 1;
}

function extractVariants(text) {
  const norm = normalizeText(text);
  const out = new Set();
  if (!norm) return out;
  for (const [label, re] of VARIANT_PATTERNS) {
    if (re.test(norm)) out.add(label);
  }
  return out;
}

function hasVariantConflict(track, cand) {
  const localVars = new Set([
    ...extractVariants(track.title),
    ...extractVariants(track.album),
  ]);
  const candVars = new Set([
    ...extractVariants(cand.title),
    ...extractVariants(cand.album),
  ]);
  for (const v of localVars) {
    if (!candVars.has(v)) return true;
  }
  for (const v of candVars) {
    if (!localVars.has(v)) return true;
  }
  return false;
}

function scoreCandidate(track, cand, matchedByIsrc, protectedArtists = []) {
  const local = splitTitleAndCollabs(
    track.title,
    track.artist,
    protectedArtists,
  );
  const spot = splitTitleAndCollabs(cand.title, cand.artist, protectedArtists);

  const titleSim = textSimilarity(local.title, spot.title);
  const artSim = artistSimilarity(local.artists, spot.artists);

  const stripAlbumCollabs = (s) =>
    String(s || "")
      .replace(PAREN_COLLAB_RE, "")
      .replace(TRAILING_COLLAB_RE, "")
      .trim();
  const localAlbum = stripAlbumCollabs(track.album);
  const spotAlbum = stripAlbumCollabs(cand.album);
  const hasBothAlbums = Boolean(localAlbum && spotAlbum);
  const albumSim = hasBothAlbums ? textSimilarity(localAlbum, spotAlbum) : 0;

  let score;
  if (hasBothAlbums) {
    const base = 100 * (0.4 * titleSim + 0.35 * artSim + 0.25 * albumSim);
    if (matchedByIsrc) {
      const titleOk = !local.title || titleSim >= 0.7;
      const artistOk = !local.artists.length || artSim >= 0.7;
      const albumOk = albumSim >= 0.5;
      score =
        titleOk && artistOk && albumOk
          ? Math.round(90 + 10 * (0.4 * titleSim + 0.35 * artSim + 0.25 * albumSim))
          : Math.min(84, Math.round(base));
    } else {
      score = Math.round(base);
    }
  } else if (matchedByIsrc) {
    const titleOk = !local.title || titleSim >= 0.7;
    const artistOk = !local.artists.length || artSim >= 0.7;
    score =
      titleOk && artistOk
        ? Math.round(90 + 10 * (0.55 * titleSim + 0.45 * artSim))
        : Math.min(80, Math.round(80 * (0.55 * titleSim + 0.45 * artSim)));
  } else {
    score = Math.min(85, Math.round(85 * (0.55 * titleSim + 0.45 * artSim)));
  }

  // Modest penalty only for large duration mismatches (> 45s) on real tracks
  if (track.durationMs >= 15_000 && cand.durationMs >= 15_000) {
    const diffMs = Math.abs(track.durationMs - cand.durationMs);
    if (diffMs > 45_000) {
      score -= Math.min(10, Math.round((diffMs - 45_000) / 10_000));
    }
  }

  // Penalize variant mismatch (e.g. Remix vs original, Live vs studio)
  if (hasVariantConflict(track, cand)) {
    score -= 22;
  }

  return Math.max(0, Math.min(100, score));
}

function pickBestMatch(track, lookup, options) {
  const { preferAlbumVersions, minConfidence, protectedArtists } = options;
  if (!lookup || !Array.isArray(lookup.matches) || !lookup.matches.length) {
    return null;
  }

  const scored = lookup.matches.map((cand) => ({
    cand,
    score: scoreCandidate(
      track,
      cand,
      Boolean(lookup.matchedByIsrc),
      protectedArtists,
    ),
    isAlbum: isAlbumMatch(cand),
  }));

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (preferAlbumVersions && a.isAlbum !== b.isAlbum) {
      return a.isAlbum ? -1 : 1;
    }
    return 0;
  });

  let best = scored[0];
  if (preferAlbumVersions && !best.isAlbum) {
    const albumAlt = scored.find(
      (item) =>
        item.isAlbum &&
        item.score >= minConfidence &&
        best.score - item.score <= 6,
    );
    if (albumAlt) best = albumAlt;
  }

  if (best.score < minConfidence) {
    return { rejected: true, best };
  }
  return { rejected: false, best };
}

// ---------------------------------------------------------------------------
// Anonymous Spotify Web Client (TOTP v61 + Pathfinder GraphQL)
// ---------------------------------------------------------------------------

function generateTotp(nowSec = Date.now() / 1000) {
  let keyStr = "";
  for (let idx = 0; idx < TOTP_SECRET_V61.length; idx++) {
    const transformed = TOTP_SECRET_V61[idx] ^ ((idx % 33) + 9);
    keyStr += String(transformed);
  }
  const counter = BigInt(Math.floor(nowSec / 30));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);

  const digest = createHmac("sha1", Buffer.from(keyStr, "utf8"))
    .update(counterBuf)
    .digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const codeInt =
    (((digest[offset] & 0x7f) << 24) |
      ((digest[offset + 1] & 0xff) << 16) |
      ((digest[offset + 2] & 0xff) << 8) |
      (digest[offset + 3] & 0xff)) >>>
    0;

  return {
    code: String(codeInt % 1_000_000).padStart(6, "0"),
    version: TOTP_VERSION,
  };
}

function idFromUri(uri) {
  if (typeof uri !== "string" || !uri) return "";
  const parts = uri.split(":");
  return parts[parts.length - 1].trim();
}

function parseYearObj(dateObj) {
  if (!dateObj || typeof dateObj !== "object") return null;
  if (typeof dateObj.year === "number" && dateObj.year > 0) {
    return Math.trunc(dateObj.year);
  }
  if (typeof dateObj.isoString === "string") {
    const m = YEAR_RE.exec(dateObj.isoString);
    if (m) return Number(m[0]);
  }
  return null;
}

function bestCoverUrl(coverArt) {
  const sources = coverArt?.sources;
  if (!Array.isArray(sources)) return null;
  let bestUrl = null;
  let bestWidth = -1;
  for (const src of sources) {
    if (!src?.url) continue;
    const width = typeof src.width === "number" ? src.width : 0;
    if (width >= bestWidth) {
      bestWidth = width;
      bestUrl = String(src.url);
    }
  }
  return bestUrl;
}

function extractArtistList(artistsObj) {
  const items = artistsObj?.items;
  if (!Array.isArray(items)) return [];
  const names = [];
  const seen = new Set();
  for (const item of items) {
    const name = String(item?.profile?.name ?? item?.name ?? "").trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      names.push(name);
    }
  }
  return names;
}

function parseSearchDesktop(payload) {
  const searchV2 = payload?.data?.searchV2;
  const items = searchV2?.tracksV2?.items ?? searchV2?.tracks?.items;
  if (!Array.isArray(items)) return [];

  const matches = [];
  for (const entry of items) {
    const track = entry?.item?.data ?? entry?.track ?? entry?.data;
    if (!track || typeof track !== "object") continue;

    const trackId =
      (typeof track.id === "string" && track.id.trim()) || idFromUri(track.uri);
    const title = String(track.name || "").trim();
    if (!trackId || !title) continue;

    const artists = extractArtistList(track.artists);
    const albumObj = track.albumOfTrack || {};
    const albumId =
      (typeof albumObj.id === "string" && albumObj.id.trim()) ||
      idFromUri(albumObj.uri);
    const album = String(albumObj.name || "").trim();

    const rawAlbumArtists = extractArtistList(albumObj.artists);
    const albumArtists = rawAlbumArtists.length
      ? rawAlbumArtists
      : artists.length
        ? [artists[0]]
        : [];

    const durationMs =
      Number(
        track?.duration?.totalMilliseconds ??
          track?.trackDuration?.totalMilliseconds ??
          0,
      ) || 0;
    const rawTotal = Number(albumObj?.tracks?.totalCount ?? 0);
    const totalTracks = rawTotal > 0 ? Math.trunc(rawTotal) : null;
    const rawTrackNum = Number(track.trackNumber ?? track.number ?? 0);
    const trackNumber = rawTrackNum > 0 ? Math.trunc(rawTrackNum) : null;
    const albumType = String(albumObj.type || "")
      .trim()
      .toUpperCase();
    const explicit =
      String(track?.contentRating?.label || "").toUpperCase() === "EXPLICIT";

    matches.push({
      trackId,
      albumId,
      title,
      artist: artists.join(", "),
      artists,
      albumArtist: albumArtists.join(", "),
      albumArtists,
      album,
      year: parseYearObj(albumObj.date),
      trackNumber,
      totalTracks,
      coverUrl: bestCoverUrl(albumObj.coverArt),
      explicit,
      durationMs,
      albumType,
    });
  }
  return matches;
}

function normalizeQuery(query) {
  return String(query || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class SpotifyClient {
  constructor() {
    this.webSession = null;
    this.lastRequestAt = 0;
    this.minDelayMs = 250;
    this.memCache = new Map();
    this.cacheDirty = false;
    this.cachePath = null;
    this.cacheLoaded = false;
  }

  setDelayMs(ms) {
    this.minDelayMs = Math.max(100, Number(ms) || 250);
  }

  async attachCache(dataFolder) {
    if (!dataFolder) return;
    const target = path.join(dataFolder, "spotify-cache.json");
    if (this.cacheLoaded && this.cachePath === target) return;
    this.cachePath = target;
    this.cacheLoaded = true;
    try {
      const raw = await fs.readFile(target, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const now = Date.now();
        for (const [k, entry] of Object.entries(parsed)) {
          if (entry && typeof entry.exp === "number" && entry.exp > now) {
            this.memCache.set(k, entry);
          }
        }
      }
    } catch {
      // Cache does not exist yet or was unreadable; start clean
    }
  }

  getCached(key) {
    const entry = this.memCache.get(key);
    if (!entry) return null;
    if (entry.exp <= Date.now()) {
      this.memCache.delete(key);
      return null;
    }
    return entry.val;
  }

  setCached(key, val, ttlMs) {
    if (this.memCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.memCache.keys().next().value;
      if (oldestKey !== undefined) this.memCache.delete(oldestKey);
    }
    this.memCache.set(key, { exp: Date.now() + ttlMs, val });
    this.cacheDirty = true;
  }

  async flushCache() {
    if (!this.cacheDirty || !this.cachePath) return;
    this.cacheDirty = false;
    const obj = {};
    const now = Date.now();
    for (const [k, entry] of this.memCache.entries()) {
      if (entry.exp > now) obj[k] = entry;
    }
    await writeJsonAtomic(this.cachePath, obj).catch((err) => {
      console.warn(`No se pudo guardar cache local: ${err.message}`);
    });
  }

  async pace() {
    const now = Date.now();
    const wait = this.minDelayMs - (now - this.lastRequestAt);
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();
  }

  async fetchWithRetry(url, init = {}, maxRetries = 3) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await this.pace();
      const resp = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (resp.status === 429 && attempt < maxRetries) {
        const retryAfter = Number(resp.headers.get("retry-after") || "1");
        const waitMs = Math.max(250, Math.min(15_000, retryAfter * 1000));
        await sleep(waitMs);
        continue;
      }
      return resp;
    }
    throw new Error("Limite de reintentos alcanzado en Spotify (429)");
  }

  async authenticate(force = false) {
    const nowSec = Date.now() / 1000;
    if (
      !force &&
      this.webSession &&
      nowSec <
        Math.min(
          this.webSession.accessExpiresAt,
          this.webSession.clientExpiresAt,
        ) -
          60
    ) {
      return this.webSession;
    }

    // Step 1: open.spotify.com session cookies + clientVersion
    const r1 = await this.fetchWithRetry(OPEN_SPOTIFY_URL, {
      headers: { "User-Agent": USER_AGENT },
    });
    if (r1.status >= 400) {
      throw new Error(`Error inicializando sesion Spotify Web (${r1.status})`);
    }

    const setCookies =
      typeof r1.headers.getSetCookie === "function"
        ? r1.headers.getSetCookie()
        : [];
    const cookiePairs = [];
    let deviceId = "unknown";
    for (const rawCookie of setCookies) {
      const firstPart = rawCookie.split(";")[0]?.trim();
      if (!firstPart) continue;
      cookiePairs.push(firstPart);
      const eq = firstPart.indexOf("=");
      if (eq > 0) {
        const cname = firstPart.slice(0, eq).trim();
        const cval = firstPart.slice(eq + 1).trim();
        if (cname === "sp_t" && cval) deviceId = cval;
      }
    }
    const cookieHeader = cookiePairs.join("; ");

    const html = await r1.text();
    let clientVersion = "1.2.50.0";
    const mCfg = APP_CONFIG_RE.exec(html);
    if (mCfg?.[1]) {
      try {
        const decoded = Buffer.from(mCfg[1], "base64").toString("utf8");
        const cfg = JSON.parse(decoded);
        if (typeof cfg?.clientVersion === "string" && cfg.clientVersion) {
          clientVersion = cfg.clientVersion;
        }
      } catch {
        // Keep fallback clientVersion
      }
    }

    // Step 2: anonymous web-player accessToken using TOTP v61
    const totp = generateTotp();
    const tokenParams = new URLSearchParams({
      reason: "init",
      productType: "web-player",
      totp: totp.code,
      totpVer: String(totp.version),
      totpServer: totp.code,
    });
    const r2 = await this.fetchWithRetry(`${TOKEN_URL}?${tokenParams}`, {
      headers: {
        "User-Agent": USER_AGENT,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    });
    if (r2.status !== 200) {
      throw new Error(
        `No se pudo obtener token de Spotify Web (HTTP ${r2.status})`,
      );
    }
    const tokenData = await r2.json();
    const accessToken = String(tokenData?.accessToken || "");
    const clientId = String(tokenData?.clientId || "");
    if (!accessToken || !clientId) {
      throw new Error("Respuesta de token incompleta en Spotify Web");
    }
    const accessExpiresAt =
      typeof tokenData?.accessTokenExpirationTimestampMs === "number"
        ? tokenData.accessTokenExpirationTimestampMs / 1000
        : nowSec + 1800;

    // Step 3: clienttoken
    const ctPayload = {
      client_data: {
        client_version: clientVersion,
        client_id: clientId,
        js_sdk_data: {
          device_brand: "unknown",
          device_model: "unknown",
          os: "windows",
          os_version: "NT 10.0",
          device_id: deviceId,
          device_type: "computer",
        },
      },
    };
    const r3 = await this.fetchWithRetry(CLIENT_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": USER_AGENT,
        Origin: OPEN_SPOTIFY_URL,
        Referer: `${OPEN_SPOTIFY_URL}/`,
      },
      body: JSON.stringify(ctPayload),
    });
    if (r3.status !== 200) {
      throw new Error(
        `No se pudo obtener client-token de Spotify (HTTP ${r3.status})`,
      );
    }
    const ctData = await r3.json();
    const granted = ctData?.granted_token || {};
    const clientToken = String(granted.token || "");
    if (!clientToken) {
      throw new Error("Client-token vacio en respuesta de Spotify");
    }
    const expiresAfter = Number(granted.expires_after_seconds || 1_209_600);
    const clientExpiresAt = nowSec + expiresAfter;

    this.webSession = {
      accessToken,
      clientToken,
      clientVersion,
      accessExpiresAt,
      clientExpiresAt,
    };
    return this.webSession;
  }

  async queryPathfinder(payload) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ws = await this.authenticate(attempt > 0);
      const resp = await this.fetchWithRetry(PATHFINDER_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ws.accessToken}`,
          "Client-Token": ws.clientToken,
          "Spotify-App-Version": ws.clientVersion,
          "App-Platform": "WebPlayer",
          "User-Agent": USER_AGENT,
          Origin: OPEN_SPOTIFY_URL,
          Referer: `${OPEN_SPOTIFY_URL}/`,
        },
        body: JSON.stringify(payload),
      });
      if (resp.status === 401 && attempt === 0) {
        this.webSession = null;
        continue;
      }
      if (resp.status >= 400) {
        const body = (await resp.text().catch(() => "")).slice(0, 200);
        throw new Error(`Spotify Pathfinder HTTP ${resp.status}: ${body}`);
      }
      return resp.json();
    }
    throw new Error("Sesion de Spotify expirada tras reintento");
  }

  async getAlbumMetadata(albumId) {
    const cleanId = String(albumId || "").trim();
    if (!cleanId) return null;

    const cacheKey = `album:${cleanId}`;
    const cached = this.getCached(cacheKey);
    if (cached) return cached;

    const payload = {
      operationName: "getAlbum",
      variables: {
        uri: `spotify:album:${cleanId}`,
        locale: "",
        offset: 0,
        limit: 50,
      },
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: GET_ALBUM_HASH,
        },
      },
    };

    try {
      const raw = await this.queryPathfinder(payload);
      const albumUnion = raw?.data?.albumUnion;
      if (!albumUnion || typeof albumUnion !== "object") return null;

      const tracksV2 = albumUnion.tracksV2 || {};
      const items = Array.isArray(tracksV2.items) ? tracksV2.items : [];
      const trackNumbers = {};
      for (let idx = 0; idx < items.length; idx++) {
        const tr = items[idx]?.track || {};
        const tid =
          (typeof tr.id === "string" && tr.id.trim()) || idFromUri(tr.uri);
        const tnum = Number(tr.trackNumber) || idx + 1;
        if (tid && tnum > 0) trackNumbers[tid] = Math.trunc(tnum);
      }

      const rawTotal = Number(tracksV2.totalCount || 0);
      const totalTracks =
        rawTotal > 0 ? Math.trunc(rawTotal) : items.length || null;
      const albumArtists = extractArtistList(albumUnion.artists);

      const meta = {
        year: parseYearObj(albumUnion.date),
        totalTracks,
        albumArtist: albumArtists.join(", "),
        albumArtists,
        trackNumbers,
        albumType: String(albumUnion.type || "")
          .trim()
          .toUpperCase(),
      };
      this.setCached(cacheKey, meta, ALBUM_CACHE_TTL_MS);
      return meta;
    } catch (err) {
      console.warn(`No se pudo obtener metadata de album Spotify (${cleanId}): ${err.message}`);
      return null;
    }
  }

  async enrichMatchWithAlbum(match) {
    if (!match?.albumId) return;
    const needs =
      match.year == null ||
      match.trackNumber == null ||
      match.totalTracks == null ||
      !match.albumArtists?.length;
    if (!needs) return;

    const meta = await this.getAlbumMetadata(match.albumId);
    if (!meta) return;

    if (match.year == null && meta.year != null) match.year = meta.year;
    if (match.totalTracks == null && meta.totalTracks != null) {
      match.totalTracks = meta.totalTracks;
    }
    if (meta.albumArtists?.length) {
      match.albumArtists = meta.albumArtists;
      match.albumArtist = meta.albumArtist;
    }
    if (!match.albumType && meta.albumType) match.albumType = meta.albumType;
    if (match.trackNumber == null && meta.trackNumbers?.[match.trackId]) {
      match.trackNumber = meta.trackNumbers[match.trackId];
    }
  }

  async searchRaw(query, limit = 10) {
    const cacheKey = `search:${normalizeQuery(query)}`;
    const cached = this.getCached(cacheKey);
    if (cached) {
      return { matches: structuredClone(cached), fromCache: true };
    }

    const payload = {
      operationName: "searchDesktop",
      variables: {
        searchTerm: query,
        offset: 0,
        limit,
        numberOfTopResults: 5,
        includeAudiobooks: false,
        includeArtistHasConcertsField: false,
        includePreReleases: true,
        includeAuthors: false,
      },
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: SEARCH_DESKTOP_HASH,
        },
      },
    };

    const raw = await this.queryPathfinder(payload);
    const matches = parseSearchDesktop(raw);
    if (matches.length > 0) {
      this.setCached(cacheKey, matches, SEARCH_CACHE_TTL_MS);
    }
    return { matches: structuredClone(matches), fromCache: false };
  }

  async searchTrack({ title, artist, album, isrc, preferAlbumVersions }) {
    const cleanIsrc = String(isrc || "")
      .trim()
      .toUpperCase();
    const cleanTitle = String(title || "").trim();
    const cleanArtist = String(artist || "").trim();
    const cleanAlbum = String(album || "").trim();

    const queries = [];
    if (preferAlbumVersions) {
      if (cleanTitle && cleanArtist && cleanAlbum) {
        queries.push({
          q: `track:${cleanTitle} artist:${cleanArtist} album:${cleanAlbum}`,
          isIsrc: false,
        });
      }
      if (cleanTitle && cleanArtist) {
        queries.push({
          q: `track:${cleanTitle} artist:${cleanArtist}`,
          isIsrc: false,
        });
        queries.push({
          q: `${cleanArtist} ${cleanTitle}`,
          isIsrc: false,
        });
      } else if (cleanTitle) {
        queries.push({ q: cleanTitle, isIsrc: false });
      }
      if (cleanIsrc) {
        queries.push({ q: `isrc:${cleanIsrc}`, isIsrc: true });
      }
    } else {
      if (cleanIsrc) {
        queries.push({ q: `isrc:${cleanIsrc}`, isIsrc: true });
      }
      if (cleanTitle && cleanArtist && cleanAlbum) {
        queries.push({
          q: `track:${cleanTitle} artist:${cleanArtist} album:${cleanAlbum}`,
          isIsrc: false,
        });
      }
      if (cleanTitle && cleanArtist) {
        queries.push({
          q: `track:${cleanTitle} artist:${cleanArtist}`,
          isIsrc: false,
        });
        queries.push({
          q: `${cleanArtist} ${cleanTitle}`,
          isIsrc: false,
        });
      } else if (cleanTitle) {
        queries.push({ q: cleanTitle, isIsrc: false });
      }
    }

    if (!queries.length) {
      return { matches: [], matchedByIsrc: false, queryUsed: "" };
    }

    const enrichLimit = preferAlbumVersions ? 5 : 3;
    const merged = [];
    const seenIds = new Set();
    let firstHitQuery = "";
    let firstHitIsrc = false;

    for (let i = 0; i < queries.length; i++) {
      const { q, isIsrc } = queries[i];
      const { matches } = await this.searchRaw(q, 10);
      if (!matches.length) continue;

      for (let j = 0; j < Math.min(enrichLimit, matches.length); j++) {
        await this.enrichMatchWithAlbum(matches[j]);
      }

      if (!preferAlbumVersions) {
        return { matches, matchedByIsrc: isIsrc, queryUsed: q };
      }

      if (!firstHitQuery) {
        firstHitQuery = q;
        firstHitIsrc = isIsrc;
      }
      for (const cand of matches) {
        if (!seenIds.has(cand.trackId)) {
          seenIds.add(cand.trackId);
          merged.push(cand);
        }
      }

      const hasMoreText = queries.slice(i + 1).some((item) => !item.isIsrc);
      const topSlice = merged.slice(0, enrichLimit);
      if (topSlice.some(isAlbumMatch) || !hasMoreText) {
        return {
          matches: merged,
          matchedByIsrc: firstHitIsrc,
          queryUsed: firstHitQuery,
        };
      }
    }

    return {
      matches: merged,
      matchedByIsrc: firstHitIsrc,
      queryUsed: firstHitQuery || queries[0].q,
    };
  }

  async downloadCover(coverUrl) {
    if (!coverUrl) return null;
    try {
      const resp = await this.fetchWithRetry(coverUrl, {
        headers: { "User-Agent": USER_AGENT },
      });
      if (resp.status >= 400) return null;
      const mime = String(resp.headers.get("content-type") || "image/jpeg")
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (!mime.startsWith("image/jpeg") && !mime.startsWith("image/png")) {
        return null;
      }
      const buffer = Buffer.from(await resp.arrayBuffer());
      if (buffer.length < MIN_COVER_BYTES || buffer.length > MAX_COVER_BYTES) {
        return null;
      }
      const ext = mime.includes("png") ? ".png" : ".jpg";
      return { buffer, ext, mime, source: "Spotify", url: coverUrl };
    } catch (err) {
      console.warn(`No se pudo descargar portada de Spotify (${coverUrl}): ${err.message}`);
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// High-Resolution Cover Art Cascade (iTunes -> Deezer -> Spotify)
// ---------------------------------------------------------------------------

const coverBufferMemCache = new Map();

function cleanAlbumForCover(name) {
  return String(name || "").replace(ALBUM_SUFFIX_RE, "").trim();
}

function scoreCoverCandidate(match, candArtist, candAlbum, protectedArtists) {
  const targetAlbum = cleanAlbumForCover(match.album || match.title);
  const targetArtists = match.albumArtists?.length
    ? match.albumArtists
    : match.artists || [];
  const normCandAlbum = cleanAlbumForCover(candAlbum);
  const candArtistTokens = splitArtistTokens(candArtist, protectedArtists);

  const albumSim = textSimilarity(targetAlbum, normCandAlbum);
  const artSim = artistSimilarity(targetArtists, candArtistTokens);
  const combined = 0.6 * albumSim + 0.4 * artSim;
  return { albumSim, artSim, combined };
}

async function fetchImageChecked(url, sourceLabel) {
  if (!url) return null;
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(COVER_API_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const mime = String(resp.headers.get("content-type") || "image/jpeg")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!mime.startsWith("image/jpeg") && !mime.startsWith("image/png")) {
      return null;
    }
    const buffer = Buffer.from(await resp.arrayBuffer());
    if (buffer.length < MIN_COVER_BYTES || buffer.length > MAX_COVER_BYTES) {
      return null;
    }
    const ext = mime.includes("png") ? ".png" : ".jpg";
    return { buffer, ext, mime, source: sourceLabel, url };
  } catch {
    return null;
  }
}

async function findItunesCoverUrl(match, targetSize, protectedArtists) {
  const artist = match.albumArtists?.[0] || match.artists?.[0] || "";
  const album = cleanAlbumForCover(match.album || match.title);
  if (!artist || !album) return null;

  const queries = [
    { entity: "album", term: `${artist} ${album}` },
    ...(match.title && match.title !== album
      ? [{ entity: "song", term: `${artist} ${match.title}` }]
      : []),
  ];

  for (const { entity, term } of queries) {
    try {
      const params = new URLSearchParams({ term, entity, limit: "6" });
      const resp = await fetch(`${ITUNES_SEARCH_URL}?${params}`, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(COVER_API_TIMEOUT_MS),
      });
      if (!resp.ok) continue;
      const data = await resp.json();
      const results = Array.isArray(data?.results) ? data.results : [];

      let best = null;
      for (const item of results) {
        const artUrl = String(item?.artworkUrl100 || "");
        if (!artUrl) continue;
        const candAlbum = item?.collectionName || item?.trackName || "";
        const candArtist = item?.artistName || "";
        const s = scoreCoverCandidate(
          match,
          candArtist,
          candAlbum,
          protectedArtists,
        );
        if (s.albumSim >= 0.78 && s.artSim >= 0.75 && s.combined >= 0.82) {
          if (!best || s.combined > best.score) {
            best = { score: s.combined, artUrl };
          }
        }
      }

      if (best) {
        return best.artUrl.replace(
          /\/\d+x\d+bb\.[a-z]+$/i,
          `/${targetSize}x${targetSize}bb.jpg`,
        );
      }
    } catch {
      // Ignore network/timeout errors and fall through to next source
    }
  }
  return null;
}

async function findDeezerCoverUrls(match, targetSize, protectedArtists) {
  const artist = match.albumArtists?.[0] || match.artists?.[0] || "";
  const album = cleanAlbumForCover(match.album || match.title);
  if (!artist || !album) return [];

  const queries = [
    `artist:"${artist}" album:"${album}"`,
    `${artist} ${album}`,
  ];

  for (const q of queries) {
    try {
      const params = new URLSearchParams({ q, limit: "6" });
      const resp = await fetch(`${DEEZER_ALBUM_SEARCH_URL}?${params}`, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(COVER_API_TIMEOUT_MS),
      });
      if (!resp.ok) continue;
      const data = await resp.json();
      const results = Array.isArray(data?.data) ? data.data : [];

      let best = null;
      for (const item of results) {
        const xl = String(item?.cover_xl || "");
        if (!xl) continue;
        const s = scoreCoverCandidate(
          match,
          item?.artist?.name || "",
          item?.title || "",
          protectedArtists,
        );
        if (s.albumSim >= 0.78 && s.artSim >= 0.75 && s.combined >= 0.82) {
          if (!best || s.combined > best.score) {
            best = { score: s.combined, xl };
          }
        }
      }

      if (best) {
        const urls = [];
        if (targetSize > 1000 && best.xl.includes("/1000x1000-")) {
          urls.push(
            best.xl.replace("/1000x1000-", `/${targetSize}x${targetSize}-`),
          );
        }
        urls.push(best.xl);
        return urls;
      }
    } catch {
      // Fall through
    }
  }
  return [];
}

async function resolveBestCover(match, cfg) {
  const targetSize = cfg.coverResolution || 1400;
  const cacheKey = `cover:${match.albumId || normalizeQuery(`${match.albumArtist}:${match.album}`)}:${targetSize}`;

  // 1. Fast in-memory buffer reuse within the same album batch
  if (coverBufferMemCache.has(cacheKey)) {
    return coverBufferMemCache.get(cacheKey);
  }

  const remember = (coverObj) => {
    if (!coverObj) return null;
    if (coverBufferMemCache.size >= 40) {
      const oldest = coverBufferMemCache.keys().next().value;
      if (oldest !== undefined) coverBufferMemCache.delete(oldest);
    }
    coverBufferMemCache.set(cacheKey, coverObj);
    spotifyClient.setCached(
      cacheKey,
      { url: coverObj.url, source: coverObj.source },
      ALBUM_CACHE_TTL_MS,
    );
    return coverObj;
  };

  // 2. Persistent URL cache hit (skip searching APIs again)
  const cachedMeta = spotifyClient.getCached(cacheKey);
  if (cachedMeta?.url) {
    const cover = await fetchImageChecked(cachedMeta.url, cachedMeta.source);
    if (cover) return remember(cover);
  }

  // 3. Source 1: iTunes / Apple Music HD (default 1400x1400, up to 3000x3000)
  const itunesUrl = await findItunesCoverUrl(
    match,
    targetSize,
    cfg.protectedArtists,
  );
  if (itunesUrl) {
    const cover = await fetchImageChecked(itunesUrl, `iTunes ${targetSize}px`);
    if (cover) return remember(cover);
  }

  // 4. Source 2: Deezer HD (1000x1000+ cover_xl)
  const deezerUrls = await findDeezerCoverUrls(
    match,
    targetSize,
    cfg.protectedArtists,
  );
  for (const dzUrl of deezerUrls) {
    const cover = await fetchImageChecked(dzUrl, "Deezer HD");
    if (cover) return remember(cover);
  }

  // 5. Source 3: Spotify official cover fallback (640x640)
  if (match.coverUrl) {
    const cover = await spotifyClient.downloadCover(match.coverUrl);
    if (cover) return remember(cover);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Multi-Provider Lyrics Engine (9 TagFix providers: TTML / Word LRC / LRC)
// ---------------------------------------------------------------------------

function formatLrcTime(seconds) {
  const sec = Math.max(0, Number(seconds) || 0);
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const mm = String(mins).padStart(2, "0");
  const ss = rem.toFixed(2).padStart(5, "0");
  return `[${mm}:${ss}]`;
}

function formatWordTime(seconds) {
  const sec = Math.max(0, Number(seconds) || 0);
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const mm = String(mins).padStart(2, "0");
  const ss = rem.toFixed(2).padStart(5, "0");
  return `<${mm}:${ss}>`;
}

function parseTtmlTime(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (s.endsWith("ms")) {
    const v = Number(s.slice(0, -2));
    return Number.isFinite(v) ? v / 1000 : null;
  }
  if (s.endsWith("s")) {
    const v = Number(s.slice(0, -1));
    return Number.isFinite(v) ? v : null;
  }
  if (s.includes(":")) {
    const parts = s.split(":").map(Number);
    if (parts.some((n) => !Number.isFinite(n))) return null;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
  }
  const v = Number(s);
  return Number.isFinite(v) ? v : null;
}

function unescapeHtml(input) {
  const basic = String(input || "")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&nbsp;", " ");
  return basic.replace(/&#(x?[0-9a-fA-F]+);/g, (full, raw) => {
    const code =
      raw.startsWith("x") || raw.startsWith("X")
        ? parseInt(raw.slice(1), 16)
        : parseInt(raw, 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full;
    try {
      return String.fromCodePoint(code);
    } catch {
      return full;
    }
  });
}

function stripXmlTags(xml) {
  return unescapeHtml(String(xml || "").replace(/<[^>]+>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

function stripLrcTimestamps(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.replace(LRC_TS_STRIP_RE, "").trim())
    .filter(Boolean)
    .join("\n");
}

function classifyLyricsText(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return "missing";
  if (LRC_WORD_TS_RE.test(trimmed)) return "word_synced";
  if (LRC_LINE_TS_RE.test(trimmed)) return "synced";
  return "plain";
}

function ttmlToLrc(ttmlXml) {
  const trimmed = String(ttmlXml || "").trim();
  if (!trimmed || !trimmed.includes("<")) {
    return { wordLrc: "", lineLrc: "", plain: "" };
  }

  const wordLines = [];
  const lineLines = [];
  const plainLines = [];
  let hasWordSpans = false;

  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  const attrBeginRe = /\bbegin\s*=\s*["']([^"']+)["']/i;
  const spanRe = /<span\b([^>]*)>([\s\S]*?)<\/span>/gi;

  let pMatch;
  while ((pMatch = pRe.exec(trimmed)) !== null) {
    const pAttrs = pMatch[1] || "";
    const pBody = pMatch[2] || "";
    const pBegin = parseTtmlTime(attrBeginRe.exec(pAttrs)?.[1]);

    const timedSpans = [];
    spanRe.lastIndex = 0;
    let sMatch;
    while ((sMatch = spanRe.exec(pBody)) !== null) {
      const sBeginRaw = attrBeginRe.exec(sMatch[1] || "")?.[1];
      if (!sBeginRaw) continue;
      const txt = stripXmlTags(sMatch[2]);
      if (txt) {
        timedSpans.push({ time: parseTtmlTime(sBeginRaw), text: txt });
      }
    }

    if (timedSpans.length) {
      hasWordSpans = true;
      const lineStart = pBegin ?? timedSpans[0].time;
      if (lineStart == null) continue;
      const wordChunks = [];
      const plainChunks = [];
      for (const sp of timedSpans) {
        wordChunks.push(
          sp.time != null ? `${formatWordTime(sp.time)}${sp.text}` : sp.text,
        );
        plainChunks.push(sp.text);
      }
      if (plainChunks.length) {
        const plainJoined = plainChunks.join(" ");
        wordLines.push(`${formatLrcTime(lineStart)} ${wordChunks.join(" ")}`);
        lineLines.push(`${formatLrcTime(lineStart)} ${plainJoined}`);
        plainLines.push(plainJoined);
      }
    } else {
      const fullText = stripXmlTags(pBody);
      if (!fullText) continue;
      plainLines.push(fullText);
      if (pBegin != null) {
        const line = `${formatLrcTime(pBegin)} ${fullText}`;
        lineLines.push(line);
        wordLines.push(line);
      }
    }
  }

  return {
    wordLrc: hasWordSpans ? wordLines.join("\n") : "",
    lineLrc: lineLines.join("\n"),
    plain: plainLines.join("\n"),
  };
}

function lyricsplusJsonToLrc(payload) {
  const items = Array.isArray(payload?.lyrics) ? payload.lyrics : [];
  if (!items.length) return { wordLrc: "", lineLrc: "", plain: "" };

  const wordLines = [];
  const lineLines = [];
  const plainLines = [];
  let hasWords = false;

  for (const obj of items) {
    if (!obj || typeof obj !== "object") continue;
    const lineSec = typeof obj.time === "number" ? obj.time / 1000 : null;
    const text = String(obj.text || "").trim();
    const syls = Array.isArray(obj.syllabus)
      ? obj.syllabus
      : Array.isArray(obj.words)
        ? obj.words
        : null;

    if (syls && syls.length) {
      const wordChunks = [];
      const plainChunks = [];
      for (const sobj of syls) {
        if (!sobj || typeof sobj !== "object") continue;
        const wTxt = String(sobj.text || "").trim();
        if (!wTxt) continue;
        if (typeof sobj.time === "number") {
          hasWords = true;
          wordChunks.push(`${formatWordTime(sobj.time / 1000)}${wTxt}`);
        } else {
          wordChunks.push(wTxt);
        }
        plainChunks.push(wTxt);
      }
      if (plainChunks.length) {
        const joined = text || plainChunks.join(" ");
        plainLines.push(joined);
        if (lineSec != null) {
          lineLines.push(`${formatLrcTime(lineSec)} ${joined}`);
          wordLines.push(`${formatLrcTime(lineSec)} ${wordChunks.join(" ")}`);
        }
        continue;
      }
    }

    if (text) {
      plainLines.push(text);
      if (lineSec != null) {
        const line = `${formatLrcTime(lineSec)} ${text}`;
        lineLines.push(line);
        wordLines.push(line);
      }
    }
  }

  return {
    wordLrc: hasWords ? wordLines.join("\n") : "",
    lineLrc: lineLines.join("\n"),
    plain: plainLines.join("\n"),
  };
}

function buildLyricsCandidate(providerId, wordLrc, lineLrc, plain) {
  const w = String(wordLrc || "").trim();
  const l = String(lineLrc || "").trim();
  const p = String(plain || "").trim();

  if (w) {
    return {
      providerId,
      timing: "word_synced",
      lyrics: w,
      lineLyrics: l,
      plainLyrics: p || stripLrcTimestamps(l || w),
    };
  }
  if (l) {
    const cls = classifyLyricsText(l);
    return {
      providerId,
      timing: cls !== "missing" ? cls : "synced",
      lyrics: l,
      lineLyrics: l,
      plainLyrics: p || stripLrcTimestamps(l),
    };
  }
  if (p) {
    return {
      providerId,
      timing: "plain",
      lyrics: p,
      lineLyrics: "",
      plainLyrics: p,
    };
  }
  return null;
}

function scoreLyricsHit(qTitle, qArtist, qDurSec, candTitle, candArtist, candDurSec) {
  const tSim = qTitle && candTitle ? textSimilarity(qTitle, candTitle) : 0;
  const aSim = qArtist && candArtist ? textSimilarity(qArtist, candArtist) : 0.5;
  let score = 0.6 * tSim + 0.4 * aSim;
  if (qDurSec > 0 && candDurSec > 0) {
    const diff = Math.abs(qDurSec - candDurSec);
    if (diff <= 3) score += 0.15;
    else if (diff > 15) score -= 0.2;
  }
  return score;
}

async function lyricsFetch(url, params = null, referer = null) {
  try {
    const targetUrl = params ? `${url}?${new URLSearchParams(params)}` : url;
    const headers = {
      "User-Agent": LYRICS_USER_AGENT,
      Accept: "application/json, text/plain, application/xml, */*",
    };
    if (referer) headers.Referer = referer;
    return await fetch(targetUrl, {
      headers,
      signal: AbortSignal.timeout(LYRICS_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
}

async function fetchLyricsLrclib({ title, artist, album, durationSec }) {
  const getParams = { track_name: title, artist_name: artist };
  if (album) getParams.album_name = album;
  if (durationSec > 0) getParams.duration = String(Math.round(durationSec));

  const r1 = await lyricsFetch("https://lrclib.net/api/get", getParams);
  if (r1?.status === 200) {
    try {
      const data = await r1.json();
      if (!data?.instrumental) {
        const cand = buildLyricsCandidate(
          "lrclib",
          "",
          data?.syncedLyrics,
          data?.plainLyrics,
        );
        if (cand) return cand;
      }
    } catch {}
  }

  const r2 = await lyricsFetch("https://lrclib.net/api/search", {
    track_name: title,
    artist_name: artist,
  });
  if (r2?.status !== 200) return null;
  let items;
  try {
    items = await r2.json();
  } catch {
    return null;
  }
  if (!Array.isArray(items)) return null;

  let best = null;
  let bestRank = -1;
  for (const item of items) {
    if (item?.instrumental) continue;
    const synced = String(item?.syncedLyrics || "").trim();
    const plain = String(item?.plainLyrics || "").trim();
    if (!synced && !plain) continue;
    let sc = scoreLyricsHit(
      title,
      artist,
      durationSec,
      item?.trackName || "",
      item?.artistName || "",
      Number(item?.duration || 0),
    );
    if (synced) sc += 0.25;
    if (sc > bestRank) {
      bestRank = sc;
      best = item;
    }
  }
  if (!best || bestRank < 0.45) return null;
  return buildLyricsCandidate("lrclib", "", best.syncedLyrics, best.plainLyrics);
}

async function fetchLyricsLrcred({ title, artist, durationSec, isrc }) {
  const tryTtml = async (url) => {
    const r = await lyricsFetch(url);
    if (r?.status !== 200) return null;
    const txt = (await r.text().catch(() => "")).trim();
    if (!txt) return null;
    const { wordLrc, lineLrc, plain } = ttmlToLrc(txt);
    return buildLyricsCandidate("lrcred", wordLrc, lineLrc, plain);
  };

  if (isrc) {
    const c = await tryTtml(`https://lrc.red/s/${isrc.toUpperCase()}.ttml`);
    if (c) return c;
  }

  const r = await lyricsFetch("https://lrc.red/search.json", {
    q: `${artist} ${title}`.trim(),
  });
  if (r?.status !== 200) return null;
  let data;
  try {
    data = await r.json();
  } catch {
    return null;
  }
  const hits = Array.isArray(data?.hits)
    ? data.hits
    : Array.isArray(data)
      ? data
      : [];
  let best = null;
  let bestRank = -1;
  for (const hit of hits) {
    const sc = scoreLyricsHit(
      title,
      artist,
      durationSec,
      hit?.title || hit?.name || "",
      hit?.artist || "",
      Number(hit?.duration || 0),
    );
    if (sc > bestRank) {
      bestRank = sc;
      best = hit;
    }
  }
  if (!best || bestRank < 0.45) return null;

  const ttmlPath = String(best.ttml || best.url || "").trim();
  const hitIsrc = String(best.isrc || "")
    .trim()
    .toUpperCase();
  const ttmlUrl = ttmlPath.startsWith("http")
    ? ttmlPath
    : ttmlPath.startsWith("/")
      ? `https://lrc.red${ttmlPath}`
      : hitIsrc
        ? `https://lrc.red/s/${hitIsrc}.ttml`
        : "";
  if (!ttmlUrl) return null;
  return tryTtml(ttmlUrl);
}

async function fetchLyricsYoulyplus(providerId, source, { title, artist, album, durationSec, isrc }) {
  const params = { title, artist };
  if (album) params.album = album;
  if (durationSec > 0) params.duration = String(Math.round(durationSec));
  if (isrc) params.isrc = isrc;
  if (source) params.source = source;

  const endpoints = [
    "https://lyricsplus.binimum.org/v2/lyrics/get",
    "https://lyricsplus.prjktla.my.id/v2/lyrics/get",
    "https://lyricsplus-seven.vercel.app/v2/lyrics/get",
  ];

  for (const url of endpoints) {
    const r = await lyricsFetch(url, params);
    if (r?.status !== 200) continue;
    let data;
    try {
      data = await r.json();
    } catch {
      continue;
    }
    let parsed = lyricsplusJsonToLrc(data);
    if (!parsed.wordLrc && !parsed.lineLrc && !parsed.plain && typeof data?.ttml === "string") {
      parsed = ttmlToLrc(data.ttml);
    }
    const cand = buildLyricsCandidate(
      providerId,
      parsed.wordLrc,
      parsed.lineLrc,
      parsed.plain,
    );
    if (cand) return cand;
  }
  return null;
}

async function fetchLyricsBetterlyrics({ title, artist, album, durationSec }) {
  const params = { s: title, a: artist };
  if (album) params.al = album;
  if (durationSec > 0) params.d = String(Math.round(durationSec));

  const endpoints = [
    "https://lyrics-api.boidu.dev/getLyrics",
    "https://api.betterlyrics.org/getLyrics",
  ];

  for (const url of endpoints) {
    const r = await lyricsFetch(url, params);
    if (r?.status !== 200) continue;
    const text = (await r.text().catch(() => "")).trim();
    if (!text) continue;

    let ttmlStr = "";
    let lrcStr = "";
    if (text.startsWith("{")) {
      try {
        const data = JSON.parse(text);
        ttmlStr = String(data?.ttml || "");
        lrcStr = String(data?.lrc || data?.lyrics || "");
      } catch {}
    } else if (text.startsWith("<")) {
      ttmlStr = text;
    } else {
      lrcStr = text;
    }

    if (ttmlStr) {
      const { wordLrc, lineLrc, plain } = ttmlToLrc(ttmlStr);
      const c = buildLyricsCandidate("betterlyrics", wordLrc, lineLrc, plain);
      if (c) return c;
    }
    if (lrcStr) {
      const cls = classifyLyricsText(lrcStr);
      const c = buildLyricsCandidate(
        "betterlyrics",
        cls === "word_synced" ? lrcStr : "",
        cls === "synced" ? lrcStr : "",
        cls === "plain" ? lrcStr : "",
      );
      if (c) return c;
    }
  }
  return null;
}

async function fetchLyricsUnison({ title, artist, album }) {
  const params = { song: title, artist };
  if (album) params.album = album;
  const r = await lyricsFetch("https://unison.betterlyrics.org/lyrics", params);
  if (r?.status !== 200) return null;
  const text = (await r.text().catch(() => "")).trim();
  if (!text) return null;

  let rawLyrics = text;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      const data = parsed?.data && typeof parsed.data === "object" ? parsed.data : parsed;
      rawLyrics = String(data?.ttml || data?.lyrics || data?.lrc || "").trim();
    } catch (err) {
      console.warn(`JSON invalido en Unison Lyrics: ${err.message}`);
      return null;
    }
  }
  if (!rawLyrics) return null;
  if (rawLyrics.startsWith("<")) {
    const { wordLrc, lineLrc, plain } = ttmlToLrc(rawLyrics);
    return buildLyricsCandidate("unison", wordLrc, lineLrc, plain);
  }
  const cls = classifyLyricsText(rawLyrics);
  return buildLyricsCandidate(
    "unison",
    cls === "word_synced" ? rawLyrics : "",
    cls === "synced" ? rawLyrics : "",
    cls === "plain" ? rawLyrics : "",
  );
}

async function fetchLyricsNetease({ title, artist, durationSec }) {
  const r = await lyricsFetch(
    "https://music.163.com/api/cloudsearch/pc",
    { s: `${title} ${artist}`.trim(), type: "1", limit: "5" },
    "https://music.163.com/",
  );
  if (r?.status !== 200) return null;
  let data;
  try {
    data = await r.json();
  } catch {
    return null;
  }
  const songs = Array.isArray(data?.result?.songs) ? data.result.songs : [];
  let best = null;
  let bestRank = -1;
  for (const s of songs) {
    if (s?.id == null) continue;
    const rawArts = Array.isArray(s.ar) ? s.ar : Array.isArray(s.artists) ? s.artists : [];
    const sArtist = rawArts.map((a) => a?.name).filter(Boolean).join(", ");
    const durS = Number(s.dt || s.duration || 0) / 1000;
    const sc = scoreLyricsHit(title, artist, durationSec, s.name || "", sArtist, durS);
    if (sc > bestRank) {
      bestRank = sc;
      best = s;
    }
  }
  if (!best || bestRank < 0.45) return null;

  const lr = await lyricsFetch(
    "https://music.163.com/api/song/lyric",
    { id: String(best.id), lv: "-1", tv: "-1" },
    "https://music.163.com/",
  );
  if (lr?.status !== 200) return null;
  let ldata;
  try {
    ldata = await lr.json();
  } catch {
    return null;
  }
  const rawLrc = String(ldata?.lrc?.lyric || "").trim();
  if (!rawLrc) return null;
  const cls = classifyLyricsText(rawLrc);
  return buildLyricsCandidate(
    "netease",
    cls === "word_synced" ? rawLrc : "",
    cls === "synced" ? rawLrc : "",
    cls === "plain" ? rawLrc : "",
  );
}

async function fetchLyricsQqmusic({ title, artist, durationSec }) {
  const r = await lyricsFetch(
    "https://c.y.qq.com/soso/fcgi-bin/client_search_cp",
    { w: `${title} ${artist}`.trim(), format: "json", n: "5" },
    "https://y.qq.com/",
  );
  if (r?.status !== 200) return null;
  let data;
  try {
    data = await r.json();
  } catch {
    return null;
  }
  const songs = Array.isArray(data?.data?.song?.list) ? data.data.song.list : [];
  let best = null;
  let bestRank = -1;
  for (const s of songs) {
    if (!s?.songmid) continue;
    const sArtist = (Array.isArray(s.singer) ? s.singer : [])
      .map((a) => a?.name)
      .filter(Boolean)
      .join(", ");
    const sc = scoreLyricsHit(
      title,
      artist,
      durationSec,
      s.songname || "",
      sArtist,
      Number(s.interval || 0),
    );
    if (sc > bestRank) {
      bestRank = sc;
      best = s;
    }
  }
  if (!best || bestRank < 0.45) return null;

  const lr = await lyricsFetch(
    "https://i.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg",
    { songmid: String(best.songmid), format: "json", g_tk: "5381", loginUin: "0" },
    "https://y.qq.com/",
  );
  if (lr?.status !== 200) return null;
  let ldata;
  try {
    ldata = await lr.json();
  } catch {
    return null;
  }
  const b64 = String(ldata?.lyric || "").trim();
  if (!b64) return null;
  const decoded = unescapeHtml(Buffer.from(b64, "base64").toString("utf8")).trim();
  if (!decoded) return null;
  const cls = classifyLyricsText(decoded);
  return buildLyricsCandidate(
    "qqmusic",
    cls === "word_synced" ? decoded : "",
    cls === "synced" ? decoded : "",
    cls === "plain" ? decoded : "",
  );
}

async function fetchLyricsKugou({ title, artist, durationSec }) {
  const r = await lyricsFetch("http://mobileservice.kugou.com/api/v3/search/song", {
    format: "json",
    keyword: `${artist} ${title}`.trim(),
    page: "1",
    pagesize: "5",
  });
  if (r?.status !== 200) return null;
  let data;
  try {
    data = await r.json();
  } catch {
    return null;
  }
  const songs = Array.isArray(data?.data?.info) ? data.data.info : [];
  let best = null;
  let bestRank = -1;
  for (const s of songs) {
    if (!s?.hash) continue;
    const sc = scoreLyricsHit(
      title,
      artist,
      durationSec,
      s.songname || "",
      s.singername || "",
      Number(s.duration || 0),
    );
    if (sc > bestRank) {
      bestRank = sc;
      best = s;
    }
  }
  if (!best || bestRank < 0.45) return null;

  const durMs = Math.round((Number(best.duration || durationSec) || 0) * 1000);
  const kw = `${artist} - ${title}`.replace(/^[\s-]+|[\s-]+$/g, "");
  const cr = await lyricsFetch("http://krcs.kugou.com/search", {
    ver: "1",
    man: "yes",
    client: "mobi",
    keyword: kw,
    duration: String(durMs),
    hash: String(best.hash),
  });
  if (cr?.status !== 200) return null;
  let cdata;
  try {
    cdata = await cr.json();
  } catch {
    return null;
  }
  const top = Array.isArray(cdata?.candidates) ? cdata.candidates[0] : null;
  if (!top?.id || !top?.accesskey) return null;

  const dr = await lyricsFetch("http://lyrics.kugou.com/download", {
    ver: "1",
    client: "pc",
    id: String(top.id),
    accesskey: String(top.accesskey),
    fmt: "lrc",
    charset: "utf8",
  });
  if (dr?.status !== 200) return null;
  let ddata;
  try {
    ddata = await dr.json();
  } catch {
    return null;
  }
  const b64 = String(ddata?.content || "").trim();
  if (!b64) return null;
  const decoded = Buffer.from(b64, "base64").toString("utf8").trim();
  if (!decoded) return null;
  const cls = classifyLyricsText(decoded);
  return buildLyricsCandidate(
    "kugou",
    cls === "word_synced" ? decoded : "",
    cls === "synced" ? decoded : "",
    cls === "plain" ? decoded : "",
  );
}

async function fetchLyricsFromProvider(providerId, query) {
  const key = `lyrics:${providerId}:${normalizeText(query.artist)}:${normalizeText(query.title)}`;
  const cached = spotifyClient.getCached(key);
  if (cached !== null) {
    return cached.found ? cached.cand : null;
  }

  let cand = null;
  switch (providerId) {
    case "applemusic":
      cand = await fetchLyricsYoulyplus("applemusic", "apple", query);
      break;
    case "lyricsplus":
      cand = await fetchLyricsYoulyplus("lyricsplus", null, query);
      break;
    case "lrcred":
      cand = await fetchLyricsLrcred(query);
      break;
    case "betterlyrics":
      cand = await fetchLyricsBetterlyrics(query);
      break;
    case "unison":
      cand = await fetchLyricsUnison(query);
      break;
    case "lrclib":
      cand = await fetchLyricsLrclib(query);
      break;
    case "netease":
      cand = await fetchLyricsNetease(query);
      break;
    case "qqmusic":
      cand = await fetchLyricsQqmusic(query);
      break;
    case "kugou":
      cand = await fetchLyricsKugou(query);
      break;
    default:
      return null;
  }

  if (cand && Buffer.byteLength(cand.lyrics, "utf8") <= MAX_LYRICS_BYTES) {
    spotifyClient.setCached(key, { found: true, cand }, ALBUM_CACHE_TTL_MS);
    return cand;
  }
  spotifyClient.setCached(key, { found: false }, LYRICS_MISS_TTL_MS);
  return null;
}

async function resolveBestLyrics(query, providers = DEFAULT_LYRICS_PROVIDERS) {
  const cleanTitle = String(query.title || "").trim();
  if (!cleanTitle) return null;
  const cleanQuery = {
    title: cleanTitle,
    artist: String(query.artist || "").trim(),
    album: String(query.album || "").trim(),
    durationSec: Number(query.durationMs || 0) / 1000,
    isrc: String(query.isrc || "").trim(),
  };

  const rankOf = (t) => (t === "word_synced" ? 3 : t === "synced" ? 2 : 1);
  let best = null;
  let bestRank = 0;

  for (const pid of providers) {
    const cand = await fetchLyricsFromProvider(pid, cleanQuery);
    if (!cand) continue;
    const rk = rankOf(cand.timing);
    if (rk > bestRank) {
      bestRank = rk;
      best = cand;
    }
    if (cand.timing === "word_synced") {
      return cand;
    }
  }
  return best;
}

function getExistingDiskLyrics(diskTags) {
  for (const [k, v] of Object.entries(diskTags || {})) {
    if ((k === "lyrics" || k.startsWith("lyrics-") || k === "unsyncedlyrics") && v) {
      return v;
    }
  }
  return "";
}

async function writeLrcSidecar(audioFilePath, lyricsText) {
  if (!lyricsText) return;
  const ext = path.extname(audioFilePath);
  const lrcPath = audioFilePath.slice(0, -ext.length) + ".lrc";
  const tmp = `${lrcPath}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, lyricsText, "utf8");
  await fs.rename(tmp, lrcPath);
}

// ---------------------------------------------------------------------------
// FFmpeg audio tag reader & atomic lossless writer (no ffprobe required)
// ---------------------------------------------------------------------------

function unescapeFfmetadata(value) {
  return value.replace(/\\([=;#\\\n])/g, "$1");
}

function parseFfmetadata(text) {
  const tags = {};
  const lines = String(text || "").split(/\r?\n/);
  let inSection = false;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inSection = true;
      continue;
    }
    if (inSection) continue; // Only global/file tags before [CHAPTER]/[STREAM]

    // Handle multi-line escaped values
    while (line.endsWith("\\") && !line.endsWith("\\\\") && i + 1 < lines.length) {
      line = line.slice(0, -1) + "\n" + lines[++i];
    }

    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim().toLowerCase();
    const v = unescapeFfmetadata(line.slice(eq + 1)).trim();
    if (k && v && tags[k] === undefined) {
      tags[k] = v;
    }
  }
  return tags;
}

function parseDurationFromStderr(stderr) {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(stderr || ""));
  if (!m) return 0;
  const hrs = Number(m[1]);
  const mins = Number(m[2]);
  const secs = Number(m[3]);
  return Math.round((hrs * 3600 + mins * 60 + secs) * 1000);
}

async function readAudioTags(ffmpegPath, filePath) {
  try {
    const { stdout, stderr } = await execFileAsync(
      ffmpegPath,
      ["-hide_banner", "-i", filePath, "-f", "ffmetadata", "-"],
      {
        timeout: FFMPEG_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    const tags = parseFfmetadata(stdout);
    const durationMs = parseDurationFromStderr(stderr);
    return { tags, durationMs };
  } catch (err) {
    // Fallback if ffmpeg wrote ffmetadata to stdout before non-zero exit
    const tags = parseFfmetadata(err?.stdout || "");
    const durationMs = parseDurationFromStderr(err?.stderr || "");
    if (!Object.keys(tags).length && !durationMs) {
      console.warn(
        `Error leyendo tags previos con ffmpeg en ${path.basename(filePath)}: ${err?.message || "desconocido"}`,
      );
    }
    return { tags, durationMs };
  }
}

function buildTargetTags(match, separator) {
  const artistList = match.artists?.length
    ? match.artists
    : match.artist
      ? [match.artist]
      : [];
  const albumArtistList = match.albumArtists?.length
    ? match.albumArtists
    : match.albumArtist
      ? [match.albumArtist]
      : artistList.slice(0, 1);

  return {
    title: match.title || "",
    artist: artistList.join(separator),
    album_artist: albumArtistList.join(separator),
    album: match.album || "",
    date: match.year ? String(match.year) : "",
    trackNumber: match.trackNumber || null,
    totalTracks: match.totalTracks || null,
  };
}

function normalizeTrackNum(raw) {
  const m = /^(\d+)/.exec(String(raw || "").trim());
  return m ? Number(m[1]) : null;
}

function needsTagUpdate(existingTags, target, embedCover) {
  if (embedCover) return true;
  if (target.title && (existingTags.title || "") !== target.title) return true;
  if (target.artist && (existingTags.artist || "") !== target.artist) return true;
  if (
    target.album_artist &&
    (existingTags.album_artist || existingTags.albumartist || "") !==
      target.album_artist
  ) {
    return true;
  }
  if (target.album && (existingTags.album || "") !== target.album) return true;
  if (target.date) {
    const curYear = YEAR_RE.exec(existingTags.date || existingTags.year || "")?.[0] || "";
    if (curYear !== target.date) return true;
  }
  if (
    target.trackNumber &&
    normalizeTrackNum(existingTags.track || existingTags.tracknumber) !==
      target.trackNumber
  ) {
    return true;
  }
  return false;
}

function buildMetadataArgs(ext, target) {
  const args = [];
  const add = (k, v) => {
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      args.push("-metadata", `${k}=${String(v).trim()}`);
    }
  };

  add("title", target.title);
  add("artist", target.artist);
  add("album_artist", target.album_artist);
  add("album", target.album);
  add("date", target.date);

  if (target.trackNumber) {
    if (VORBIS_STYLE_EXTS.has(ext)) {
      add("track", String(target.trackNumber));
      if (target.totalTracks) add("tracktotal", String(target.totalTracks));
    } else if (target.totalTracks) {
      add("track", `${target.trackNumber}/${target.totalTracks}`);
    } else {
      add("track", String(target.trackNumber));
    }
  }

  if (target.lyrics) {
    const lyricKey = VORBIS_STYLE_EXTS.has(ext) ? "LYRICS" : "lyrics";
    args.push("-metadata", `${lyricKey}=${target.lyrics}`);
  }

  return args;
}

function buildContainerArgs(ext) {
  if (ext === ".mp3") return ["-id3v2_version", "3"];
  if (ext === ".m4a" || ext === ".mp4" || ext === ".m4b") {
    return ["-movflags", "+faststart"];
  }
  return [];
}

async function runFfmpegAtomicWrite({
  ffmpegPath,
  filePath,
  ext,
  target,
  cover,
  dataFolder,
}) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath, ext);
  const token = randomBytes(5).toString("hex");
  const tempAudio = path.join(dir, `.${base}.tagfix-${token}${ext}`);
  const metaArgs = buildMetadataArgs(ext, target);
  const containerArgs = buildContainerArgs(ext);

  let coverTempPath = null;
  const runWrite = async (withCover) => {
    let args;
    if (withCover && cover && COVER_SUPPORTED_EXTS.has(ext)) {
      coverTempPath = path.join(
        dataFolder || dir,
        `.cover-${token}${cover.ext}`,
      );
      await fs.writeFile(coverTempPath, cover.buffer);
      args = [
        "-y",
        "-v",
        "error",
        "-i",
        filePath,
        "-i",
        coverTempPath,
        "-map",
        "0:a",
        "-map",
        "1:v:0",
        "-map_metadata",
        "0",
        "-c:a",
        "copy",
        "-c:v",
        "copy",
        "-disposition:v:0",
        "attached_pic",
        "-metadata:s:v",
        "title=Album cover",
        "-metadata:s:v",
        "comment=Cover (front)",
        ...metaArgs,
        ...containerArgs,
        tempAudio,
      ];
    } else {
      args = [
        "-y",
        "-v",
        "error",
        "-i",
        filePath,
        "-map",
        "0",
        "-map_metadata",
        "0",
        "-c",
        "copy",
        ...metaArgs,
        ...containerArgs,
        tempAudio,
      ];
    }

    await execFileAsync(ffmpegPath, args, {
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });

    const stat = await fs.stat(tempAudio);
    if (!stat.isFile() || stat.size < 128) {
      throw new Error("El archivo temporal generado por ffmpeg esta vacio");
    }
    await fs.rename(tempAudio, filePath);
  };

  try {
    if (cover && COVER_SUPPORTED_EXTS.has(ext)) {
      try {
        await runWrite(true);
        return { coverApplied: true };
      } catch (coverErr) {
        // Fallback: never lose text tag fixes if cover stream copy failed
        await fs.rm(tempAudio, { force: true }).catch(() => {});
        console.warn(
          `No se pudo incrustar portada en ${path.basename(filePath)} (${coverErr.message}); aplicando solo etiquetas de texto.`,
        );
        await runWrite(false);
        return { coverApplied: false };
      }
    } else {
      await runWrite(false);
      return { coverApplied: false };
    }
  } finally {
    await fs.rm(tempAudio, { force: true }).catch(() => {});
    if (coverTempPath) {
      await fs.rm(coverTempPath, { force: true }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// Persistent Queue & Immediate Background Drain Engine
// ---------------------------------------------------------------------------

async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(tmp, filePath);
}

function resolveTrackPath(rawPath, libraryFolder) {
  if (!rawPath || typeof rawPath !== "string") return null;
  if (path.isAbsolute(rawPath)) return rawPath;
  if (!libraryFolder) return path.resolve(rawPath);
  return path.resolve(libraryFolder, rawPath);
}

async function fileExists(p) {
  if (!p) return false;
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function moveFileSafe(src, dst) {
  if (src === dst) return;
  await fs.mkdir(path.dirname(dst), { recursive: true });
  try {
    await fs.rename(src, dst);
    return;
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
  }
  // Cross-volume safe move (e.g. Docker /music <-> /config)
  const tmp = `${dst}.mv-${randomBytes(4).toString("hex")}.tmp`;
  try {
    const srcStat = await fs.stat(src);
    await fs.copyFile(src, tmp);
    const tmpStat = await fs.stat(tmp);
    if (tmpStat.size !== srcStat.size) {
      throw new Error("Tamano inconsistente al mover archivo entre volumenes");
    }
    await fs.rename(tmp, dst);
    await fs.unlink(src).catch(() => {});
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function makeStagedPath(dataFolder, originalPath) {
  const ext = path.extname(originalPath).toLowerCase();
  const base = path
    .basename(originalPath, ext)
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .slice(0, 40);
  return path.join(
    dataFolder,
    "staging",
    `${randomBytes(5).toString("hex")}-${base}${ext}`,
  );
}

const spotifyClient = new SpotifyClient();
let queueLock = Promise.resolve();
let activeDrainPromise = null;
let drainTimer = null;
let refreshTimer = null;
let pendingRefreshApi = null;
let latestContext = null;
let shuttingDown = false;

function handleShutdownSignal() {
  shuttingDown = true;
  if (refreshTimer && pendingRefreshApi) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
    const apiToFlush = pendingRefreshApi;
    pendingRefreshApi = null;
    void triggerLibraryRefresh(apiToFlush);
  }
}

process.on("disconnect", handleShutdownSignal);
process.on("SIGTERM", handleShutdownSignal);

function withQueueLock(fn) {
  const next = queueLock.then(fn, fn);
  queueLock = next.catch(() => {});
  return next;
}

function queueFilePath(dataFolder) {
  return path.join(dataFolder, "queue.json");
}

async function readQueue(dataFolder) {
  try {
    const raw = await fs.readFile(queueFilePath(dataFolder), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function enqueueTrack(dataFolder, item) {
  return withQueueLock(async () => {
    const queue = await readQueue(dataFolder);
    const idx = queue.findIndex((q) => q.filePath === item.filePath);
    if (idx >= 0) {
      queue[idx] = { ...queue[idx], ...item, retries: 0 };
    } else {
      queue.push({ ...item, retries: 0, enqueuedAt: Date.now() });
    }
    await writeJsonAtomic(queueFilePath(dataFolder), queue);
    return queue.length;
  });
}

async function updateQueueItem(dataFolder, filePath, patch) {
  return withQueueLock(async () => {
    const queue = await readQueue(dataFolder);
    const idx = queue.findIndex((q) => q.filePath === filePath);
    if (idx < 0) return;
    queue[idx] = { ...queue[idx], ...patch };
    await writeJsonAtomic(queueFilePath(dataFolder), queue);
  });
}

async function peekQueueHead(dataFolder) {
  return withQueueLock(async () => {
    const queue = await readQueue(dataFolder);
    return queue[0] || null;
  });
}

async function popOrRequeue(dataFolder, filePath, retryError = null) {
  return withQueueLock(async () => {
    const queue = await readQueue(dataFolder);
    const idx = queue.findIndex((q) => q.filePath === filePath);
    if (idx < 0) return { remaining: queue.length, exhausted: false };

    if (retryError && (queue[idx].retries || 0) + 1 < MAX_QUEUE_RETRIES) {
      const item = queue.splice(idx, 1)[0];
      item.retries = (item.retries || 0) + 1;
      item.lastError = String(retryError);
      queue.push(item);
      await writeJsonAtomic(queueFilePath(dataFolder), queue);
      return { remaining: queue.length, exhausted: false };
    }

    const removed = queue.splice(idx, 1)[0];
    await writeJsonAtomic(queueFilePath(dataFolder), queue);
    return {
      remaining: queue.length,
      exhausted: Boolean(retryError),
      removed,
    };
  });
}

async function locateAndStageItem(item, ctx) {
  // 1. Already isolated in staging folder (e.g. recovered after server shutdown)
  if (item.stagedPath && (await fileExists(item.stagedPath))) {
    return {
      workPath: item.stagedPath,
      restoreTarget: item.restoreTarget || item.filePath,
      staged: true,
    };
  }

  // 2. Still at its original download path
  let sourcePath = null;
  let restoreTarget = item.filePath;
  if (await fileExists(item.filePath)) {
    sourcePath = item.filePath;
  } else if (ctx.libraryFolder) {
    // 3. Fallback: external cleanup script already moved the file to libraryFolder root
    const rootCandidate = path.join(
      ctx.libraryFolder,
      path.basename(item.filePath),
    );
    if (rootCandidate !== item.filePath && (await fileExists(rootCandidate))) {
      sourcePath = rootCandidate;
      restoreTarget = rootCandidate;
      console.log(
        `Archivo encontrado en carpeta raiz tras movimiento externo: ${path.basename(rootCandidate)}`,
      );
    }
  }

  if (!sourcePath) return null;

  // Isolate into dataFolder/staging before processing
  if (ctx.dataFolder) {
    const stagedPath = makeStagedPath(ctx.dataFolder, sourcePath);
    await updateQueueItem(ctx.dataFolder, item.filePath, {
      stagedPath,
      restoreTarget,
    });
    item.stagedPath = stagedPath;
    item.restoreTarget = restoreTarget;
    try {
      await moveFileSafe(sourcePath, stagedPath);
      return { workPath: stagedPath, restoreTarget, staged: true };
    } catch (err) {
      console.warn(
        `No se pudo aislar ${path.basename(sourcePath)} en staging (${err.message}); procesando en su ruta actual.`,
      );
      await updateQueueItem(ctx.dataFolder, item.filePath, {
        stagedPath: null,
        restoreTarget,
      });
      item.stagedPath = null;
    }
  }

  return { workPath: sourcePath, restoreTarget, staged: false };
}

async function restoreStagedFile(item) {
  if (!item?.stagedPath) return;
  const target = item.restoreTarget || item.filePath;
  if (await fileExists(item.stagedPath)) {
    await moveFileSafe(item.stagedPath, target);
  }
}

async function processSingleItem(item, ctx, cfg) {
  const originalPath = item.filePath;
  const ext = path.extname(originalPath).toLowerCase();
  if (!SUPPORTED_AUDIO_EXTS.has(ext)) {
    await restoreStagedFile(item).catch(() => {});
    console.log(
      `Omitido (formato no soportado ${ext || "sin ext"}): ${originalPath}`,
    );
    return { status: "skipped" };
  }

  const located = await locateAndStageItem(item, ctx);
  if (!located) {
    console.warn(`Omitido (archivo no encontrado en disco): ${originalPath}`);
    return { status: "skipped" };
  }

  const { workPath, restoreTarget, staged } = located;
  const finalizeRestore = async () => {
    if (staged && (await fileExists(workPath))) {
      await moveFileSafe(workPath, restoreTarget);
    }
  };

  const { tags: diskTags, durationMs } = await readAudioTags(
    cfg.ffmpegPath,
    workPath,
  );

  const trackInfo = {
    title: item.title || diskTags.title || path.basename(originalPath, ext),
    artist: item.artist || diskTags.artist || diskTags.album_artist || "",
    album: item.album || diskTags.album || "",
    isrc: diskTags.isrc || diskTags.tsrc || "",
    durationMs,
  };

  if (!trackInfo.title) {
    await finalizeRestore();
    console.warn(`Omitido (sin titulo para buscar en Spotify): ${originalPath}`);
    return { status: "skipped" };
  }

  const lookup = await spotifyClient.searchTrack({
    title: trackInfo.title,
    artist: trackInfo.artist,
    album: trackInfo.album,
    isrc: trackInfo.isrc,
    preferAlbumVersions: cfg.preferAlbumVersions,
  });

  const decision = pickBestMatch(trackInfo, lookup, {
    preferAlbumVersions: cfg.preferAlbumVersions,
    minConfidence: cfg.minConfidence,
    protectedArtists: cfg.protectedArtists,
  });

  if (!decision) {
    await finalizeRestore();
    console.warn(
      `Sin resultados en Spotify para ${path.basename(originalPath)} ("${trackInfo.artist} - ${trackInfo.title}", album="${trackInfo.album}")`,
    );
    return { status: "nomatch" };
  }

  if (decision.rejected) {
    await finalizeRestore();
    console.warn(
      `Coincidencia descartada (${decision.best.score}% < ${cfg.minConfidence}%) para ${path.basename(originalPath)}: local="${trackInfo.artist} - ${trackInfo.title}" vs Spotify="${decision.best.cand.artist} - ${decision.best.cand.title}" [${decision.best.cand.album}]`,
    );
    return { status: "low_confidence" };
  }

  const match = decision.best.cand;
  const target = buildTargetTags(match, cfg.artistSeparator);
  const wantCover = cfg.embedCover;

  let lyricsResult = null;
  if (cfg.embedLyrics || cfg.saveLrcFile) {
    const existingLyrics = getExistingDiskLyrics(diskTags);
    const existingTiming = classifyLyricsText(existingLyrics);
    if (existingTiming !== "word_synced" && existingTiming !== "synced") {
      lyricsResult = await resolveBestLyrics(
        {
          title: target.title || trackInfo.title,
          artist: match.artists?.[0] || target.artist || trackInfo.artist,
          album: target.album || trackInfo.album,
          durationMs: match.durationMs || trackInfo.durationMs,
          isrc: trackInfo.isrc,
        },
        cfg.lyricsProviders,
      );
      if (lyricsResult && cfg.embedLyrics) {
        target.lyrics = lyricsResult.lyrics;
      } else if (!lyricsResult) {
        console.warn(
          `Letra no encontrada para "${target.artist} - ${target.title}" (fuentes probadas: ${cfg.lyricsProviders.join(", ")})`,
        );
      }
    }
  }

  const audioNeedsWrite =
    needsTagUpdate(diskTags, target, wantCover) || Boolean(target.lyrics);

  if (!audioNeedsWrite && !(cfg.saveLrcFile && lyricsResult)) {
    await finalizeRestore();
    console.log(
      `Sin cambios necesarios (${decision.best.score}%): ${path.basename(originalPath)}`,
    );
    return { status: "unchanged" };
  }

  let cover = null;
  if (audioNeedsWrite && wantCover && COVER_SUPPORTED_EXTS.has(ext)) {
    cover = await resolveBestCover(match, cfg);
    if (!cover) {
      console.warn(
        `Portada HD no encontrada (iTunes/Deezer/Spotify) para "${target.artist} - ${target.album || target.title}"`,
      );
    }
  }

  let writeRes = { coverApplied: false };
  if (audioNeedsWrite) {
    writeRes = await runFfmpegAtomicWrite({
      ffmpegPath: cfg.ffmpegPath,
      filePath: workPath,
      ext,
      target,
      cover,
      dataFolder: ctx.dataFolder,
    });
  }

  // Only expose the file back to libraryFolder once tags/cover/lyrics are complete!
  await finalizeRestore();

  if (cfg.saveLrcFile && lyricsResult) {
    await writeLrcSidecar(restoreTarget, lyricsResult.lyrics).catch((lrcErr) => {
      console.warn(
        `No se pudo guardar archivo .lrc para ${path.basename(restoreTarget)}: ${lrcErr.message}`,
      );
    });
  }

  const coverNote =
    writeRes.coverApplied && cover?.source
      ? ` | portada: ${cover.source} (${Math.round(cover.buffer.length / 1024)} KB)`
      : "";
  const lyricsNote = lyricsResult
    ? ` | letra: ${lyricsResult.providerId} (${lyricsResult.timing})`
    : "";
  console.log(
    `Etiquetado (${decision.best.score}%): "${target.artist} - ${target.title}" [${target.album}]${coverNote}${lyricsNote}`,
  );
  return { status: "updated" };
}

async function triggerLibraryRefresh(api) {
  if (!api?.url || !api?.key) return;
  try {
    const resp = await fetch(`${api.url}/library/refresh`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Api-Key": api.key,
      },
      body: JSON.stringify({ mode: "quick" }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok && resp.status !== 404) {
      console.warn(`Aurral /library/refresh respondio HTTP ${resp.status}`);
    } else {
      console.log("Refresco rapido de biblioteca solicitado a Aurral.");
    }
  } catch (err) {
    console.warn(`No se pudo solicitar refresco a Aurral: ${err.message}`);
  }
}

function scheduleDebouncedRefresh(api) {
  if (!api?.url || !api?.key) return;
  pendingRefreshApi = api;
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    const toCall = pendingRefreshApi;
    pendingRefreshApi = null;
    if (toCall) void triggerLibraryRefresh(toCall);
  }, refreshDebounceMs);
}

async function drainQueue(ctx, { immediateRefresh = false } = {}) {
  if (activeDrainPromise) return activeDrainPromise;

  activeDrainPromise = (async () => {
    const cfg = parseConfig(ctx.settings);
    spotifyClient.setDelayMs(cfg.requestDelayMs);
    await spotifyClient.attachCache(ctx.dataFolder);

    let updatedCount = 0;
    let processedThisRun = 0;
    const seenFailedInRun = new Set();

    try {
      while (!shuttingDown) {
        const item = await peekQueueHead(ctx.dataFolder);
        if (!item) break;

        if (seenFailedInRun.has(item.filePath)) {
          // Stop looping on transient failures in this pass; next schedule will retry
          break;
        }

        try {
          const result = await processSingleItem(item, ctx, cfg);
          if (result.status === "updated") updatedCount++;
          await popOrRequeue(ctx.dataFolder, item.filePath, null);
        } catch (err) {
          console.error(
            `Error procesando ${path.basename(item.filePath)}: ${err.message}`,
          );
          seenFailedInRun.add(item.filePath);
          const popRes = await popOrRequeue(
            ctx.dataFolder,
            item.filePath,
            err.message,
          );
          // Safety net: if all retries are exhausted, never trap the song in staging!
          if (popRes.exhausted && popRes.removed) {
            await restoreStagedFile(popRes.removed).catch((rErr) => {
              console.error(
                `No se pudo restaurar archivo desde staging tras agotar reintentos: ${rErr.message}`,
              );
            });
          }
        }
        processedThisRun++;
      }
    } finally {
      await spotifyClient.flushCache();
      if (updatedCount > 0) {
        if (immediateRefresh || shuttingDown) {
          if (refreshTimer) {
            clearTimeout(refreshTimer);
            refreshTimer = null;
          }
          pendingRefreshApi = null;
          await triggerLibraryRefresh(ctx.api);
        } else {
          scheduleDebouncedRefresh(ctx.api);
        }
      }
      if (processedThisRun > 0) {
        console.log(
          `Lote terminado: ${updatedCount} actualizado(s) de ${processedThisRun} procesado(s).`,
        );
      }
      activeDrainPromise = null;
    }

    return { updatedCount, processedThisRun };
  })();

  return activeDrainPromise;
}

function scheduleImmediateDrain(ctx) {
  latestContext = ctx;
  if (drainTimer) clearTimeout(drainTimer);
  drainTimer = setTimeout(() => {
    drainTimer = null;
    if (shuttingDown || !latestContext) return;
    drainQueue(latestContext).catch((err) => {
      console.error(`Error en procesamiento inmediato: ${err.message}`);
    });
  }, DRAIN_DEBOUNCE_MS);
}

// ---------------------------------------------------------------------------
// Aurral Plugin Export
// ---------------------------------------------------------------------------

export default {
  async test({ settings, dataFolder }) {
    const cfg = parseConfig(settings);

    // 1. Verify ffmpeg binary works
    let ffmpegLine = "";
    try {
      const { stdout } = await execFileAsync(cfg.ffmpegPath, ["-version"], {
        timeout: 10_000,
      });
      ffmpegLine = String(stdout || "").split(/\r?\n/)[0]?.trim() || "ffmpeg OK";
    } catch (err) {
      throw new Error(
        `No se pudo ejecutar "${cfg.ffmpegPath}": ${err.message}. Verifica la ruta de ffmpeg.`,
      );
    }

    // 2. Verify anonymous Spotify Web (TOTP v61 + Pathfinder)
    spotifyClient.setDelayMs(cfg.requestDelayMs);
    if (dataFolder) await spotifyClient.attachCache(dataFolder);
    const { matches } = await spotifyClient.searchRaw("Daft Punk Get Lucky", 1);
    if (!matches.length) {
      throw new Error("Spotify respondio pero no devolvio resultados de prueba.");
    }
    await spotifyClient.flushCache();

    return {
      message: `Listo: ${ffmpegLine} | Spotify OK (${matches[0].artist} - ${matches[0].title})`,
    };
  },

  events: {
    async "download.finished"(input) {
      const { track, settings, libraryFolder, dataFolder, api } = input;
      const filePath = resolveTrackPath(track?.path, libraryFolder);
      if (!filePath) return;

      const ext = path.extname(filePath).toLowerCase();
      if (!SUPPORTED_AUDIO_EXTS.has(ext)) return;

      // Write-ahead log + immediate quarantine into dataFolder/staging so
      // Navidrome / Syncthing never see an untagged file if the server shuts down.
      let stagedPath = null;
      if (dataFolder && (await fileExists(filePath))) {
        stagedPath = makeStagedPath(dataFolder, filePath);
      }

      await enqueueTrack(dataFolder, {
        filePath,
        stagedPath,
        restoreTarget: filePath,
        title: track?.title || "",
        artist: track?.artist || "",
        album: track?.album || "",
      });

      if (stagedPath) {
        try {
          await moveFileSafe(filePath, stagedPath);
        } catch (err) {
          console.warn(
            `No se pudo aislar inmediatamente ${path.basename(filePath)} (${err.message}); se reintentara al procesar.`,
          );
          await updateQueueItem(dataFolder, filePath, { stagedPath: null });
        }
      }

      // Return quickly (<10s limit) and start processing ~300ms later!
      scheduleImmediateDrain({ settings, libraryFolder, dataFolder, api });
    },
  },

  async scheduled(ctx) {
    await drainQueue(ctx, { immediateRefresh: true });
  },
};

export const __internals = {
  parseConfig,
  generateTotp,
  normalizeText,
  splitArtistTokens,
  splitTitleAndCollabs,
  scoreCandidate,
  pickBestMatch,
  parseFfmetadata,
  readAudioTags,
  buildTargetTags,
  needsTagUpdate,
  runFfmpegAtomicWrite,
  moveFileSafe,
  SpotifyClient,
  resolveBestCover,
  ttmlToLrc,
  lyricsplusJsonToLrc,
  resolveBestLyrics,
  processSingleItem,
  drainQueue,
  setRefreshDebounceMs(ms) {
    refreshDebounceMs = ms;
  },
};
