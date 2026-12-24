const { postJsonWithTimeout } = require("./ai_http");
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const yaml = require('js-yaml');
const webpush = require('web-push');
const chokidar = require('chokidar');

const PORT = Number(process.env.PORT || 3847);
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/app/data');
const DOWNLOADS_DIR = path.join(DATA_DIR, 'downloads');
const LIVE_DIR = path.join(DATA_DIR, 'live');
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.yaml');

for (const dir of [DATA_DIR, DOWNLOADS_DIR, LIVE_DIR, LOGS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// ---------- State Management ----------
const defaultState = {
  accounts: [],
  spaces: {},
  pushSubscriptions: []
};

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      return { ...defaultState, ...parsed };
    }
  } catch (e) {
    console.error('[state] Failed to load state.json, starting fresh:', e.message);
  }
  return structuredClone(defaultState);
}

let state = loadState();
let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  }, 150);
}

// ---------- Web Push Setup ----------
function initVapid() {
  let keys;
  if (fs.existsSync(VAPID_FILE)) {
    keys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
  } else {
    keys = webpush.generateVAPIDKeys();
    fs.writeFileSync(VAPID_FILE, JSON.stringify(keys, null, 2));
  }
  webpush.setVapidDetails(process.env.VAPID_EMAIL || 'mailto:admin@example.com', keys.publicKey, keys.privateKey);
  return keys;
}
const vapidKeys = initVapid();

async function sendNotification({ title, body, url = '/', tag = 'spacevault' }) {
  const payload = JSON.stringify({ title, body, url, tag });

  const aliveSubs = [];
  for (const sub of state.pushSubscriptions) {
    try {
      await webpush.sendNotification(sub, payload);
      aliveSubs.push(sub);
    } catch (err) {
      console.error("[push-err]", err.statusCode, err.message, err.body); if (err.statusCode !== 404 && err.statusCode !== 410) {
        aliveSubs.push(sub);
      }
    }
  }
  if (aliveSubs.length !== state.pushSubscriptions.length) {
    state.pushSubscriptions = aliveSubs;
    saveState();
  }

  const ntfyTopic = (process.env.NTFY_TOPIC || '').trim();
  if (ntfyTopic) {
    try {
      await fetch(`https://ntfy.sh/${encodeURIComponent(ntfyTopic)}`, {
        method: 'POST',
        headers: { Title: title, Tags: 'microphone' },
        body
      });
    } catch (err) {
      console.error('[ntfy] Push failed:', err.message);
    }
  }
}

// ---------- Active Recording & Crash-Proof Capture ----------
const activeRecordings = new Map();
const manualProcs = new Map();

function upsertActiveRecording(spaceId, patch = {}) {
  const existing = activeRecordings.get(spaceId) || {
    id: spaceId,
    hostHandle: patch.hostHandle || 'unknown',
    title: patch.title || `X Space (${spaceId})`,
    startedAt: Date.now(),
    status: 'recording',
    tsFile: null,
    ffmpegProc: null,
    bytes: 0,
    notified: false
  };

  const updated = { ...existing, ...patch, lastSeenAt: Date.now() };
  activeRecordings.set(spaceId, updated);

  if (!updated.notified) {
    updated.notified = true;
    sendNotification({
      title: `Recording Space: @${updated.hostHandle}`,
      body: updated.title || 'Live Space capture started.',
      url: '/#live',
      tag: `live-${spaceId}`
    });
  }
  return updated;
}

function startCrashProofCapture(spaceId, playlistUrl) {
  if (String(process.env.CRASH_PROOF_LIVE_CAPTURE).toLowerCase() === 'false') return;
  const rec = activeRecordings.get(spaceId);
  if (rec && rec.ffmpegProc) return;

  const tsFile = path.join(LIVE_DIR, `${spaceId}.ts`);
  console.log(`[live-ts] Starting crash-proof MPEG-TS capture for ${spaceId}`);

  const ff = spawn('ffmpeg', [
    '-y',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '10',
    '-i', playlistUrl,
    '-c', 'copy',
    '-f', 'mpegts',
    tsFile
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  upsertActiveRecording(spaceId, { tsFile, ffmpegProc: ff });

  ff.on('close', async (code) => {
    console.log(`[live-ts] Capture exited for ${spaceId} (code ${code})`);
    const cur = activeRecordings.get(spaceId);
    if (cur) cur.ffmpegProc = null;

    setTimeout(async () => {
      try {
        const existing = state.spaces[spaceId];
        const hasAudio = existing && existing.audioFile && fs.existsSync(existing.audioFile);
        if (!hasAudio && fs.existsSync(tsFile) && fs.statSync(tsFile).size > 4096) {
          const outM4a = path.join(DOWNLOADS_DIR, `${spaceId}_recovered.m4a`);
          console.log(`[live-ts] Remuxing crash-proof backup to ${outM4a}`);
          await remuxTsToM4a(tsFile, outM4a);
          await ingestFile(outM4a);
        }
        if (fs.existsSync(tsFile)) fs.unlinkSync(tsFile);
      } catch (e) {
        console.error(`[live-ts] Recovery failed for ${spaceId}:`, e.message);
      } finally {
        activeRecordings.delete(spaceId);
      }
    }, 15000);
  });
}

function remuxTsToM4a(tsPath, m4aPath) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-y', '-i', tsPath, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', m4aPath
    ]);
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
    ff.on('error', reject);
  });
}

function probeDuration(filePath) {
  return new Promise((resolve) => {
    const ff = spawn('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath
    ]);
    let out = '';
    ff.stdout.on('data', (d) => { out += d.toString(); });
    ff.on('close', () => {
      const n = parseFloat(out.trim());
      resolve(Number.isFinite(n) ? Math.round(n) : 0);
    });
    ff.on('error', () => resolve(0));
  });
}

// ---------- twspace-crawler Supervisor ----------
let crawlerProc = null;
let crawlerRestartTimer = null;
let crawlerLogs = [];

function pushLog(line) {
  const clean = line.trim();
  if (!clean) return;
  crawlerLogs.push(`[${new Date().toISOString().slice(11, 19)}] ${clean}`);
  if (crawlerLogs.length > 200) crawlerLogs.shift();
}

function writeCrawlerConfig() {
  const cfg = {
    downloadDir: DOWNLOADS_DIR,
    users: state.accounts.map((a) => a.username),
    webhooks: {
      discord: {
        active: true,
        urls: [`http://127.0.0.1:${PORT}/api/hooks/discord`]
      }
    }
  };
  fs.writeFileSync(CONFIG_FILE, yaml.dump(cfg), 'utf8');
}

function inspectCrawlerLine(line) {
  pushLog(line);
  const doneMatch = line.match(/Download completed.*?(1(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{11,14})/) || line.match(/\[SpaceDownloader@([^\]]+)\] Download completed/);
  if (doneMatch) {
    activeRecordings.delete(doneMatch[1]);
  }
  const m=line.match(/Space info \| (\{.*\})/);if(m){try{const d=JSON.parse(m[1]),p={};if(d.username)p.hostHandle=d.username;if(d.title&&d.title!=="NA")p.title=d.title;if(d.id){upsertActiveRecording(d.id,p);return;}}catch(_){}}

  const idMatch = line.match(/\b(1(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{11,14})\b/);
  const urlMatch = line.match(/https:\/\/[^\s"']+\.m3u8[^\s"']*/);

  if (idMatch) {
const spaceId = idMatch[1];
if (/live|running|found|start|download|playlist|recording|segment|hls|ts|master/i.test(line) || urlMatch) {
  const userMatch = line.match(/@?([A-Za-z0-9_]{1,15})\s*(?:is live|started|space|:|\()/i);
  upsertActiveRecording(spaceId, userMatch ? { hostHandle: userMatch[1] } : {});
}
if (urlMatch) {
  startCrashProofCapture(spaceId, urlMatch[0]);
}
}
}

function restartCrawler() {
  clearTimeout(crawlerRestartTimer);
  if (crawlerProc) {
    crawlerProc.removeAllListeners('close');
    crawlerProc.kill('SIGTERM');
    crawlerProc = null;
  }

  writeCrawlerConfig();

  if (!process.env.TWITTER_AUTH_TOKEN || !process.env.TWITTER_CSRF_TOKEN) {
    pushLog('Waiting for TWITTER_AUTH_TOKEN and TWITTER_CSRF_TOKEN in .env');
    return;
  }
  if (state.accounts.length === 0) {
    pushLog('No monitored X accounts configured yet. Add accounts in the PWA.');
    return;
  }

  pushLog(`Starting twspace-crawler for ${state.accounts.length} account(s)...`);
  crawlerProc = spawn('twspace-crawler', ['--config', CONFIG_FILE], {
    cwd: DATA_DIR,
    env: { ...process.env }
  });

  crawlerProc.stdout.on('data', (buf) => {
    buf.toString().split('\n').forEach(inspectCrawlerLine);
  });
  crawlerProc.stderr.on('data', (buf) => {
    buf.toString().split('\n').forEach(inspectCrawlerLine);
  });
  crawlerProc.on('close', (code) => {
    pushLog(`twspace-crawler exited (code ${code}). Restarting in 15s...`);
    crawlerProc = null;
    crawlerRestartTimer = setTimeout(restartCrawler, 15000);
  });
}

// ---------- File Ingestion & Caption / Speaker Parsing ----------
function extractSpaceIdFromPath(filePath) {
  const base = path.basename(filePath);
  const m = base.match(/(1(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{11,14})/);
  return m ? m[1] : path.parse(base).name.replace(/(_cc|_recovered)$/, '');
}

async function ingestFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    const ext = path.extname(filePath).toLowerCase();
    if (!['.m4a', '.mp3', '.aac', '.json', '.jsonl', '.txt', '.vtt'].includes(ext)) return;

    const spaceId = extractSpaceIdFromPath(filePath);
    const existing = state.spaces[spaceId] || {
      id: spaceId,
      title: `X Space (${spaceId})`,
      hostName: 'Unknown Host',
      hostHandle: 'unknown',
      audioFile: null,
      captionFile: null,
      metaFile: null,
      startedAt: null,
      duration: 0,
      speakers: [],
      progress: 0,
      playbackRate: 1,
      summary: null,
      createdAt: fs.statSync(filePath).mtimeMs
    };

    const fn=path.basename(filePath).match(/^\[(\w{1,15})\]\[[^\]]+\]\s*(.*?)\s*\(1[A-Za-z0-9]{11,14}\)/),dir=path.basename(path.dirname(filePath)),h=(fn&&fn[1])||(/^\w{1,15}$/.test(dir)&&dir!=="downloads"?dir:null);if(h&&existing.hostHandle==="unknown"){existing.hostHandle=h;if(existing.hostName==="Unknown Host")existing.hostName=h;}if(fn&&fn[2]&&fn[2]!=="NA"&&existing.title.startsWith("X Space ("))existing.title=fn[2];
    if (ext === ".json" && !/(_cc|\sCC)\.json$/i.test(filePath)) {
      existing.metaFile = filePath;
      try {
        const meta = JSON.parse(await fsp.readFile(filePath, 'utf8'));
        const md = meta.metadata || meta.data?.audioSpace?.metadata || meta;
        const participants = meta.participants || meta.data?.audioSpace?.participants || {};

        if (md.title) existing.title = md.title;
        if (md.started_at) existing.startedAt = Number(md.started_at);

        const creator = md.creator_results?.result?.legacy || participants.admins?.[0];
        if (creator) {
          existing.hostName = creator.name || creator.display_name || existing.hostName;
          existing.hostHandle = creator.screen_name || creator.twitter_screen_name || existing.hostHandle;
        }

        const roster = [...(participants.admins || []), ...(participants.speakers || [])]
          .map((p) => ({
            name: p.display_name || p.name || p.twitter_screen_name,
            handle: p.twitter_screen_name || p.screen_name || ''
          }))
          .filter((p) => p.name || p.handle);
        if (roster.length) existing.speakers = roster;

        if (md.state === 'Running') {
          const matchedAcc = state.accounts.find(
            (a) => a.username.toLowerCase() === String(existing.hostHandle).toLowerCase()
          );
          const isHostAllowed = matchedAcc || state.accounts.some((a) => a.mode === 'any');
          if (isHostAllowed) {
            upsertActiveRecording(spaceId, {
              hostHandle: existing.hostHandle,
              title: existing.title
            });
          }
        }
      } catch (_) {}
    }

    if (filePath.includes('_cc') || ext === '.jsonl' || ext === '.txt' || ext === '.vtt') {
      existing.captionFile = filePath;
    }

    if (['.m4a', '.mp3', '.aac'].includes(ext)) {
      const size = fs.statSync(filePath).size;
      if (size < 1024) return;
      existing.audioFile = filePath;
      existing.duration = await probeDuration(filePath);
      activeRecordings.delete(spaceId);
      sendNotification({
        title: `Ready to Listen: @${existing.hostHandle}`,
        body: existing.title,
        url: `/#space/${spaceId}`,
        tag: `ready-${spaceId}`
      });
    }

    if(existing.audioFile)for(const [k,v] of Object.entries(state.spaces))if(k!==spaceId&&v.audioFile===existing.audioFile)delete state.spaces[k];
    state.spaces[spaceId] = existing;
    saveState();

    if (
      String(process.env.AUTO_SUMMARIZE).toLowerCase() !== 'false' &&
      existing.audioFile &&
      existing.captionFile &&
      !existing.summary &&
      process.env.AI_API_URL
    ) {
      generateSummary(spaceId).catch((e) => console.error('[ai] Auto-summary skipped:', e.message));
    }
  } catch (err) {
    console.error('[ingest] Error processing', filePath, err.message);
  }
}

function parseCaptions(space) {
  if (!space || !space.captionFile || !fs.existsSync(space.captionFile)) return [];
  const raw = fs.readFileSync(space.captionFile, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const cues = [];
  let baseMs = space.startedAt || null;

  for (const line of lines) {
    if (line.trim().startsWith('{')) {
      try {
        const obj = JSON.parse(line);
        const payload = typeof obj.payload === 'string' ? JSON.parse(obj.payload) : obj.payload || obj;
        const body = typeof payload.body === 'string' ? JSON.parse(payload.body) : payload.body || payload;
        const text = (body.body || body.text || '').trim();
        if (!text) continue;

        let tsMs = Number(body.timestamp || payload.timestamp || obj.timestamp || 0);
        if (!tsMs && body.ntpForLiveFrame) {
          tsMs = Math.round((Number(body.ntpForLiveFrame) - 2208988800) * 1000);
        }
        if (tsMs > 0 && tsMs < 1e12) tsMs *= 1000;
        if (baseMs === null && tsMs > 0) baseMs = tsMs;

        const startSec = baseMs && tsMs ? Math.max(0, (tsMs - baseMs) / 1000) : cues.length * 3;
        cues.push({
          startSec: Number(startSec.toFixed(2)),
          speakerName: body.displayName || body.username || 'Speaker',
          speakerHandle: body.username || body.displayName || 'speaker',
          text
        });
        continue;
      } catch (_) {}
    }

    const m = line.match(/^\[?(\d{1,2}):(\d{2})(?::(\d{2}))?\]?\s*@?([^:]+):\s*(.+)$/);
    if (m) {
      const a = Number(m[1]), b = Number(m[2]), c = m[3] ? Number(m[3]) : null;
      const startSec = c !== null ? a * 3600 + b * 60 + c : a * 60 + b;
      const handle = m[4].trim();
      cues.push({ startSec, speakerName: handle, speakerHandle: handle, text: m[5].trim() });
    }
  }

  cues.sort((a, b) => a.startSec - b.startSec);
  for (let i = 0; i < cues.length; i++) {
    cues[i].endSec = i < cues.length - 1 ? cues[i + 1].startSec : cues[i].startSec + 6;
  }
  return cues;
}

// ---------- AI Catch-Up Summary ----------
function formatHMS(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

async function generateSummary(spaceId) {
  const space = state.spaces[spaceId];
  if (!space) throw new Error('Space not found');
  const apiUrl = (process.env.AI_API_URL || '').replace(/\/$/, '');
  if (!apiUrl) throw new Error('AI_API_URL is not configured in .env');

  const cues = parseCaptions(space);
  if (!cues.length) throw new Error('No caption transcript available for this Space');

  let transcript = cues.map((c) => `[${formatHMS(c.startSec)}] @${c.speakerHandle}: ${c.text}`).join('\n');
  if (transcript.length > 24000) {
    const step = Math.ceil(cues.length / 600);
    transcript = cues
      .filter((_, idx) => idx % step === 0)
      .map((c) => `[${formatHMS(c.startSec)}] @${c.speakerHandle}: ${c.text}`)
      .join('\n');
  }

  const timeoutMs = Number(process.env.AI_TIMEOUT_MS || 1800000);
  const res = await postJsonWithTimeout(
    `${apiUrl}/chat/completions`,
    {
      "Content-Type": "application/json",
      ...(process.env.AI_API_KEY ? { Authorization: `Bearer ${process.env.AI_API_KEY}` } : {})
    },
    {
      model: process.env.AI_MODEL || "local-model",
      temperature: 0.3,
      messages: [
        {
          role: "system",
          content:
            "You summarize recorded X Spaces concisely. Output:\n1) Five sharp bullet takeaways.\n2) A \"Key Moments\" section with 4-6 lines formatted strictly as \"[MM:SS] Topic description\" using timestamps from the transcript."
        },
        {
          role: "user",
          content: `Space Title: ${space.title}\nHost: @${space.hostHandle}\n\nTranscript:\n${transcript}`
        }
      ]
    },
    timeoutMs
  );

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`AI API ${res.status}: ${txt.slice(0, 200)}`);
  }

  const data = await res.json();
  const msg = data.choices?.[0]?.message || {};
  let summaryText = (msg.content || "").trim();
  if (!summaryText && typeof msg.reasoning_content === "string") {
    const rc = msg.reasoning_content.trim();
    const marker = rc.lastIndexOf("1)");
    summaryText = (marker >= 0 ? rc.slice(marker) : rc).trim();
  }
  if (!summaryText) throw new Error('Empty AI summary response');

  space.summary = { text: summaryText, generatedAt: Date.now(), model: process.env.AI_MODEL || 'local' };
  saveState();
  return space.summary;
}

// ---------- Directory Watcher ----------
function startWatcher() {
  const watcher = chokidar.watch(DOWNLOADS_DIR, {
    ignoreInitial: false,
    awaitWriteFinish: { stabilityThreshold: 2500, pollInterval: 500 }
  });
  watcher.on('add', ingestFile);
  watcher.on('change', ingestFile);
}

// ---------- Express API ----------
const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/hooks/discord', (req, res) => {
  const bodyStr = JSON.stringify(req.body || {});
  const idMatch = bodyStr.match(/(1(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{11,14})/);
  const embed = req.body?.embeds?.[0] || {};
  if (idMatch) {
    const host = (embed.author?.name || embed.fields?.find?.((f) => /host|user/i.test(f.name))?.value || 'monitored')
      .replace(/^@/, '');
    upsertActiveRecording(idMatch[1], {
      hostHandle: host,
      title: embed.title || req.body?.content || `X Space (${idMatch[1]})`
    });
  }
  res.status(204).end();
});

app.delete('/api/active/:id', (req, res) => {
  const id = String(req.params.id || '').trim();
  const existed = activeRecordings.delete(id);
  res.json({ ok: true, id, deleted: existed, remaining: activeRecordings.size });
});

app.get('/api/status', (_req, res) => {
  const now = Date.now();
  for (const [id, r] of activeRecordings.entries()) {
    let bytes = r.bytes || 0;
    if (r.tsFile && fs.existsSync(r.tsFile)) {
      bytes = fs.statSync(r.tsFile).size;
    }
    const idleMs = now - (r.lastSeenAt || r.startedAt || now);
    const hasLiveFfmpeg = Boolean(r.ffmpegProc && typeof r.ffmpegProc.kill === "function" && !r.ffmpegProc.killed && r.ffmpegProc.exitCode === null);
    if ((bytes === 0 && idleMs > 15 * 60 * 1000 && !hasLiveFfmpeg) || (bytes === 0 && idleMs > 60 * 60 * 1000)) {
      activeRecordings.delete(id);
    }
  }
  const active = [...activeRecordings.values()].map((r) => {
    let bytes = r.bytes || 0;
    if (r.tsFile && fs.existsSync(r.tsFile)) {
      bytes = fs.statSync(r.tsFile).size;
    }
    return {
      id: r.id,
      hostHandle: r.hostHandle,
      title: r.title,
      startedAt: r.startedAt,
      elapsedSec: Math.floor((Date.now() - r.startedAt) / 1000),
      crashProofBytes: bytes
    };
  });

  res.json({
    crawlerRunning: Boolean(crawlerProc),
    hasCookies: Boolean(process.env.TWITTER_AUTH_TOKEN && process.env.TWITTER_CSRF_TOKEN),
    aiConfigured: Boolean(process.env.AI_API_URL),
    aiModel: process.env.AI_MODEL || null,
    activeRecordings: active,
    logs: crawlerLogs.slice(-30)
  });
});

app.get('/api/accounts', (_req, res) => {
  res.json(state.accounts);
});

app.post('/api/accounts', (req, res) => {
  const username = String(req.body.username || '').trim().replace(/^@/, '');
  const mode = req.body.mode === 'host_only' ? 'host_only' : 'any';
  if (!/^[A-Za-z0-9_]{1,15}$/.test(username)) {
    return res.status(400).json({ error: 'Enter a valid X username (without spaces).' });
  }
  if (!state.accounts.some((a) => a.username.toLowerCase() === username.toLowerCase())) {
    state.accounts.push({ username, mode, addedAt: Date.now() });
    saveState();
    restartCrawler();
  }
  res.json(state.accounts);
});

app.patch('/api/accounts/:username', (req, res) => {
  const acc = state.accounts.find((a) => a.username.toLowerCase() === req.params.username.toLowerCase());
  if (!acc) return res.status(404).json({ error: 'Account not found' });
  acc.mode = req.body.mode === 'host_only' ? 'host_only' : 'any';
  saveState();
  res.json(acc);
});

app.delete('/api/accounts/:username', (req, res) => {
  state.accounts = state.accounts.filter((a) => a.username.toLowerCase() !== req.params.username.toLowerCase());
  saveState();
  restartCrawler();
  res.json(state.accounts);
});

app.post('/api/record', (req, res) => {
  const url = String(req.body.url || '').trim();
  const match = url.match(/https:\/\/(?:x|twitter)\.com\/i\/spaces\/(1(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{11,14})/);
  if (!match) return res.status(400).json({ error: 'Paste a valid https://x.com/i/spaces/... URL' });

  const spaceId = match[1];
  if (manualProcs.has(spaceId)) return res.json({ ok: true, spaceId, status: 'already_recording' });

  upsertActiveRecording(spaceId, { hostHandle: 'manual', title: `Manual Capture (${spaceId})` });

  const proc = spawn('twspace-crawler', ['--space-url', match[0]], {
    cwd: DOWNLOADS_DIR,
    env: { ...process.env }
  });
  manualProcs.set(spaceId, proc);
  proc.stdout.on('data', (b) => b.toString().split('\n').forEach(inspectCrawlerLine));
  proc.stderr.on('data', (b) => b.toString().split('\n').forEach(inspectCrawlerLine));
  proc.on('close', () => manualProcs.delete(spaceId));

  res.json({ ok: true, spaceId });
});

app.get('/api/spaces', (_req, res) => {
  const list = Object.values(state.spaces)
    .filter((s) => s.audioFile && fs.existsSync(s.audioFile))
    .sort((a, b) => (b.startedAt || b.createdAt) - (a.startedAt || a.createdAt))
    .map((s) => ({
      id: s.id,
      title: s.title,
      hostName: s.hostName,
      hostHandle: s.hostHandle,
      startedAt: s.startedAt || s.createdAt,
      duration: s.duration,
      progress: s.progress || 0,
      playbackRate: s.playbackRate || 1,
      hasTranscript: Boolean(s.captionFile && fs.existsSync(s.captionFile)),
      hasSummary: Boolean(s.summary),
      speakers: s.speakers || [],
      fileSizeBytes: fs.statSync(s.audioFile).size
    }));
  res.json(list);
});

app.get('/api/spaces/:id', (req, res) => {
  const space = state.spaces[req.params.id];
  if (!space || !space.audioFile || !fs.existsSync(space.audioFile)) {
    return res.status(404).json({ error: 'Space not found' });
  }
  res.json({
    ...space,
    transcript: parseCaptions(space)
  });
});

app.get('/api/spaces/:id/audio', (req, res) => {
  const space = state.spaces[req.params.id];
  if (!space || !space.audioFile || !fs.existsSync(space.audioFile)) {
    return res.status(404).end();
  }
  const filePath = space.audioFile;
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;
  const contentType = filePath.endsWith('.mp3') ? 'audio/mpeg' : 'audio/mp4';

  if (range) {
    const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
    const start = parseInt(startStr, 10);
    const end = endStr ? parseInt(endStr, 10) : fileSize - 1;
    if (start >= fileSize || end >= fileSize) {
      return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType
    });
    fs.createReadStream(filePath).pipe(res);
  }
});

app.put('/api/spaces/:id/progress', (req, res) => {
  const space = state.spaces[req.params.id];
  if (!space) return res.status(404).json({ error: 'Space not found' });
  if (typeof req.body.progress === 'number') space.progress = Math.max(0, req.body.progress);
  if (typeof req.body.playbackRate === 'number') space.playbackRate = req.body.playbackRate;
  saveState();
  res.json({ ok: true });
});

app.post('/api/spaces/:id/summarize', async (req, res) => {
  try {
    const summary = await generateSummary(req.params.id);
    res.json(summary);
  } catch (err) {
    console.error("[ai] summarize failed:", err.message);
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/spaces/:id', (req, res) => {
  const space = state.spaces[req.params.id];
  if (!space) return res.status(404).json({ error: 'Space not found' });

  for (const f of [space.audioFile, space.captionFile, space.metaFile, path.join(LIVE_DIR, `${space.id}.ts`)]) {
    if (f && fs.existsSync(f)) {
      try { fs.unlinkSync(f); } catch (_) {}
    }
  }
  delete state.spaces[req.params.id];
  saveState();
  res.json({ ok: true });
});

app.get('/api/push/public-key', (_req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

app.post('/api/push/subscribe', (req, res) => {
  const sub = req.body;
  if (!sub || !sub.endpoint) return res.status(400).json({ error: 'Invalid subscription' });
  if (!state.pushSubscriptions.some((s) => s.endpoint === sub.endpoint)) {
    state.pushSubscriptions.push(sub);
    saveState();
  }
  res.json({ ok: true });
});

app.post('/api/push/test', async (_req, res) => {
  await sendNotification({
    title: 'SpaceVault Test Alert',
    body: 'Notifications are live on your iPhone 17 Pro Max.',
    url: '/',
    tag: 'test-alert'
  });
  res.json({ ok: true });
});

// ---------- Boot ----------

const avatarCacheDir = path.join(DATA_DIR || "/app/data", "avatars");
fs.mkdirSync(avatarCacheDir, { recursive: true });

app.get("/api/avatar/:handle", async (req, res) => {
  const handle = String(req.params.handle || "").replace(/[^a-zA-Z0-9_]/g, "").slice(0, 30);
  if (!handle) return res.status(400).send("Invalid handle");
  const filePath = path.join(avatarCacheDir, handle.toLowerCase() + ".jpg");

  if (fs.existsSync(filePath) && fs.statSync(filePath).size > 200) {
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=86400");
    return fs.createReadStream(filePath).pipe(res);
  }

  const sources = [];
  try {
    const dlDir = require("path").join(typeof DATA_DIR !== "undefined" && DATA_DIR ? DATA_DIR : "/app/data", "downloads");
    const target = handle.toLowerCase();
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = require("path").join(dir, entry.name);
        if (entry.isDirectory()) { const r = walk(full); if (r) return r; }
        else if (entry.name.endsWith(".json")) {
          const txt = fs.readFileSync(full, "utf8");
          if (txt.toLowerCase().includes(target)) {
            const esc = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); const re = new RegExp(esc + "[\\s\\S]{0,1200}?(https://pbs\\.twimg\\.com/[^\"\\s]+)", "i");
            const m = txt.match(re);
            if (m && m[1]) return m[1].replace("_normal.", "_400x400.");
          }
        }
      }
      return null;
    };
    if (fs.existsSync(dlDir)) { const u = walk(dlDir); if (u) sources.push(u); }
  } catch (_) {}
  sources.push("https://unavatar.io/x/" + handle, "https://unavatar.io/twitter/" + handle);
  for (const url of sources) {
    try {
      const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(3000) });
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 200) continue;
      fs.writeFileSync(filePath, buf);
      res.setHeader("Content-Type", r.headers.get("content-type") || "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.send(buf);
    } catch (_) {}
  }

  // SV_AVATAR_FALLBACK
  const initials = (handle.slice(0, 2) || "SV").toUpperCase();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#1f2937"/><text x="128" y="148" text-anchor="middle" fill="#e5e7eb" font-family="sans-serif" font-size="88" font-weight="700">' + initials + '</text></svg>';
  res.setHeader("Content-Type", "image/svg+xml");
  res.setHeader("Cache-Control", "public, max-age=3600");
  return res.send(svg);
});


// === SpaceVault Backups Manager API ===
const BACKUP_ROOT = "/app/backups";
const BACKUP_DOWNLOADS = require("path").join(BACKUP_ROOT, "downloads");
const LIVE_DOWNLOADS = require("path").join("/app/data", "downloads");

function listBackupM4aFiles() {
  const _fs = require("fs");
  const _path = require("path");
  const out = [];
  if (!_fs.existsSync(BACKUP_DOWNLOADS)) return out;
  const users = _fs.readdirSync(BACKUP_DOWNLOADS);
  for (const user of users) {
    if (user.startsWith(".")) continue;
    const udir = _path.join(BACKUP_DOWNLOADS, user);
    if (!_fs.statSync(udir).isDirectory()) continue;
    const files = _fs.readdirSync(udir);
    for (const f of files) {
      if (!f.endsWith(".m4a")) continue;
      const full = _path.join(udir, f);
      const st = _fs.statSync(full);
      const base = f.slice(0, -4);
      const hasJson = _fs.existsSync(_path.join(udir, base + " CC.json"));
      const hasTxt = _fs.existsSync(_path.join(udir, base + " CC.txt"));
      const liveExists = _fs.existsSync(_path.join(LIVE_DOWNLOADS, user, f));
      const idMatch = f.match(/\(([A-Za-z0-9_-]+)\)\.m4a$/);
      out.push({
        id: idMatch ? idMatch[1] : base,
        user,
        file: f,
        base,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        hasJson,
        hasTxt,
        liveExists
      });
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

app.get("/api/backups", (req, res) => {
  try {
    res.json({ ok: true, items: listBackupM4aFiles() });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.post("/api/backups/restore", (req, res) => {
  const _fs = require("fs");
  const _path = require("path");
  try {
    const { user, base } = req.body || {};
    if (!user || !base || user.includes("..") || base.includes("..") || user.includes("/")) {
      return res.status(400).json({ ok: false, error: "Invalid backup reference" });
    }
    const srcDir = _path.join(BACKUP_DOWNLOADS, user);
    const dstDir = _path.join(LIVE_DOWNLOADS, user);
    if (!_fs.existsSync(srcDir)) return res.status(404).json({ ok: false, error: "Backup folder missing" });
    _fs.mkdirSync(dstDir, { recursive: true });
    const suffixes = [".m4a", " CC.json", " CC.txt"];
    let restored = 0;
    for (const sfx of suffixes) {
      const sFile = _path.join(srcDir, base + sfx);
      const dFile = _path.join(dstDir, base + sfx);
      if (_fs.existsSync(sFile)) {
        _fs.copyFileSync(sFile, dFile);
        restored++;
      }
    }
    res.json({ ok: true, restored });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.delete("/api/backups/one", (req, res) => {
  const _fs = require("fs");
  const _path = require("path");
  try {
    const { user, base } = req.body || {};
    if (!user || !base || user.includes("..") || base.includes("..") || user.includes("/")) {
      return res.status(400).json({ ok: false, error: "Invalid backup reference" });
    }
    const srcDir = _path.join(BACKUP_DOWNLOADS, user);
    const suffixes = [".m4a", " CC.json", " CC.txt"];
    let removed = 0;
    for (const sfx of suffixes) {
      const f = _path.join(srcDir, base + sfx);
      if (_fs.existsSync(f)) {
        _fs.unlinkSync(f);
        removed++;
      }
    }
    res.json({ ok: true, removed });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.delete("/api/backups/all", (req, res) => {
  const _fs = require("fs");
  const _path = require("path");
  try {
    const items = listBackupM4aFiles();
    let removed = 0;
    for (const it of items) {
      const srcDir = _path.join(BACKUP_DOWNLOADS, it.user);
      for (const sfx of [".m4a", " CC.json", " CC.txt"]) {
        const f = _path.join(srcDir, it.base + sfx);
        if (_fs.existsSync(f)) {
          _fs.unlinkSync(f);
          removed++;
        }
      }
    }
    res.json({ ok: true, removed });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});
// === End Backups Manager API ===

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[spacevault] Listening on http://0.0.0.0:${PORT}`);
  startWatcher();
  restartCrawler();
});

// AI_FETCH_ERR
