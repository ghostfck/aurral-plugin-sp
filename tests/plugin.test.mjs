import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import plugin, { __internals } from "../spotify-tagfix/index.js";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const MANIFEST_PATH = path.join(REPO_ROOT, "spotify-tagfix", "manifest.json");

async function makeSilentAudio(filePath, formatArgs = []) {
  await execFileAsync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=44100:cl=stereo",
    "-t",
    "0.5",
    "-metadata",
    "title=Wrong Title",
    "-metadata",
    "artist=Wrong Artist",
    "-metadata",
    "genre=Electronic",
    "-metadata",
    "AURRAL_IDS=test-aurral-id-999",
    ...formatArgs,
    filePath,
  ]);
}

async function makeTinyJpeg(filePath) {
  await execFileAsync("ffmpeg", [
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=32x32",
    "-frames:v",
    "1",
    filePath,
  ]);
  return fs.readFile(filePath);
}

test("manifest.json cumple el esquema estricto de Aurral", async () => {
  const manifest = JSON.parse(await fs.readFile(MANIFEST_PATH, "utf8"));
  assert.match(manifest.id, /^[a-z0-9][a-z0-9-]{0,62}$/);
  assert.equal(manifest.api, 1);
  assert.equal(manifest.test, true);
  assert.deepEqual(manifest.events, ["download.finished"]);
  assert.equal(manifest.schedule, "15m");
  assert.equal(manifest.apiAccess, true);
  assert.deepEqual(manifest.actions, []);
  assert.ok(manifest.name.length <= 60);
  assert.ok(manifest.version.length <= 40);
  assert.ok((manifest.description || "").length <= 300);
  assert.ok(manifest.uses.length <= 10, `uses max 10, got ${manifest.uses.length}`);
  for (const u of manifest.uses) assert.ok(u.length <= 80, `use too long: ${u}`);
  assert.ok(manifest.settings.length <= 30, `settings max 30, got ${manifest.settings.length}`);
  const validTypes = new Set(["text", "password", "number", "boolean"]);
  const keys = new Set();
  for (const s of manifest.settings) {
    assert.ok(validTypes.has(s.type), `Invalid setting type: ${s.type}`);
    assert.ok(!keys.has(s.key), `Duplicate setting key: ${s.key}`);
    assert.ok(s.label.length <= 60, `label > 60: ${s.key}`);
    if (s.placeholder !== undefined) {
      assert.ok(s.placeholder.length <= 60, `placeholder > 60: ${s.key} (${s.placeholder.length})`);
    }
    if (s.help !== undefined) {
      assert.ok(s.help.length <= 300, `help > 300: ${s.key} (${s.help.length})`);
    }
    keys.add(s.key);
  }
});

test("matcher protege artistas con coma y prioriza album frente a single", () => {
  const tokens = __internals.splitArtistTokens(
    "Tyler, The Creator, Kali Uchis",
    ["Tyler, The Creator"],
  );
  assert.deepEqual(tokens, ["Tyler, The Creator", "Kali Uchis"]);

  const track = {
    title: "See You Again",
    artist: "Tyler, The Creator, Kali Uchis",
    album: "Flower Boy",
    durationMs: 180000,
  };
  const singleCand = {
    trackId: "s1",
    title: "See You Again",
    artist: "Tyler, The Creator, Kali Uchis",
    artists: ["Tyler, The Creator", "Kali Uchis"],
    albumArtist: "Tyler, The Creator",
    albumArtists: ["Tyler, The Creator"],
    album: "See You Again",
    albumType: "SINGLE",
    trackNumber: 1,
    totalTracks: 1,
    durationMs: 180000,
  };
  const albumCand = {
    ...singleCand,
    trackId: "a1",
    album: "Flower Boy",
    albumType: "ALBUM",
    trackNumber: 4,
    totalTracks: 14,
  };
  const remixCand = {
    ...albumCand,
    trackId: "r1",
    title: "See You Again (Remix)",
  };

  const decision = __internals.pickBestMatch(
    track,
    { matches: [singleCand, remixCand, albumCand], matchedByIsrc: false },
    {
      preferAlbumVersions: true,
      minConfidence: 70,
      protectedArtists: ["Tyler, The Creator"],
    },
  );
  assert.equal(decision.rejected, false);
  assert.equal(decision.best.cand.trackId, "a1");

  const remixScore = __internals.scoreCandidate(
    track,
    remixCand,
    false,
    ["Tyler, The Creator"],
  );
  const albumScore = __internals.scoreCandidate(
    track,
    albumCand,
    false,
    ["Tyler, The Creator"],
  );
  assert.ok(albumScore > remixScore + 15);

  // Enrichment: local has only main artist & short album title, Spotify adds collaborators + (feat. ...)
  const amaaraeLocal = {
    title: "SAD GIRLZ LUV MONEY (remix)",
    artist: "Amaarae",
    album: "SAD GIRLZ LUV MONEY (remix)",
    durationMs: 204000,
  };
  const amaaraeSpot = {
    trackId: "am1",
    title: "SAD GIRLZ LUV MONEY Remix (feat. Kali Uchis and Moliy)",
    artist: "Amaarae, Kali Uchis, MOLIY",
    artists: ["Amaarae", "Kali Uchis", "MOLIY"],
    albumArtist: "Amaarae",
    albumArtists: ["Amaarae"],
    album: "SAD GIRLZ LUV MONEY Remix (feat. Kali Uchis and Moliy)",
    albumType: "SINGLE",
    trackNumber: 1,
    totalTracks: 1,
    durationMs: 204763,
  };
  const enrichedScore = __internals.scoreCandidate(amaaraeLocal, amaaraeSpot, false, []);
  assert.ok(
    enrichedScore >= 90,
    `Expected >=90 when Spotify enriches missing collaborators, got ${enrichedScore}`,
  );
  const enrichedNoAlbum = __internals.scoreCandidate(
    { ...amaaraeLocal, album: "" },
    amaaraeSpot,
    false,
    [],
  );
  assert.ok(
    enrichedNoAlbum >= 80,
    `Expected >=80 even without album when Spotify enriches collaborators, got ${enrichedNoAlbum}`,
  );
});

test("ffmpeg escribe tags en mp3, flac, m4a y mp4 preservando AURRAL_IDS y genre", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-tagfix-"));
  try {
    const coverBuf = await makeTinyJpeg(path.join(tmpDir, "cover.jpg"));
    const target = {
      title: "Get Lucky (Radio Edit)",
      artist: "Daft Punk, Pharrell Williams, Nile Rodgers",
      album_artist: "Daft Punk",
      album: "Random Access Memories",
      date: "2013",
      trackNumber: 8,
      totalTracks: 13,
    };

    const cases = [
      { ext: ".mp3", args: ["-c:a", "libmp3lame", "-b:a", "128k"], cover: true },
      { ext: ".flac", args: ["-c:a", "flac"], cover: true },
      { ext: ".m4a", args: ["-c:a", "aac", "-b:a", "128k"], cover: true },
      { ext: ".mp4", args: ["-c:a", "aac", "-b:a", "128k"], cover: false },
    ];

    for (const c of cases) {
      const filePath = path.join(tmpDir, `sample${c.ext}`);
      await makeSilentAudio(filePath, c.args);

      await __internals.runFfmpegAtomicWrite({
        ffmpegPath: "ffmpeg",
        filePath,
        ext: c.ext,
        target,
        cover: c.cover ? { buffer: coverBuf, ext: ".jpg", mime: "image/jpeg" } : null,
        dataFolder: tmpDir,
      });

      const { tags } = await __internals.readAudioTags("ffmpeg", filePath);
      assert.equal(tags.title, target.title, `${c.ext} title`);
      assert.equal(tags.artist, target.artist, `${c.ext} artist`);
      assert.equal(
        tags.album_artist || tags.albumartist,
        target.album_artist,
        `${c.ext} album_artist`,
      );
      assert.equal(tags.album, target.album, `${c.ext} album`);
      assert.ok((tags.date || "").startsWith("2013"), `${c.ext} date`);
      assert.ok(
        String(tags.track || tags.tracknumber || "").startsWith("8"),
        `${c.ext} track`,
      );
      assert.equal(tags.genre, "Electronic", `${c.ext} should preserve genre`);
      // FLAC/MP3 preserve custom AURRAL_IDS natively
      if (c.ext === ".flac" || c.ext === ".mp3") {
        assert.equal(
          tags.aurral_ids,
          "test-aurral-id-999",
          `${c.ext} should preserve AURRAL_IDS`,
        );
      }
      // M4A/MP4 must write standard iTunes ilst atoms (readable by Navidrome/TagLib), NEVER QuickTime mdta
      if (c.ext === ".m4a" || c.ext === ".mp4") {
        const raw = await fs.readFile(filePath);
        for (const atom of ["\xa9nam", "\xa9ART", "aART", "\xa9alb", "\xa9day", "trkn"]) {
          assert.ok(
            raw.includes(Buffer.from(atom, "latin1")),
            `${c.ext} must contain standard iTunes atom ${JSON.stringify(atom)}`,
          );
        }
        assert.ok(
          !raw.includes(Buffer.from("mdta", "latin1")),
          `${c.ext} must NOT use QuickTime mdta keys`,
        );
      }
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("live Spotify test() + flujo completo download.finished + refresh API", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-e2e-"));
  const libDir = path.join(tmpDir, "library");
  const dataDir = path.join(tmpDir, "data");
  await fs.mkdir(libDir, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  // Mock Aurral API server to verify POST /library/refresh
  const refreshCalls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/library/refresh") {
        refreshCalls.push({
          apiKey: req.headers["x-api-key"],
          body: JSON.parse(body || "{}"),
        });
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ queued: true, jobId: 1 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    __internals.setRefreshDebounceMs(350);

    // 1. Live plugin.test()
    const testResult = await plugin.test({
      settings: { artistSeparator: ", ", embedCover: false },
      dataFolder: dataDir,
    });
    assert.ok(testResult?.message?.includes("Spotify OK"), testResult?.message);

    // 2. Real FLAC download.finished event
    const flacPath = path.join(libDir, "daft-punk-instant-crush.flac");
    await makeSilentAudio(flacPath, ["-c:a", "flac"]);

    const t0 = Date.now();
    await plugin.events["download.finished"]({
      event: "download.finished",
      track: {
        title: "Instant Crush",
        artist: "Daft Punk",
        album: "Random Access Memories",
        mbid: null,
        path: "daft-punk-instant-crush.flac",
      },
      source: "deemix",
      settings: {
        artistSeparator: ", ",
        embedCover: true,
        embedLyrics: true,
        minConfidence: 70,
        requestDelayMs: 150,
      },
      libraryFolder: libDir,
      dataFolder: dataDir,
      api: { url: `http://127.0.0.1:${port}`, key: "secret-test-key" },
    });
    const eventElapsedMs = Date.now() - t0;
    assert.ok(
      eventElapsedMs < 2000,
      `download.finished must return fast, took ${eventElapsedMs}ms`,
    );

    // Immediately after download.finished, file MUST be isolated in staging (hidden from Navidrome)
    const existsInLibImmediately = await fs.access(flacPath).then(() => true, () => false);
    assert.equal(existsInLibImmediately, false, "Untagged file must be isolated out of libraryFolder");
    const stagedFiles = await fs.readdir(path.join(dataDir, "staging"));
    assert.equal(stagedFiles.length, 1, "Untagged file must sit in dataFolder/staging");

    // Wait for immediate background drain to finish and restore tagged file
    let updatedTags = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const existsNow = await fs.access(flacPath).then(() => true, () => false);
      if (!existsNow) continue;
      const { tags } = await __internals.readAudioTags("ffmpeg", flacPath);
      if (tags.artist && tags.artist.includes("Julian Casablancas")) {
        updatedTags = tags;
        break;
      }
    }

    assert.ok(updatedTags, "Expected FLAC to be tagged automatically from Spotify");
    assert.equal(updatedTags.title, "Instant Crush (feat. Julian Casablancas)");
    assert.equal(updatedTags.artist, "Daft Punk, Julian Casablancas");
    assert.equal(updatedTags.album_artist || updatedTags.albumartist, "Daft Punk");
    assert.equal(updatedTags.album, "Random Access Memories");
    assert.equal(updatedTags.date, "2013");
    assert.equal(updatedTags.genre, "Electronic");
    assert.equal(updatedTags.aurral_ids, "test-aurral-id-999");
    assert.ok(
      updatedTags.lyrics && updatedTags.lyrics.includes("["),
      "Expected synced lyrics embedded in FLAC",
    );
    const stagedAfter = await fs.readdir(path.join(dataDir, "staging"));
    assert.equal(stagedAfter.length, 0, "Staging folder must be empty after restore");

    // Wait briefly for debounced refresh call after drain completes
    for (let i = 0; i < 20 && refreshCalls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].apiKey, "secret-test-key");
    assert.deepEqual(refreshCalls[0].body, { mode: "quick" });
  } finally {
    __internals.setRefreshDebounceMs(12_000);
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("cascada HD obtiene portada alta resolucion (iTunes/Deezer) para Amaarae - Fountain Baby", async () => {
  const match = {
    albumId: "test-fountain-baby",
    title: "Co-Star",
    artist: "Amaarae",
    artists: ["Amaarae"],
    albumArtist: "Amaarae",
    albumArtists: ["Amaarae"],
    album: "Fountain Baby",
    coverUrl: null,
  };
  const cover = await __internals.resolveBestCover(match, {
    coverResolution: 1400,
    protectedArtists: [],
  });
  assert.ok(cover, "Expected an HD cover from iTunes or Deezer");
  assert.ok(
    cover.source.startsWith("iTunes") || cover.source.startsWith("Deezer"),
    `Expected iTunes or Deezer, got ${cover.source}`,
  );
  assert.ok(cover.buffer.length > 10_000, `Expected HD image > 10KB, got ${cover.buffer.length}`);
});

test("TTML/LyricsPlus parsers y busqueda en vivo de letras sincronizadas (9 fuentes TagFix)", async () => {
  const sampleTtml = `<tt><body><div><p begin="00:10.500"><span begin="00:10.500">Hello</span> <span begin="00:11.200">world &amp; friends</span></p></div></body></tt>`;
  const parsed = __internals.ttmlToLrc(sampleTtml);
  assert.equal(parsed.wordLrc, "[00:10.50] <00:10.50>Hello <00:11.20>world & friends");
  assert.equal(parsed.lineLrc, "[00:10.50] Hello world & friends");
  assert.equal(parsed.plain, "Hello world & friends");

  const lp = __internals.lyricsplusJsonToLrc({
    lyrics: [
      {
        time: 5250,
        text: "One more time",
        syllabus: [
          { time: 5250, text: "One" },
          { time: 5600, text: "more" },
          { time: 5900, text: "time" },
        ],
      },
    ],
  });
  assert.equal(lp.wordLrc, "[00:05.25] <00:05.25>One <00:05.60>more <00:05.90>time");

  const live = await __internals.resolveBestLyrics({
    title: "Instant Crush",
    artist: "Daft Punk",
    album: "Random Access Memories",
    durationMs: 337560,
  });
  assert.ok(live, "Expected live lyrics from TagFix provider cascade");
  assert.ok(
    live.timing === "word_synced" || live.timing === "synced",
    `Expected synced/word_synced lyrics, got ${live.timing} from ${live.providerId}`,
  );
});

test("recuperacion tras apagado en staging y respaldo en carpeta raiz tras script externo", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "aurral-recover-"));
  const libDir = path.join(tmpDir, "library");
  const dataDir = path.join(tmpDir, "data");
  await fs.mkdir(path.join(dataDir, "staging"), { recursive: true });
  await fs.mkdir(libDir, { recursive: true });

  try {
    // Case A: File already isolated in staging after Docker shutdown, subfolder deleted
    const stagedFile = path.join(dataDir, "staging", "abc123-costar.m4a");
    const origSubfolderTarget = path.join(libDir, "Amaarae", "Fountain Baby", "03 - Co-Star.m4a");
    await makeSilentAudio(stagedFile, ["-c:a", "aac", "-b:a", "128k"]);

    // Case B: Pending item whose file was already moved by 3am script to libraryFolder root
    const movedRootFile = path.join(libDir, "03 - Co-Star-moved.m4a");
    const oldSubfolderPath = path.join(libDir, "Amaarae", "Fountain Baby", "03 - Co-Star-moved.m4a");
    await makeSilentAudio(movedRootFile, ["-c:a", "aac", "-b:a", "128k"]);

    await fs.writeFile(
      path.join(dataDir, "queue.json"),
      JSON.stringify([
        {
          filePath: origSubfolderTarget,
          stagedPath: stagedFile,
          restoreTarget: origSubfolderTarget,
          title: "Co-Star",
          artist: "Amaarae",
          album: "Fountain Baby",
          retries: 0,
        },
        {
          filePath: oldSubfolderPath,
          stagedPath: null,
          title: "Co-Star",
          artist: "Amaarae",
          album: "Fountain Baby",
          retries: 0,
        },
      ]),
      "utf8",
    );

    await plugin.scheduled({
      settings: {
        artistSeparator: ", ",
        embedCover: false,
        embedLyrics: false,
        minConfidence: 70,
        requestDelayMs: 150,
      },
      libraryFolder: libDir,
      dataFolder: dataDir,
      api: null,
    });

    // Case A restored and tagged
    const { tags: tagsA } = await __internals.readAudioTags("ffmpeg", origSubfolderTarget);
    assert.equal(tagsA.title, "Co-Star");
    assert.equal(tagsA.artist, "Amaarae");
    assert.equal(tagsA.album, "Fountain Baby");

    // Case B found in root, tagged, and kept in root
    const { tags: tagsB } = await __internals.readAudioTags("ffmpeg", movedRootFile);
    assert.equal(tagsB.title, "Co-Star");
    assert.equal(tagsB.artist, "Amaarae");
    assert.equal(tagsB.album, "Fountain Baby");

    // Staging & queue both clean
    const remainingQueue = JSON.parse(
      await fs.readFile(path.join(dataDir, "queue.json"), "utf8"),
    );
    assert.equal(remainingQueue.length, 0);
    const remainingStaged = await fs.readdir(path.join(dataDir, "staging"));
    assert.equal(remainingStaged.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
