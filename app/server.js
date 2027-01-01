process.on('unhandledRejection', (err) => {
  console.error('[fatal] Unhandled promise rejection:', err && err.stack ? err.stack : err);
});
process.on('uncaughtException', (err) => {
  console.error('[fatal] Uncaught exception:', err && err.stack ? err.stack : err);
});

const { postJsonWithTimeout } = require("./ai_http");
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const yaml = require('js-yaml');
const webpush = require('web-push');
const chokidar = require('chokidar');

const PORT = Number(process.env.PORT || 3847);
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/app/data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const SECRET_SETTING_KEYS = ['TWITTER_AUTH_TOKEN', 'TWITTER_CSRF_TOKEN', 'GROQ_API_KEY', 'AI_API_KEY', 'UNAVATAR_API_KEY'];
const PLAIN_SETTING_KEYS = ['GROQ_WHISPER_MODEL', 'AUTO_TRANSCRIBE', 'AI_API_URL', 'AI_MODEL', 'AUTO_SUMMARIZE', 'NTFY_TOPIC', 'MAX_MANUAL_RECORDINGS'];
const ALL_SETTING_KEYS = [...SECRET_SETTING_KEYS, ...PLAIN_SETTING_KEYS];
const BASE_ENV = {};
for (const k of ALL_SETTING_KEYS) {
  if (process.env[k] !== undefined) BASE_ENV[k] = process.env[k];
}

function loadSettingsFile({ strict = false } = {}) {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return {};
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('settings.json must be a JSON object');
    }
    const out = {};
    for (const k of ALL_SETTING_KEYS) {
      if (typeof raw[k] === 'string' && raw[k].trim() !== '') out[k] = raw[k].trim();
    }
    return out;
  } catch (e) {
    if (strict) throw e;
    console.error('[settings] Failed to read settings.json:', e.message);
    return {};
  }
}

function applySettingsToEnv(overrides) {
  const aiUrlOverridden = Boolean(overrides.AI_API_URL && overrides.AI_API_URL !== (BASE_ENV.AI_API_URL || ''));
  for (const k of ALL_SETTING_KEYS) {
    if (overrides[k] !== undefined && overrides[k] !== '') {
      process.env[k] = overrides[k];
    } else if (k === 'AI_API_KEY' && aiUrlOverridden) {
      delete process.env[k];
    } else if (BASE_ENV[k] !== undefined) {
      process.env[k] = BASE_ENV[k];
    } else {
      delete process.env[k];
    }
  }
}

function saveSettingsFile(obj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpFile = path.join(DATA_DIR, `.settings.json.tmp.${process.pid}.${Date.now()}`);
  fs.writeFileSync(tmpFile, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmpFile, 0o600); } catch (_) {}
  fs.renameSync(tmpFile, SETTINGS_FILE);
  try { fs.chmodSync(SETTINGS_FILE, 0o600); } catch (_) {}
}

applySettingsToEnv(loadSettingsFile());
const DOWNLOADS_DIR = path.join(DATA_DIR, 'downloads');
const LIVE_DIR = path.join(DATA_DIR, 'live');
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.yaml');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const APP_PASSWORD = String(process.env.APP_PASSWORD || '').trim();

function hashPasswordWithSalt(password, salt) {
  if (!password) return '';
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

function saveAuthSecrets(secrets) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(AUTH_FILE, JSON.stringify(secrets, null, 2), { mode: 0o600 });
}

function loadAuthSecrets() {
  let secrets = null;
  try {
    if (fs.existsSync(AUTH_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
      if (parsed.sessionSecret && parsed.webhookToken) secrets = parsed;
    }
  } catch (_) {}
  let dirty = false;
  if (!secrets) {
    secrets = {
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      webhookToken: crypto.randomBytes(24).toString('hex'),
      passwordSalt: crypto.randomBytes(16).toString('hex'),
      passwordHash: ''
    };
    dirty = true;
  }
  if (!secrets.passwordSalt) {
    secrets.passwordSalt = crypto.randomBytes(16).toString('hex');
    dirty = true;
  }
  const currentHash = hashPasswordWithSalt(APP_PASSWORD, secrets.passwordSalt);
  if (secrets.passwordHash !== currentHash) {
    secrets.sessionSecret = crypto.randomBytes(32).toString('hex');
    secrets.passwordHash = currentHash;
    dirty = true;
  }
  if (dirty) saveAuthSecrets(secrets);
  return secrets;
}
let authSecrets = loadAuthSecrets();
function rotateSessionSecret() {
  authSecrets.sessionSecret = crypto.randomBytes(32).toString('hex');
  saveAuthSecrets(authSecrets);
}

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
  webpush.setVapidDetails('mailto:alerts@spacevault.local', keys.publicKey, keys.privateKey);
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
  // Collapse 13- vs 14-char Space ID variants into the same existing key
  let key = spaceId;
  if (!activeRecordings.has(key) && typeof key === "string" && key.length >= 12) {
    for (const k of activeRecordings.keys()) {
      if (k.startsWith(key) || key.startsWith(k)) {
        key = k;
        break;
      }
    }
  }
  spaceId = key;
  // Don't let generic placeholders overwrite real metadata
  if (patch.hostHandle === "unknown") delete patch.hostHandle;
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
  const normAvatar = (u) => typeof u === "string" && u.startsWith("http")
    ? u.replace(/_(normal|bigger|mini)\.(jpg|jpeg|png|webp)(\?.*)?$/i, "_400x400.$2")
    : null;
  const patched = { ...patch };
  if (patched.hostAvatar) patched.hostAvatar = normAvatar(patched.hostAvatar) || patched.hostAvatar;
  const updated = { ...existing, ...patched, hostAvatar: patched.hostAvatar || existing.hostAvatar || null };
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

const liveTsStalls = new Map();
function startCrashProofCapture(spaceId, playlistUrl) {
  if (String(process.env.CRASH_PROOF_LIVE_CAPTURE).toLowerCase() === 'false') return;
  const rec = activeRecordings.get(spaceId);
  if (rec && rec.ffmpegProc) return;
  const stallInfo = liveTsStalls.get(spaceId);
  if (stallInfo && stallInfo.count >= 2 && Date.now() - stallInfo.lastAt < 15 * 60 * 1000) return;

  const tsFile = path.join(LIVE_DIR, `${spaceId}.ts`);
  const stallSec = Number(process.env.LIVE_TS_STALL_SEC || 60);
  console.log(`[live-ts] Starting crash-proof MPEG-TS capture for ${spaceId}`);

  const ff = spawn('ffmpeg', ['-y', '-rw_timeout', '15000000', '-fflags', '+discardcorrupt', '-err_detect', 'ignore_err', '-i', playlistUrl, '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-f', 'mpegts', tsFile], { stdio: ['ignore', 'ignore', 'pipe'] });

  let lastErr = '';
  ff.stderr.on('data', (d) => {
    lastErr = (lastErr + d.toString()).slice(-1000);
  });

  const killTimer = setTimeout(() => {
    let size = 0;
    try { size = fs.existsSync(tsFile) ? fs.statSync(tsFile).size : 0; } catch (_) {}
    if (size <= 4096) {
      const prev = liveTsStalls.get(spaceId) || { count: 0, lastAt: 0 };
      liveTsStalls.set(spaceId, { count: prev.count + 1, lastAt: Date.now() });
      console.warn(`[live-ts] Stalled 0-byte capture for ${spaceId} after ${stallSec}s (stall #${prev.count + 1}); stopping ffmpeg`);
      try { ff.kill('SIGTERM'); } catch (_) {}
      setTimeout(() => { try { ff.kill('SIGKILL'); } catch (_) {} }, 3000);
    }
  }, stallSec * 1000);

  upsertActiveRecording(spaceId, { tsFile, ffmpegProc: ff });

  ff.on('error', (err) => {
    clearTimeout(killTimer);
    console.error(`[live-ts] Spawn error for ${spaceId}:`, err.message);
  });

  ff.on('close', async (code) => {
    clearTimeout(killTimer);
    console.log(`[live-ts] Capture exited for ${spaceId} (code ${code})`);
    if (code !== 0 && lastErr) {
      console.warn(`[live-ts] Last stderr for ${spaceId}: ${lastErr.trim().split(/\r?\n/).slice(-2).join(' | ')}`);
    }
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
        if (process.env.AUTO_TRANSCRIBE === 'true' && process.env.GROQ_API_KEY) {
          const sp = state.spaces[spaceId];
          const hasAudioNow = sp && sp.audioFile && fs.existsSync(sp.audioFile);
          const hasCaptionsNow = sp && sp.captionFile && fs.existsSync(sp.captionFile);
          if (hasAudioNow && !hasCaptionsNow) {
            console.log(`[transcribe] Auto-queuing ${spaceId} (no native captions found)`);
            enqueueSpaceTranscription(spaceId);
          }
        }
      } catch (e) {
        console.error(`[live-ts] Recovery failed for ${spaceId}:`, e.message);
      } finally {
        if (code === 0) activeRecordings.delete(spaceId);
      }
    }, 3000);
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
        urls: [`http://127.0.0.1:${PORT}/api/hooks/discord?token=${authSecrets.webhookToken}`]
      }
    }
  };
  fs.writeFileSync(CONFIG_FILE, yaml.dump(cfg), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (_) {}
}

function inspectCrawlerLine(line) {
  pushLog(line);
  const m=line.match(/Space info \| (\{.*\})/);if(m){try{const d=JSON.parse(m[1]),p={};if(d.username)p.hostHandle=d.username;if(d.title&&d.title!=="NA")p.title=d.title;const av=d.profile_image_url_https||d.avatar||d.hostAvatar||(d.admins&&d.admins[0]&&d.admins[0].user_results&&d.admins[0].user_results.result&&d.admins[0].user_results.result.legacy&&d.admins[0].user_results.result.legacy.profile_image_url_https);if(av)p.hostAvatar=av;if(d.id){upsertActiveRecording(d.id,p);return;}}catch(_){}}

  const idMatch = line.match(/\b(1(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])[A-Za-z0-9]{12,13})\b/);
  const urlMatch = line.match(/https:\/\/[^\s"']+\.m3u8[^\s"']*/);

  if (idMatch) {
    const spaceId = idMatch[1];
    if (/live|running|found|start|download|playlist/i.test(line)) {
      const userMatch = line.match(/@?([A-Za-z0-9_]{1,15})\s+(?:is live|started|space)/i);
      upsertActiveRecording(spaceId, userMatch ? { hostHandle: userMatch[1] } : {});
    }
    if (urlMatch) {
      let streamUrl = urlMatch[0];
      if (streamUrl.includes('master_playlist.m3u8')) {
        streamUrl = streamUrl.replace('master_playlist.m3u8', 'dynamic_playlist.m3u8?type=live');
      }
      startCrashProofCapture(spaceId, streamUrl);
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
  const m = base.match(/(1(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])[A-Za-z0-9]{12,13})/);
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
      const isRecovered = filePath.endsWith('_recovered.m4a');
      if (isRecovered && existing.audioFile && !existing.audioFile.endsWith('_recovered.m4a') && fs.existsSync(existing.audioFile)) {
        try { fs.unlinkSync(filePath); console.log(`[live-ts] Removed duplicate recovered backup: ${path.basename(filePath)}`); } catch (_) {}
        return;
      }
      existing.audioFile = filePath;
      if (!isRecovered) {
        const recPath = path.join(DOWNLOADS_DIR, `${spaceId}_recovered.m4a`);
        if (recPath !== filePath && fs.existsSync(recPath)) {
          try { fs.unlinkSync(recPath); console.log(`[live-ts] Removed duplicate recovered backup: ${path.basename(recPath)}`); } catch (_) {}
        }
      }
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

    const m = line.match(/^\[?(\d{1,2}):(\d{2})(?::(\d{2}))?\]?\s*(?:\|\s*)?@?([^:]+):\s*(.+)$/);
    if (m) {
      const a = Number(m[1]), b = Number(m[2]), c = m[3] ? Number(m[3]) : null;
      const startSec = c !== null ? a * 3600 + b * 60 + c : a * 60 + b;
      const handle = m[4].replace(/^[\s|@]+/, "").trim();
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
  if (transcript.length > 200000) {
    const step = Math.ceil(cues.length / 4000);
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
app.disable('x-powered-by');
const rawTrustProxy = String(process.env.TRUST_PROXY ?? 'loopback').trim();
const trustProxyVal = rawTrustProxy === 'false' || rawTrustProxy === '0'
  ? false
  : rawTrustProxy === 'true'
    ? true
    : /^\d+$/.test(rawTrustProxy)
      ? Number(rawTrustProxy)
      : (rawTrustProxy || 'loopback');
app.set('trust proxy', trustProxyVal);
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Optional Password Auth & Health Check ----------
const SESSION_COOKIE = 'sv_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const loginAttempts = new Map();
const globalLoginAttempts = { count: 0, resetAt: 0 };

function pruneLoginAttempts(now) {
  for (const [k, v] of loginAttempts.entries()) {
    if (now > v.resetAt) loginAttempts.delete(k);
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try { out[k] = decodeURIComponent(v); } catch (_) { out[k] = v; }
    }
  }
  return out;
}

function signSession(expMs) {
  const payload = String(expMs);
  const sig = crypto.createHmac('sha256', authSecrets.sessionSecret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function isAuthenticated(req) {
  if (!APP_PASSWORD) return true;
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token || !token.includes('.')) return false;
  const [expStr, sig] = token.split('.');
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = crypto.createHmac('sha256', authSecrets.sessionSecret).update(expStr).digest('hex');
  const a = Buffer.from(sig || '', 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isLoopback(req) {
  const ip = req.socket?.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function hasValidWebhookToken(req) {
  const supplied = String(req.query?.token || req.headers['x-webhook-token'] || '');
  if (!supplied) return false;
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(authSecrets.webhookToken, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isValidOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.get('host');
  } catch (_) {
    return false;
  }
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, authRequired: Boolean(APP_PASSWORD) });
});

app.get('/api/auth/status', (req, res) => {
  res.json({ authRequired: Boolean(APP_PASSWORD), authenticated: isAuthenticated(req) });
});

app.post('/api/auth/login', (req, res) => {
  if (!APP_PASSWORD) return res.json({ ok: true, authRequired: false });
  if (!isValidOrigin(req)) return res.status(403).json({ error: 'Forbidden origin' });
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  pruneLoginAttempts(now);
  if (now > globalLoginAttempts.resetAt) {
    globalLoginAttempts.count = 0;
    globalLoginAttempts.resetAt = now + RATE_WINDOW_MS;
  }
  if (globalLoginAttempts.count >= 50) {
    return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
  }
  const entry = loginAttempts.get(ip) || { count: 0, resetAt: now + RATE_WINDOW_MS };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + RATE_WINDOW_MS; }
  if (entry.count >= 10) {
    return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  }
  const supplied = String(req.body?.password || '');
  const a = crypto.createHash('sha256').update(supplied).digest();
  const b = crypto.createHash('sha256').update(APP_PASSWORD).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    entry.count += 1;
    loginAttempts.set(ip, entry);
    globalLoginAttempts.count += 1;
    return res.status(401).json({ error: 'Invalid password' });
  }
  loginAttempts.delete(ip);
  const exp = now + SESSION_TTL_MS;
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(signSession(exp))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`);
  return res.json({ ok: true });
});

app.post('/api/auth/logout', (req, res) => {
  if (!isValidOrigin(req)) return res.status(403).json({ error: 'Forbidden origin' });
  if (APP_PASSWORD && isAuthenticated(req)) rotateSessionSecret();
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  return res.json({ ok: true });
});

app.use('/api', (req, res, next) => {
  if (req.path === '/hooks/discord' && hasValidWebhookToken(req) && isLoopback(req)) return next();
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isValidOrigin(req)) {
    return res.status(403).json({ error: 'Forbidden origin' });
  }
  if (!APP_PASSWORD) return next();
  if (req.path === '/health' || req.path.startsWith('/auth/')) return next();
  if (isAuthenticated(req)) return next();
  return res.status(401).json({ error: 'Authentication required' });
});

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

app.post('/api/record/stop', express.json(), (req, res) => {
  const rawId = (req.body && (req.body.spaceId || req.body.id) || "").trim();
  if (!rawId) return res.status(400).json({ error: "Missing spaceId" });

  let key = rawId;
  if (!activeRecordings.has(key) && key.length >= 12) {
    for (const k of activeRecordings.keys()) {
      if (k.startsWith(key) || key.startsWith(k)) {
        key = k;
        break;
      }
    }
  }

  const rec = activeRecordings.get(key);
  let stopped = false;

  const mProc = manualProcs.get(key);
  if (mProc && typeof mProc.kill === "function") {
    try { mProc.kill("SIGTERM"); stopped = true; } catch (_) {}
    manualProcs.delete(key);
  }
  if (rec) {
    // Preserve live metadata before deleting so _recovered.m4a ingest keeps it
    if (rec.hostHandle && rec.hostHandle !== "manual" && rec.hostHandle !== "unknown") {
      const cur = state.spaces[key] || {
        id: key,
        title: rec.title || `X Space (${key})`,
        hostName: rec.hostHandle,
        hostHandle: rec.hostHandle,
        audioFile: null,
        captionFile: null,
        metaFile: null,
        startedAt: rec.startedAt || Date.now(),
        duration: 0,
        speakers: [],
        progress: 0,
        playbackRate: 1,
        summary: null,
        createdAt: Date.now()
      };
      if (cur.hostHandle === "unknown") cur.hostHandle = rec.hostHandle;
      if (cur.hostName === "Unknown Host") cur.hostName = rec.hostHandle;
      if (rec.title && !rec.title.startsWith("Manual Capture (") && cur.title.startsWith("X Space (")) {
        cur.title = rec.title;
      }
      if (rec.hostAvatar && !cur.hostAvatar) cur.hostAvatar = rec.hostAvatar;
      state.spaces[key] = cur;
      saveState();
    }
    for (const p of [rec.proc, rec.ffmpegProc]) {
      if (p && typeof p.kill === "function") {
        try { p.kill("SIGTERM"); stopped = true; } catch (_) {}
      }
    }
    stopLiveHls(key);
    activeRecordings.delete(key);
  }

  // Fallback: only if no tracked PID was stopped, target orphaned ffmpeg for this spaceId
  if (!stopped) {
    try {
      const { execFileSync } = require("child_process");
      const safePrefix = key.replace(/[^A-Za-z0-9]/g, "").slice(0, 13);
      if (safePrefix.length >= 12) {
        execFileSync("pkill", ["-TERM", "-f", `ffmpeg.*${safePrefix}`], { stdio: "ignore" });
        stopped = true;
      }
    } catch (_) {}
  }

  return res.json({ ok: true, spaceId: key, stopped });
});

let diskCache = { ts: 0, value: null };
async function getDiskStatus(targetPath = DATA_DIR) {
  const now = Date.now();
  if (diskCache.value && now - diskCache.ts < 60000) return diskCache.value;
  try {
    const st = await fs.promises.statfs(targetPath);
    const blockSize = Number(st.bsize || 0);
    const totalBytes = Number(st.blocks || 0) * blockSize;
    const freeBytes = Number(st.bavail ?? st.bfree ?? 0) * blockSize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
    const value = { mount: targetPath, totalBytes, freeBytes, usedBytes, usedPct };
    diskCache = { ts: now, value };
    return value;
  } catch {
    return diskCache.value || null;
  }
}

const ZERO_BYTE_GRACE_MS = 180000;
const MAX_ZERO_BYTE_STALLS = 3;

function evictStalledZeroByteRecordings(now = Date.now()) {
  for (const [key, r] of activeRecordings.entries()) {
    if (!r) continue;
    let bytes = r.bytes || 0;
    if (r.tsFile && fs.existsSync(r.tsFile)) {
      try {
        bytes = fs.statSync(r.tsFile).size;
      } catch {}
    }
    if (bytes > 0) {
      r.zeroByteStalls = 0;
      r.lastNonZeroAt = now;
      continue;
    }
    const startedAt = r.startedAt || now;
    if (now - startedAt < ZERO_BYTE_GRACE_MS) continue;

    r.zeroByteStalls = (r.zeroByteStalls || 0) + 1;
    if (r.zeroByteStalls >= MAX_ZERO_BYTE_STALLS) {
      try {
        if (r.proc && !r.proc.killed) r.proc.kill('SIGTERM');
      } catch {}
      console.log(`[SpaceVault] Evicted stalled 0-byte recording ${key} (${r.hostHandle || 'unknown'}) after ${r.zeroByteStalls} checks`);
      activeRecordings.delete(key);
    }
  }
}

app.get('/api/settings', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const saved = loadSettingsFile();
  const secrets = {};
  for (const k of SECRET_SETTING_KEYS) {
    secrets[k] = {
      configured: Boolean(process.env[k]),
      source: saved[k] ? 'ui' : (process.env[k] && BASE_ENV[k] ? 'env' : 'none')
    };
  }
  const values = {};
  for (const k of PLAIN_SETTING_KEYS) {
    values[k] = process.env[k] || '';
  }
  res.json({ secrets, values });
});

app.post('/api/settings', (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
  if (!body) return res.status(400).json({ error: 'Invalid JSON body' });

  let current;
  try {
    current = loadSettingsFile({ strict: true });
  } catch (e) {
    return res.status(500).json({ error: 'Existing settings.json is corrupt; refusing to overwrite.' });
  }

  const prevAuth = process.env.TWITTER_AUTH_TOKEN || '';
  const prevCsrf = process.env.TWITTER_CSRF_TOKEN || '';
  const prevAiUrl = process.env.AI_API_URL || '';
  const hadUiAiKey = Boolean(current.AI_API_KEY);
  const ctrlRe = /[\x00-\x1f\x7f]/;

  const validateStr = (key, raw) => {
    const val = String(raw).trim();
    if (val.length > 2000) return { error: `${key} exceeds maximum length of 2000 characters` };
    if (ctrlRe.test(val)) return { error: `${key} contains invalid control characters` };
    return { val };
  };

  const clearKeys = Array.isArray(body.clearKeys) ? body.clearKeys : [];
  for (const k of clearKeys) {
    if (ALL_SETTING_KEYS.includes(k)) delete current[k];
  }

  let newAiKeyProvided = false;
  for (const k of SECRET_SETTING_KEYS) {
    if (body[k] !== undefined && body[k] !== null && String(body[k]).trim() !== '') {
      const check = validateStr(k, body[k]);
      if (check.error) return res.status(400).json({ error: check.error });
      current[k] = check.val;
      if (k === 'AI_API_KEY') newAiKeyProvided = true;
    }
  }

  for (const k of PLAIN_SETTING_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(body, k)) continue;
    const check = validateStr(k, body[k] ?? '');
    if (check.error) return res.status(400).json({ error: check.error });
    const val = check.val;

    if (val === '') {
      delete current[k];
      continue;
    }
    if (k === 'AI_API_URL') {
      try {
        const u = new URL(val);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          return res.status(400).json({ error: 'AI_API_URL must use http:// or https://' });
        }
      } catch (_) {
        return res.status(400).json({ error: 'AI_API_URL must be a valid http(s) URL' });
      }
    } else if (k === 'AUTO_TRANSCRIBE' || k === 'AUTO_SUMMARIZE') {
      const low = val.toLowerCase();
      if (low !== 'true' && low !== 'false') {
        return res.status(400).json({ error: `${k} must be "true" or "false"` });
      }
      current[k] = low;
      continue;
    } else if (k === 'MAX_MANUAL_RECORDINGS') {
      if (!/^\d+$/.test(val)) {
        return res.status(400).json({ error: 'MAX_MANUAL_RECORDINGS must be an integer between 1 and 50' });
      }
      const n = Number(val);
      if (n < 1 || n > 50) {
        return res.status(400).json({ error: 'MAX_MANUAL_RECORDINGS must be between 1 and 50' });
      }
    }
    current[k] = val;
  }

  const nextAiUrl = current.AI_API_URL !== undefined ? current.AI_API_URL : (BASE_ENV.AI_API_URL || '');
  let aiKeyCleared = false;
  if (nextAiUrl !== prevAiUrl && !newAiKeyProvided) {
    if (hadUiAiKey || BASE_ENV.AI_API_KEY) {
      delete current.AI_API_KEY;
      aiKeyCleared = true;
    }
  }

  try {
    saveSettingsFile(current);
  } catch (e) {
    return res.status(500).json({ error: 'Failed to save settings.json: ' + e.message });
  }
  applySettingsToEnv(current);

  const cookiesChanged = (process.env.TWITTER_AUTH_TOKEN || '') !== prevAuth || (process.env.TWITTER_CSRF_TOKEN || '') !== prevCsrf;
  if (cookiesChanged) {
    pushLog('X cookies updated via Settings. Restarting crawler...');
    restartCrawler();
  }

  res.json({ ok: true, cookiesChanged, aiKeyCleared });
});

app.get('/api/status', async (_req, res) => {
  evictStalledZeroByteRecordings();
  const active = [...activeRecordings.values()].map((r) => {
    let bytes = r.bytes || 0;
    if (r.tsFile && fs.existsSync(r.tsFile)) {
      bytes = fs.statSync(r.tsFile).size;
    }
    return {
      id: r.id,
      hostHandle: r.hostHandle,
        hostAvatar: r.hostAvatar || null,
      title: r.title,
      startedAt: r.startedAt,
      elapsedSec: Math.floor((Date.now() - r.startedAt) / 1000),
      crashProofBytes: bytes
    };
  });

  const disk = await getDiskStatus(DATA_DIR);
  res.json({
    crawlerRunning: Boolean(crawlerProc),
    hasCookies: Boolean(process.env.TWITTER_AUTH_TOKEN && process.env.TWITTER_CSRF_TOKEN),
    aiConfigured: Boolean(process.env.AI_API_URL),
    aiModel: process.env.AI_MODEL || null,
    disk,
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

let cachedTweetQueryId = null;

async function getTweetQueryId() {
  if (cachedTweetQueryId) return cachedTweetQueryId;
  try {
    const html = await (await fetch("https://x.com", {
      headers: { "user-agent": "Mozilla/5.0" }
    })).text();
    const scripts = [...new Set(html.match(/https:\/\/abs\.twimg\.com\/responsive-web\/client-web\/main\.[A-Za-z0-9]+\.js/g) || [])];
    for (const sUrl of scripts.slice(0, 3)) {
      const js = await (await fetch(sUrl)).text();
      const m = js.match(/queryId:"([A-Za-z0-9_-]{20,})",operationName:"TweetResultByRestId"/);
      if (m) {
        cachedTweetQueryId = m[1];
        return cachedTweetQueryId;
      }
    }
  } catch (_) {}
  return null;
}

async function resolveSpaceUrl(rawUrl) {
  const direct = rawUrl.match(/https?:\/\/(?:x|twitter)\.com\/i\/spaces\/(1(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{11,14})/);
  if (direct) return { spaceId: direct[1], spaceUrl: direct[0].replace(/^http:/, "https:") };

  const statusMatch = rawUrl.match(/https?:\/\/(?:x|twitter)\.com\/([^/]+)\/status\/(\d+)/);
  if (!statusMatch) return null;
  const [, handle, tweetId] = statusMatch;

  // 1) Cookie-authenticated X GraphQL (auto-discovers current queryId)
  const authToken = process.env.TWITTER_AUTH_TOKEN;
  const csrfToken = process.env.TWITTER_CSRF_TOKEN;
  if (authToken && csrfToken) {
    try {
      const queryId = await getTweetQueryId();
      if (queryId) {
        const variables = encodeURIComponent(JSON.stringify({
          tweetId,
          withCommunity: false,
          includePromotedContent: false,
          withVoice: true
        }));
        const features = encodeURIComponent(JSON.stringify({
          creator_subscriptions_tweet_preview_api_enabled: true,
          responsive_web_graphql_exclude_directive_enabled: true,
          verified_phone_label_enabled: false,
          responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
          responsive_web_graphql_timeline_navigation_enabled: true,
          tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
          longform_notetweets_consumption_enabled: true
        }));
        const r = await fetch(`https://x.com/i/api/graphql/${queryId}/TweetResultByRestId?variables=${variables}&features=${features}`, {
          headers: {
            "authorization": "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
            "x-csrf-token": csrfToken,
            "cookie": `auth_token=${authToken}; ct0=${csrfToken}`,
            "user-agent": "Mozilla/5.0"
          }
        });
        if (r.status === 404) cachedTweetQueryId = null;
        if (r.ok) {
          const text = await r.text();
          const spMatch =
            text.match(/https:\/\/(?:x|twitter)\.com\/i\/spaces\/(1[A-Za-z0-9]{10,15})/) ||
            text.match(/"broadcast_id":"(1[A-Za-z0-9]{10,15})"/) ||
            text.match(/"id":"(1[A-Za-z0-9]{10,15})"/);
          if (spMatch) {
            const avatarMatch = text.match(/"profile_image_url_https":"([^"]+)"/);
            return {
              spaceId: spMatch[1],
              spaceUrl: `https://x.com/i/spaces/${spMatch[1]}`,
              hostHandle: handle || "manual",
              hostAvatar: avatarMatch ? avatarMatch[1].replace(/\\\//g, "/") : null
            };
          }
        }
      }
    } catch (_) {}
  }

  // 2) Fallback: public fxtwitter API (exposes expanded card URLs without auth)
  try {
    const r = await fetch(`https://api.fxtwitter.com/${encodeURIComponent(handle)}/status/${tweetId}`, {
      headers: { "user-agent": "SpaceVault/1.0" }
    });
    if (r.ok) {
      const text = await r.text();
      const spMatch = text.match(/https?:\/\/(?:x|twitter)\.com\/i\/spaces\/(1[A-Za-z0-9]{10,15})/);
      if (spMatch) {
        let hostAvatar = null;
        try { hostAvatar = JSON.parse(text)?.tweet?.author?.avatar_url || null; } catch (_) {}
        return {
          spaceId: spMatch[1],
          spaceUrl: `https://x.com/i/spaces/${spMatch[1]}`,
          hostHandle: handle || "manual",
          hostAvatar
        };
      }
    }
  } catch (_) {}

  return null;
}

app.post('/api/record', async (req, res) => {
  const url = String(req.body.url || "").trim();
  let resolved;
  try {
    resolved = await resolveSpaceUrl(url);
  } catch (err) {
    console.error('[record] resolveSpaceUrl failed:', err.message);
    return res.status(502).json({ error: "Failed to resolve Space URL. Try again." });
  }
  if (!resolved) {
    return res.status(400).json({ error: "Paste a valid Space URL or an X post link that contains a Space" });
  }

  const { spaceId, spaceUrl, hostHandle, hostAvatar } = resolved;
  if (manualProcs.has(spaceId)) return res.json({ ok: true, spaceId, status: "already_recording" });
  const maxConcurrent = Number(process.env.MAX_MANUAL_RECORDINGS || 3);
  if (manualProcs.size >= maxConcurrent) {
    return res.status(429).json({ error: `Max concurrent manual recordings (${maxConcurrent}) reached` });
  }

  upsertActiveRecording(spaceId, {
    hostHandle: hostHandle || "manual",
    title: `Manual Capture (${spaceId})`,
    ...(hostAvatar ? { hostAvatar } : {})
  });

  const proc = spawn("twspace-crawler", ["--id", spaceId], {
    cwd: DOWNLOADS_DIR,
    env: { ...process.env }
  });
  manualProcs.set(spaceId, proc);
  proc.on("error", (err) => {
    console.error(`[record] Spawn error for ${spaceId}:`, err.message);
    manualProcs.delete(spaceId);
    activeRecordings.delete(spaceId);
  });

  const attachLineBuffer = (stream) => {
    let buf = "";
    stream.on("data", (b) => {
      buf += b.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || "";
      lines.forEach(inspectCrawlerLine);
    });
    stream.on("end", () => {
      if (buf.trim()) inspectCrawlerLine(buf);
      buf = "";
    });
  };
  attachLineBuffer(proc.stdout);
  attachLineBuffer(proc.stderr);

  proc.on("close", () => {
    manualProcs.delete(spaceId);
    const cur = activeRecordings.get(spaceId);
    if (cur && !cur.ffmpegProc) {
      activeRecordings.delete(spaceId);
    }
  });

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

  if (range && fileSize > 0) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) {
      return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
    }
    let start, end;
    if (match[1] === '' && match[2] !== '') {
      const suffixLen = parseInt(match[2], 10);
      if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
        return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
      }
      start = Math.max(0, fileSize - suffixLen);
      end = fileSize - 1;
    } else {
      start = match[1] === '' ? 0 : parseInt(match[1], 10);
      end = match[2] === '' ? fileSize - 1 : Math.min(parseInt(match[2], 10), fileSize - 1);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || start > end) {
      return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType
    });
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.end(); });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType
    });
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.end(); });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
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

// ---------- Groq Whisper Auto-Transcription ----------
const GROQ_CHUNK_SECONDS = 600; // 20 min -> ~4.8 MB at 32 kbps mono MP3
const GROQ_TRANSCRIBE_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const txQueue = [];
const txInQueue = new Set();
let txRunning = false;

function splitAudioForGroq(audioPath, tmpDir) {
  const { spawn: _spawn } = require("child_process");
  return new Promise((resolve, reject) => {
    const outPattern = path.join(tmpDir, "chunk_%03d.mp3");
    const args = [
      "-hide_banner", "-loglevel", "error",
      "-threads", "1",
      "-i", audioPath,
      "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k",
      "-f", "segment", "-segment_time", String(GROQ_CHUNK_SECONDS),
      "-reset_timestamps", "1",
      outPattern
    ];
    const ff = _spawn("ffmpeg", args);
    let stderr = "";
    ff.stderr.on("data", d => { stderr += d.toString(); });
    ff.on("error", reject);
    ff.on("close", code => {
      if (code !== 0) return reject(new Error(`ffmpeg split failed (${code}): ${stderr.trim()}`));
      const files = fs.readdirSync(tmpDir)
        .filter(f => f.startsWith("chunk_") && f.endsWith(".mp3"))
        .sort()
        .map(f => path.join(tmpDir, f));
      resolve(files);
    });
  });
}

async function callGroqWhisper(chunkPath, apiKey, model, attempt = 1) {
  const buf = fs.readFileSync(chunkPath);
  const form = new FormData();
  form.append("file", new Blob([buf], { type: "audio/mpeg" }), path.basename(chunkPath));
  form.append("model", model);
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "segment");

  const res = await fetch(GROQ_TRANSCRIBE_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(120000)
  });

  if (res.status === 429 && attempt <= 4) {
    const retryAfter = Number(res.headers.get("retry-after")) || (15 * attempt);
    console.log(`[transcribe] Groq 429 rate limit on ${path.basename(chunkPath)} — waiting ${retryAfter}s (attempt ${attempt}/4)`);
    await new Promise(r => setTimeout(r, retryAfter * 1000));
    return callGroqWhisper(chunkPath, apiKey, model, attempt + 1);
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Groq HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }
  return res.json();
}

async function runSpaceTranscription(spaceId) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error("GROQ_API_KEY is not configured");
  const space = state.spaces[spaceId];
  if (!space || !space.audioFile || !fs.existsSync(space.audioFile)) {
    throw new Error("Space audio file not found");
  }

  const _os = require("os");
  const model = process.env.GROQ_WHISPER_MODEL || "whisper-large-v3-turbo";
  const baseNoExt = space.audioFile.replace(/\.m4a$/i, "");
  const outTxt = `${baseNoExt} CC.txt`;
  const tmpDir = fs.mkdtempSync(path.join(_os.tmpdir(), `sv_tx_${spaceId}_`));

  try {
    console.log(`[transcribe] Splitting ${path.basename(space.audioFile)} into ${Math.round(GROQ_CHUNK_SECONDS / 60)}m chunks...`);
    const chunks = await splitAudioForGroq(space.audioFile, tmpDir);
    if (!chunks.length) throw new Error("ffmpeg produced 0 audio chunks");

    const lines = [];
    for (let i = 0; i < chunks.length; i++) {
      console.log(`[transcribe] ${spaceId}: chunk ${i + 1}/${chunks.length} -> Groq (${model})`);
      const data = await callGroqWhisper(chunks[i], apiKey, model);
      const offsetSec = i * GROQ_CHUNK_SECONDS;

      if (Array.isArray(data.segments) && data.segments.length) {
        for (const seg of data.segments) {
          const text = (seg.text || "").replace(/\s+/g, " ").trim();
          if (!text) continue;
          const s = Math.max(0, Math.floor(offsetSec + Number(seg.start || 0)));
          const hh = String(Math.floor(s / 3600)).padStart(2, "0");
          const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
          const ss = String(s % 60).padStart(2, "0");
          lines.push(`[${hh}:${mm}:${ss}] Speaker: ${text}`);
        }
      } else if (data.text && data.text.trim()) {
        const s = Math.max(0, Math.floor(offsetSec));
        const hh = String(Math.floor(s / 3600)).padStart(2, "0");
        const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
        const ss = String(s % 60).padStart(2, "0");
        lines.push(`[${hh}:${mm}:${ss}] Speaker: ${data.text.trim()}`);
      }
    }

    if (!lines.length) throw new Error("Groq returned empty transcript");
    fs.writeFileSync(outTxt, lines.join("\n") + "\n", "utf8");
    space.captionFile = outTxt;
    saveState();
    console.log(`[transcribe] Done ${spaceId}: saved ${lines.length} lines -> ${path.basename(outTxt)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function enqueueSpaceTranscription(spaceId) {
  if (txInQueue.has(spaceId)) return { queued: false, reason: "already_queued" };
  txInQueue.add(spaceId);
  txQueue.push(spaceId);
  drainTxQueue();
  return { queued: true, position: txQueue.length };
}

async function drainTxQueue() {
  if (txRunning) return;
  txRunning = true;
  while (txQueue.length) {
    const id = txQueue.shift();
    try {
      await runSpaceTranscription(id);
    } catch (err) {
      console.error(`[transcribe] Failed ${id}:`, err.message);
    } finally {
      txInQueue.delete(id);
    }
  }
  txRunning = false;
}

app.get("/api/transcription/status", (req, res) => {
  res.json({ running: txRunning, queuedIds: Array.from(txInQueue), configured: Boolean(process.env.GROQ_API_KEY) });
});

app.post("/api/spaces/:id/transcribe", (req, res) => {
  if (!process.env.GROQ_API_KEY) return res.status(400).json({ error: "GROQ_API_KEY not configured" });
  const space = state.spaces[req.params.id];
  if (!space) return res.status(404).json({ error: "Space not found" });
  if (!space.audioFile || !fs.existsSync(space.audioFile)) {
    return res.status(400).json({ error: "Audio file not found" });
  }
  const result = enqueueSpaceTranscription(req.params.id);
  res.status(202).json({ ok: true, ...result });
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

  // Auto-backup Space files into /app/backups/downloads/<user>/ before deleting from Library
  const srcFiles = [space.audioFile, space.captionFile, space.metaFile].filter(f => f && fs.existsSync(f));
  if (space.audioFile && space.audioFile.endsWith(".m4a")) {
    const baseNoExt = space.audioFile.slice(0, -4);
    for (const extra of [baseNoExt + " CC.json", baseNoExt + " CC.txt"]) {
      if (fs.existsSync(extra) && !srcFiles.includes(extra)) srcFiles.push(extra);
    }
  }
  if (srcFiles.length) {
    try {
      const relUser = space.audioFile
        ? path.basename(path.dirname(space.audioFile))
        : (space.hostHandle || "unknown").replace(/^@/, "");
      const safeUser = relUser && relUser !== "." && relUser !== "downloads" ? relUser : "unknown";
      const dstDir = path.join(BACKUP_DOWNLOADS, safeUser);
      fs.mkdirSync(dstDir, { recursive: true });
      for (const f of srcFiles) {
        fs.copyFileSync(f, path.join(dstDir, path.basename(f)));
      }
    } catch (err) {
      console.error("[backup] auto-backup on delete failed:", err.message);
    }
  }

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
  const missPath = path.join(avatarCacheDir, handle.toLowerCase() + ".miss");

  if (fs.existsSync(filePath) && fs.statSync(filePath).size > 200) {
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "private, max-age=86400");
    return fs.createReadStream(filePath).pipe(res);
  }

  const isNegCached = fs.existsSync(missPath) && (Date.now() - fs.statSync(missPath).mtimeMs < 86400000);
  const sources = isNegCached ? [] : [
    "https://unavatar.io/x/" + handle
  ];

  for (const url of sources) {
    try {
      const headers = (url.includes("unavatar.io") && process.env.UNAVATAR_API_KEY) ? { "x-api-key": process.env.UNAVATAR_API_KEY } : {}; const r = await fetch(url, { redirect: "follow", headers, signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 200) continue;
      fs.writeFileSync(filePath, buf);
      res.setHeader("Content-Type", r.headers.get("content-type") || "image/jpeg");
      res.setHeader("Cache-Control", "private, max-age=86400");
      return res.send(buf);
    } catch (_) {}
  }

  if (!isNegCached) {
    try { fs.writeFileSync(missPath, ""); } catch (_) {}
  }

  // SV_AVATAR_FALLBACK
  const initials = (handle.slice(0, 2) || "SV").toUpperCase();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#1f2937"/><text x="128" y="148" text-anchor="middle" fill="#e5e7eb" font-family="sans-serif" font-size="88" font-weight="700">' + initials + '</text></svg>';
  res.setHeader("Content-Type", "image/svg+xml");
  res.setHeader("Cache-Control", "private, max-age=3600");
  return res.send(svg);
});



// === Live Time-Shifted HLS Playback ===
const liveHlsProcs = new Map();
const LIVE_HLS_ROOT = "/tmp/spacevault_hls";

function stopLiveHls(spaceId) {
  const entry = liveHlsProcs.get(spaceId);
  if (entry) {
    try { entry.tail && entry.tail.kill("SIGTERM"); } catch (_) {}
    try { entry.ff && entry.ff.kill("SIGTERM"); } catch (_) {}
    liveHlsProcs.delete(spaceId);
  }
}

app.get("/api/live/:spaceId/playlist.m3u8", (req, res) => {
  const spaceId = String(req.params.spaceId || "").replace(/[^A-Za-z0-9_-]/g, "");
  if (!spaceId) return res.status(400).end();
  const tsFile = path.join(LIVE_DIR, `${spaceId}.ts`);
  if (!fs.existsSync(tsFile)) return res.status(404).json({ error: "Live recording not found" });

  const outDir = path.join(LIVE_HLS_ROOT, spaceId);
  const playlist = path.join(outDir, "playlist.m3u8");
  fs.mkdirSync(outDir, { recursive: true });

  if (!liveHlsProcs.has(spaceId)) {
    stopLiveHls(spaceId);
    const tail = spawn("tail", ["-c", "+1", "-f", tsFile], { stdio: ["ignore", "pipe", "ignore"] });
    const ff = spawn("ffmpeg", [
      "-y",
      "-i", "pipe:0",
      "-c", "copy",
      "-f", "hls",
      "-hls_time", "4",
      "-hls_list_size", "0",
      "-hls_playlist_type", "event",
      "-hls_flags", "omit_endlist",
      "-hls_segment_filename", path.join(outDir, "seg_%05d.ts"),
      playlist
    ], { stdio: ["pipe", "ignore", "ignore"] });
    tail.stdout.pipe(ff.stdin);
    tail.on("error", () => stopLiveHls(spaceId));
    ff.stdin.on("error", () => stopLiveHls(spaceId));
    ff.on("close", () => stopLiveHls(spaceId));
    ff.on("error", () => stopLiveHls(spaceId));
    liveHlsProcs.set(spaceId, { tail, ff });
  }

  let tries = 0;
  const wait = () => {
    if (fs.existsSync(playlist) && fs.statSync(playlist).size > 0) {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      return res.sendFile(playlist);
    }
    if (++tries > 25) return res.status(504).json({ error: "HLS stream still initializing" });
    setTimeout(wait, 200);
  };
  wait();
});

app.get("/api/live/:spaceId/:seg", (req, res) => {
  const spaceId = String(req.params.spaceId || "").replace(/[^A-Za-z0-9_-]/g, "");
  const seg = String(req.params.seg || "").replace(/[^A-Za-z0-9_.-]/g, "");
  if (!spaceId || !seg.endsWith(".ts")) return res.status(400).end();
  const segPath = path.join(LIVE_HLS_ROOT, spaceId, seg);
  if (!fs.existsSync(segPath)) return res.status(404).end();
  res.setHeader("Content-Type", "video/mp2t");
  res.setHeader("Cache-Control", "private, max-age=3600");
  return res.sendFile(segPath);
});
// === End Live Time-Shifted HLS Playback ===

// === SpaceVault Backups Manager API ===
const BACKUP_ROOT = path.resolve(process.env.BACKUP_DIR || '/app/backups');
const BACKUP_DOWNLOADS = require("path").join(BACKUP_ROOT, "downloads");
const LIVE_DOWNLOADS = path.join(DATA_DIR, "downloads");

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
      const sid = idMatch ? idMatch[1] : base;
      let recordedAt = null;
      if (typeof state !== "undefined" && state.spaces && state.spaces[sid]) {
        recordedAt = state.spaces[sid].startedAt || state.spaces[sid].createdAt || null;
      }
      if (!recordedAt) {
        const dm2 = f.match(/\[[^\]]+\]\[(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\]/);
        const dm = f.match(/\[[^\]]+\]\[(\d{4})-?(\d{2})-?(\d{2})(?:[_T-]?(\d{2})(\d{2})(\d{2})?)?\]/);
        if (dm2) {
          const y = 2000 + Number(dm2[1]), mo = Number(dm2[2]) - 1, d = Number(dm2[3]);
          const hh = Number(dm2[4] || 0), mm = Number(dm2[5] || 0);
          const dt = new Date(Date.UTC(y, mo, d, hh, mm, 0));
          if (!isNaN(dt.getTime())) recordedAt = dt.getTime();
        } else if (dm) {
          const y = Number(dm[1]), mo = Number(dm[2]) - 1, d = Number(dm[3]);
          const hh = Number(dm[4] || 0), mm = Number(dm[5] || 0), ss = Number(dm[6] || 0);
          const dt = new Date(Date.UTC(y, mo, d, hh, mm, ss));
          if (!isNaN(dt.getTime())) recordedAt = dt.getTime();
        }
      }
      out.push({
        id: sid,
        user,
        file: f,
        base,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        recordedAt: recordedAt || st.mtimeMs,
        hasJson,
        hasTxt,
        liveExists
      });
    }
  }
  out.sort((a, b) => (b.recordedAt || b.mtimeMs) - (a.recordedAt || a.mtimeMs));
  return out;
}


const BACKUP_AVATARS = require("path").join(BACKUP_ROOT, "avatars");
app.get("/api/backups/avatar/:user", (req, res) => {
  const user = String(req.params.user || "").replace(/[^A-Za-z0-9_]/g, "");
  if (!user) return res.status(400).end();
  return res.redirect(302, `/api/avatar/${encodeURIComponent(user)}`);
});
app.get("/api/backups", (req, res) => {
  try {
    const items = listBackupM4aFiles().map((it) => ({
      ...it,
      avatarUrl: `/api/backups/avatar/${encodeURIComponent(it.user)}`
    }));
    res.json({ ok: true, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.post("/api/backups/restore", (req, res) => {
  const _fs = require("fs");
  const _path = require("path");
  try {
    const { user, base } = req.body || {};
    if (typeof user !== "string" || typeof base !== "string" || !user || !base || user.includes("..") || base.includes("..") || /[\/\\\0]/.test(user) || /[\/\\\0]/.test(base)) {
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
    if (typeof user !== "string" || typeof base !== "string" || !user || !base || user.includes("..") || base.includes("..") || /[\/\\\0]/.test(user) || /[\/\\\0]/.test(base)) {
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
  if (!APP_PASSWORD) {
    console.warn('[spacevault] WARNING: APP_PASSWORD is not set — web UI and API are unlocked. Fine for localhost/Tailscale/Umbrel; set APP_PASSWORD before exposing publicly.');
  }
  startWatcher();
  restartCrawler();
});

// AI_FETCH_ERR
