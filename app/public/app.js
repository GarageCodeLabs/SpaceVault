
function setAvatarElement(imgId, fallbackId, handle, flexFallback = false) {
  const clean = String(handle || "").replace(/^@/, "").trim();
  const img = document.getElementById(imgId);
  const fb = document.getElementById(fallbackId);
  const initials = (clean.slice(0, 2) || "SP").toUpperCase();
  if (fb) fb.textContent = initials;
  if (!img) return;
  if (!clean) {
    img.style.display = "none";
    if (fb) fb.style.display = flexFallback ? "inline-flex" : "inline-flex";
    return;
  }
  img.style.display = "inline-block";
  if (fb) fb.style.display = "none";
  img.onerror = () => {
    img.onerror = null;
    img.style.display = "none";
    if (fb) fb.style.display = "inline-flex";
  };
  img.src = "/api/avatar/" + encodeURIComponent(clean);
}

const audio = document.getElementById('audioEl');
const seekBar = document.getElementById('seekBar');
const speeds = [1.0, 1.25, 1.5, 1.75, 2.0];

let currentSpace = null;
let currentTranscript = [];
let activeCueIndex = -1;
let isSeeking = false;
let lastSavedProgress = 0;
let lastMediaSessionHandle = '';

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function fmtSize(bytes) {
  if (!bytes) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function switchTab(name) {
  const target = document.getElementById(`tab-${name}`);
  if (!target) return;
  document.querySelectorAll('.tab').forEach((el) => el.classList.remove('active'));
  document.querySelectorAll('nav.bottom button, .sv-segmented-bar button').forEach((el) => el.classList.remove('active'));
  target.classList.add('active');
  document.querySelectorAll(`nav.bottom button[data-tab="${name}"], .sv-segmented-bar button[data-tab="${name}"]`).forEach((el) => el.classList.add('active'));
}

async function loadLibrary() {
  const res = await fetch('/api/spaces');
  const spaces = await res.json();
  try { svSyncLibraryBadge(spaces); } catch (_) {}
  const container = document.getElementById('libraryList');

  if (!spaces.length) {
    container.innerHTML = '<div class="empty">No recorded Spaces yet.<br/>Add X accounts in the Accounts tab or paste a live Space URL in Live.</div>';
    return;
  }

  container.innerHTML = spaces.map((s) => {
    const pct = s.duration ? Math.min(100, Math.round((s.progress / s.duration) * 100)) : 0;
    const date = new Date(s.startedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return `
      <div class="card sv-lib-card" onclick="openPlayer('${s.id}')" style="cursor:pointer;">
        <div class="between" style="align-items:flex-start;gap:12px;">
          <div style="min-width:0;flex:1;">
            <div class="space-title" style="margin-bottom:6px;">${escapeHtml(s.title)}</div>
            <div class="meta" style="align-items:center;gap:8px;">
              <span style="display:inline-flex;align-items:center;gap:6px;">
                ${String(s.hostHandle || '').replace(/^@/, '').trim().toLowerCase() !== 'unknown' && String(s.hostHandle || '').trim()
                  ? `<img class="lib-avatar" style="width:22px;height:22px;flex:0 0 22px;" src="/api/avatar/${encodeURIComponent(String(s.hostHandle || '').replace(/^@/, ''))}" alt="" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='inline-flex';" />
                     <span class="lib-fallback" style="display:none;width:22px;height:22px;flex:0 0 22px;font-size:9px;">${escapeHtml((String(s.hostHandle || 'SP').replace(/^@/, '').slice(0,2)).toUpperCase())}</span>`
                  : `<span class="lib-fallback" style="display:inline-flex;width:22px;height:22px;flex:0 0 22px;font-size:9px;">?</span>`}
                <span>@${escapeHtml(s.hostHandle)}</span>
              </span>
              <span>•</span>
              <span>${fmtTime(s.duration)}</span>
              ${s.hasSummary ? '<span class="sv-ai-pill">✨ AI SUMMARY READY</span>' : ''}
              ${s.hasTranscript ? '<span style="font-size:11px;">💬 Speakers</span>' : ''}
            </div>
            <div class="meta" style="margin-top:5px;font-size:11.5px;opacity:0.78;">
              <span>${date}</span>
              ${s.fileSizeBytes ? `<span>• ${fmtSize(s.fileSizeBytes)}</span>` : ''}
            </div>
          </div>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px;flex-shrink:0;">
            <div class="sv-play-circle" aria-hidden="true">▶</div>
            <button class="small danger" style="padding:4px 8px;font-size:11px;" onclick="event.stopPropagation(); deleteSpace('${s.id}')">Delete</button>
          </div>
        </div>
        <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
      </div>`;
  }).join('');
}

async function loadStatus() {
  const res = await fetch('/api/status');
  const st = await res.json();

  const pill = document.getElementById('statusPill');
  const badge = document.getElementById('liveBadge');
  const count = st.activeRecordings.length;

  const dynPill = document.getElementById('svDynamicPill');
  const dynTimer = document.getElementById('svDynamicTimer');
  const dynText = document.getElementById('svDynamicText');

  if (count > 0) {
    pill.classList.add('is-live');
    pill.innerHTML = `<span class="dot live"></span><span>LIVE (${count})</span>`;
    badge.style.display = 'inline-block';
    badge.textContent = count;
    if (dynPill) {
      const first = st.activeRecordings[0];
      const started = first.startedAt || (Date.now() - (first.elapsedSec || 0) * 1000);
      dynPill.classList.add('active');
      if (dynText) dynText.textContent = count > 1 ? `SpaceVault • ${count} Live Recs` : 'SpaceVault • Live Rec';
      if (dynTimer) {
        dynTimer.setAttribute('data-started-at', String(started));
        dynTimer.textContent = fmtTime(first.elapsedSec);
      }
    }
  } else {
    pill.classList.remove('is-live');
    pill.innerHTML = `<span class="dot" style="background:${st.crawlerRunning ? '#22c55e' : '#eab308'}"></span><span>${st.crawlerRunning ? 'Watching' : 'Idle'}</span>`;
    badge.style.display = 'none';
    if (dynPill) dynPill.classList.remove('active');
  }

  if (st.disk && typeof st.disk.freeBytes === 'number') {
    const freeGb = (st.disk.freeBytes / (1024 ** 3)).toFixed(1);
    const pct = Number(st.disk.usedPct || 0);
    const tone = pct >= 85
      ? 'background:#7f1d1d;color:#fecaca;border-color:#991b1b;'
      : pct >= 75
        ? 'background:#78350f;color:#fde68a;border-color:#b45309;'
        : 'background:#14532d;color:#bbf7d0;border-color:#166534;';
    let diskEl = document.getElementById('diskPill');
    if (!diskEl && pill && pill.parentElement) {
      diskEl = document.createElement('span');
      diskEl.id = 'diskPill';
      diskEl.style.cssText = 'display:inline-flex;align-items:center;border:1px solid;border-radius:999px;padding:3px 9px;font-size:11px;font-weight:600;margin-left:6px;';
      pill.insertAdjacentElement('afterend', diskEl);
    }
    if (diskEl) {
      diskEl.style.background = pct >= 85 ? '#7f1d1d' : pct >= 75 ? '#78350f' : '#14532d';
      diskEl.style.color = pct >= 85 ? '#fecaca' : pct >= 75 ? '#fde68a' : '#bbf7d0';
      diskEl.style.borderColor = pct >= 85 ? '#991b1b' : pct >= 75 ? '#b45309' : '#166534';
      diskEl.title = `Disk ${st.disk.mount || '/app/data'}: ${pct}% used`;
      diskEl.textContent = `Disk: ${freeGb} GB free (${pct}%)`;
    }
  }

  const activeList = document.getElementById('activeList');
  const libHero = document.getElementById('libraryLiveHero');
  const waveHeights = [28,55,38,82,64,95,46,72,34,60,88,52,78,96,42,68,84,48,62,36,74,50,30];
  const waveBars = waveHeights.map((h, i) => `<span style="height:${h}%;animation-delay:${(i % 7) * 0.12}s;"></span>`).join('');

  if (!count) {
    activeList.innerHTML = '<div class="empty">No monitored accounts are live right now.</div>';
    if (libHero) libHero.innerHTML = '';
  } else {
    const heroHtml = st.activeRecordings.map((r) => {
      const started = r.startedAt || (Date.now() - (r.elapsedSec || 0) * 1000);
      const cleanH = String(r.hostHandle || '').replace(/^@/, '');
      return `
      <div class="card sv-live-hero">
        <div class="between" style="align-items:center;gap:8px;margin-bottom:10px;">
          <span class="sv-live-badge-pill">
            <span class="dot live"></span>
            <span>LIVE RECORDING — <span class="live-elapsed" data-started-at="${started}">${fmtTime(r.elapsedSec)}</span></span>
          </span>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
            ${Number(r.crashProofBytes || 0) > 0
              ? `<button type="button" onclick="window.playLiveSpace('${escapeHtml(r.spaceId || r.id || '')}', '${escapeHtml((r.title || 'Live Space').replace(/'/g, ''))}', '${escapeHtml(r.hostHandle || '')}', ${started})" style="background:rgba(56,189,248,0.22);color:#e0f2fe;border:1px solid rgba(56,189,248,0.5);border-radius:999px;padding:5px 12px;font-size:11.5px;font-weight:700;cursor:pointer;">▶ Listen</button>`
              : `<button type="button" disabled title="No captured audio yet" style="background:rgba(255,255,255,0.08);color:#9ca3af;border:1px solid rgba(255,255,255,0.14);border-radius:999px;padding:5px 11px;font-size:11px;font-weight:600;cursor:not-allowed;">No audio yet</button>`}
            <button type="button" onclick="window.stopLiveRecording('${escapeHtml(r.spaceId || r.id || '')}', this)" style="background:rgba(239,68,68,0.22);color:#fecaca;border:1px solid rgba(239,68,68,0.5);border-radius:999px;padding:5px 12px;font-size:11.5px;font-weight:700;cursor:pointer;">Stop</button>
          </div>
        </div>
        <div class="space-title" style="font-size:18px;font-weight:700;margin-bottom:4px;">${escapeHtml(r.title)}</div>
        <div class="sv-waveform" aria-hidden="true">${waveBars}</div>
        <div class="sv-live-inner-bar">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            <img src="/api/avatar/${encodeURIComponent(cleanH)}" alt="@${escapeHtml(cleanH)}" onerror="this.style.display='none';this.nextElementSibling.style.display='inline-flex';" style="width:32px;height:32px;border-radius:999px;object-fit:cover;flex-shrink:0;border:1.5px solid rgba(56,189,248,0.65);"><span style="display:none;width:32px;height:32px;border-radius:999px;align-items:center;justify-content:center;background:rgba(56,189,248,0.22);border:1.5px solid rgba(56,189,248,0.65);font-size:12px;font-weight:700;flex-shrink:0;">${escapeHtml((cleanH || '?')[0].toUpperCase())}</span>
            <div style="min-width:0;">
              <div style="font-size:13px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">@${escapeHtml(cleanH || 'host')} <span style="font-weight:500;color:var(--muted);">— LIVE CAPTURE</span></div>
              <div style="font-size:11.5px;color:var(--muted);">${r.crashProofBytes ? `${fmtSize(r.crashProofBytes)} saved • Crash-proof buffer` : 'Waiting for audio stream…'}</div>
            </div>
          </div>
        </div>
      </div>`;
    }).join('');
    activeList.innerHTML = heroHtml;
    if (libHero) libHero.innerHTML = heroHtml;
  }

  document.getElementById('sysInfo').textContent =
    `Cookies: ${st.hasCookies ? 'Loaded' : 'Missing (.env)'} • AI: ${st.aiConfigured ? st.aiModel : 'Not set'}`;
  document.getElementById('logsBox').textContent = st.logs.join('\n') || 'No logs yet.';
}

async function loadAccounts() {
  const res = await fetch('/api/accounts');
  const list = await res.json();
  const el = document.getElementById('accountsList');
  if (!list.length) {
    el.innerHTML = '<div class="empty">No X accounts monitored yet. Add one above to start 24/7 watching.</div>';
    return;
  }
  el.innerHTML = list.map((a) => `
    <div class="card between">
      <div>
        <div class="space-title" style="margin:0;">@${escapeHtml(a.username)}</div>
        <div class="meta" style="margin-top:4px;">${a.mode === 'host_only' ? 'Host Only' : 'Host + Guest'}</div>
      </div>
      <div class="row">
        <button class="small" onclick="toggleMode('${a.username}', '${a.mode === 'host_only' ? 'any' : 'host_only'}')">Switch Mode</button>
        <button class="small danger" onclick="removeAccount('${a.username}')">Remove</button>
      </div>
    </div>`).join('');
}

async function addAccount() {
  const input = document.getElementById('newAccount');
  const mode = document.getElementById('newAccountMode').value;
  const res = await fetch('/api/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: input.value, mode })
  });
  if (!res.ok) return alert((await res.json()).error || 'Failed to add');
  input.value = '';
  loadAccounts();
  loadStatus();
}

async function toggleMode(username, mode) {
  await fetch(`/api/accounts/${encodeURIComponent(username)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode })
  });
  loadAccounts();
}

async function removeAccount(username) {
  if (!confirm(`Stop monitoring @${username}?`)) return;
  await fetch(`/api/accounts/${encodeURIComponent(username)}`, { method: 'DELETE' });
  loadAccounts();
  loadStatus();
}

async function recordManualUrl() {
  const input = document.getElementById('manualUrl');
  const res = await fetch('/api/record', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: input.value })
  });
  const data = await res.json();
  if (!res.ok) return alert(data.error || 'Invalid Space URL');
  input.value = '';
  loadStatus();
}

async function deleteSpace(id) {
  if (!confirm('Delete this Space audio and transcript permanently?')) return;
  await fetch(`/api/spaces/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (currentSpace && currentSpace.id === id) closePlayer();
  loadLibrary();
}

function deleteCurrentSpace() {
  if (currentSpace) deleteSpace(currentSpace.id);
}

async function openPlayer(id) {
  const res = await fetch(`/api/spaces/${encodeURIComponent(id)}`);
  if (!res.ok) return;
  currentSpace = await res.json();
  currentTranscript = [...(currentSpace.transcript || [])].sort((a, b) => Number(a.startSec ?? a.start ?? 0) - Number(b.startSec ?? b.start ?? 0));
  activeCueIndex = -1;
  lastMediaSessionHandle = '';

  document.getElementById('playerTitle').textContent = currentSpace.title;
  const h = currentSpace.hostHandle || '';
  const hEl = document.getElementById('playerHost');
  if (hEl) hEl.textContent = `@${h}`;
  const hBadge = document.getElementById('playerHostBadge');
  if (hBadge) hBadge.textContent = `@${h}`;
  setAvatarElement('playerHostAvatar', 'playerHostFallback', h);
  document.getElementById('transcriptSearch').value = '';
  renderSummary(currentSpace.summary);
  renderTranscript();
  renderSpeakerChips();

  audio.src = `/api/spaces/${encodeURIComponent(id)}/audio`;
  audio.playbackRate = currentSpace.playbackRate || 1.0;
  document.getElementById('speedBtn').textContent = `${audio.playbackRate.toFixed(2).replace(/\.00$/, '.0')}x`;

  audio.onloadedmetadata = () => {
    seekBar.max = Math.floor(audio.duration || currentSpace.duration || 0);
    if (currentSpace.progress > 2 && currentSpace.progress < audio.duration - 5) {
      audio.currentTime = currentSpace.progress;
    }
    updateTimeUI();
    updateSpeakerUI(audio.currentTime);
    updateMediaSession();
  };

  document.getElementById('playerSheet').classList.add('open');
  document.getElementById('miniPlayer').classList.remove('open');
  document.body.classList.remove('has-mini');
  document.getElementById('miniTitle').textContent = currentSpace.title || 'Now Playing';
  if (!currentTranscript.length) {
    const roster = (currentSpace.speakers || []).map((s) => `@${s.handle || s.name}`).join(', ');
    document.getElementById('speakerName').textContent = currentSpace.hostName || `@${currentSpace.hostHandle}`;
    document.getElementById('speakerHandle').textContent = roster ? `Speakers: ${roster}` : 'Captions were disabled on this Space';
    document.getElementById('speakerQuote').textContent = '';
  }
}

function closePlayer() {
  document.getElementById('miniPlayer').classList.remove('open');
  document.body.classList.remove('has-mini');
  saveProgress(true);
  audio.pause();
  document.getElementById('playerSheet').classList.remove('open');
  loadLibrary();
}
function minimizePlayer() {
  saveProgress(true);
  document.getElementById('playerSheet').classList.remove('open');
  document.getElementById('miniTitle').textContent = (currentSpace && currentSpace.title) || 'Now Playing';
  const mh = document.getElementById('miniHost');
  if (mh) mh.textContent = currentSpace && currentSpace.hostHandle ? `@${currentSpace.hostHandle} • NOW PLAYING` : 'NOW PLAYING';
  setAvatarElement('miniAvatar', 'miniFallback', currentSpace ? currentSpace.hostHandle : '');
  document.getElementById('miniPlayer').classList.add('open');
  document.body.classList.add('has-mini');
  syncMiniToggle();
}
function expandPlayer() {
  document.getElementById('miniPlayer').classList.remove('open');
  document.body.classList.remove('has-mini');
  document.getElementById('playerSheet').classList.add('open');
}
function syncMiniToggle() {
  const btn = document.getElementById('miniToggle');
  if (btn) btn.textContent = audio.paused ? '▶' : '⏸';
}
audio.addEventListener('play', syncMiniToggle);
audio.addEventListener('pause', syncMiniToggle);

function togglePlay() {
  if (audio.paused) audio.play();
  else audio.pause();
}

function skip(delta) {
  audio.currentTime = Math.max(0, Math.min(audio.duration || 0, audio.currentTime + delta));
  updateSpeakerUI(audio.currentTime);
  saveProgress(true);
}

function jumpTo(sec) {
  audio.currentTime = Math.max(0, sec);
  if (audio.paused) audio.play();
  updateSpeakerUI(sec);
}

function cycleSpeed() {
  const idx = speeds.findIndex((s) => Math.abs(s - audio.playbackRate) < 0.05);
  const next = speeds[(idx + 1) % speeds.length];
  audio.playbackRate = next;
  document.getElementById('speedBtn').textContent = `${next.toFixed(2).replace(/\.00$/, '.0')}x`;
  saveProgress(true);
}

function updateTimeUI() {
  const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const liveMax = window._svLiveDvrTimer ? (window._svLiveDvrMax || 0) : 0;
  const rawDur = Number.isFinite(audio.duration) ? audio.duration : (currentSpace?.duration || 0);
  const dur = Math.max(rawDur, liveMax, 0);
  if (!isSeeking) seekBar.value = Math.floor(cur);
  document.getElementById('curTime').textContent = fmtTime(cur);
  document.getElementById('remTime').textContent = `-${fmtTime(Math.max(0, dur - cur))}`;
}

function updateSpeakerUI(sec) {
  if (!currentSpace) return;
  const hostHandle = String(currentSpace.hostHandle || "").replace(/^[\s|:@]+/, "").trim();
  const speakers = Array.isArray(currentSpace.speakers) ? currentSpace.speakers : [];
  let handle = hostHandle;
  let name = currentSpace.hostName || (hostHandle ? "@" + hostHandle : "—");
  let quote = "";

  const cues = (typeof currentTranscript !== "undefined" && Array.isArray(currentTranscript) && currentTranscript.length)
    ? currentTranscript
    : (Array.isArray(currentSpace.captions) ? currentSpace.captions : []);

  if (cues.length && typeof sec === "number" && !Number.isNaN(sec)) {
    let active = null;
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      const rawStart = c.startSec ?? c.start ?? c.time ?? c.sec ?? c.seconds ?? c.timestamp ?? 0;
      const start = Number(rawStart);
      if (!Number.isNaN(start) && start <= sec) {
        active = c;
      } else if (!Number.isNaN(start) && start > sec) {
        break;
      }
    }
    if (active) {
      const rawSpeaker = active.speakerHandle || active.handle || active.speaker || active.name || "";
      if (rawSpeaker) {
        const clean = String(rawSpeaker).replace(/^[\s|:@]+/, "").trim();
        const matched = speakers.find(
          (s) => String(s.handle || "").replace(/^[\s|:@]+/, "").trim().toLowerCase() === clean.toLowerCase()
        );
        handle = matched?.handle ? String(matched.handle).replace(/^[\s|:@]+/, "").trim() : clean;
        name = matched?.name || clean || name;
      }
      if (active.text || active.quote) {
        quote = active.text || active.quote || "";
      }
    }
  }

  const label = document.getElementById("activeSpeakerHandle");
  if (label) label.textContent = handle ? "@" + handle : "—";

  const speakerNameEl = document.getElementById("speakerName");
  if (speakerNameEl && cues.length) speakerNameEl.textContent = name;

  const speakerHandleEl = document.getElementById("speakerHandle");
  if (speakerHandleEl && cues.length) {
    speakerHandleEl.textContent = "";
  }

  const speakerQuoteEl = document.getElementById("speakerQuote");
  if (speakerQuoteEl && quote) {
    speakerQuoteEl.textContent = quote;
  }

  setAvatarElement("activeSpeakerAvatar", "activeSpeakerFallback", handle || hostHandle);
}

function updateMediaSession(activeSpeaker) {
  // SV_MEDIASESSION_ART
  if (!('mediaSession' in navigator) || !currentSpace) return;
  const handle = String(activeSpeaker || currentSpace.hostHandle || "").replace(/^@/, "");
  const avatarUrl = handle ? "/api/avatar/" + encodeURIComponent(handle) : "";
  const artwork = avatarUrl
    ? [{ src: avatarUrl, sizes: "256x256", type: "image/jpeg" }]
    : [];
  navigator.mediaSession.metadata = new MediaMetadata({
    title: currentSpace.title,
    artist: activeSpeaker ? `Speaking: @${activeSpeaker}` : `@${currentSpace.hostHandle}`,
    album: 'SpaceVault',
    artwork
  });
  if (avatarUrl) {
    const seq = ++updateMediaSession._seq;
    fetch(avatarUrl)
      .then((r) => r.blob())
      .then((blob) => new Promise((resolve) => {
        if (blob.type === "image/svg+xml") {
          const reader = new FileReader();
          reader.onload = () => {
            const img = new Image();
            img.onload = () => {
              const c = document.createElement("canvas");
              c.width = 256;
              c.height = 256;
              const ctx = c.getContext("2d");
              ctx.drawImage(img, 0, 0, 256, 256);
              resolve({ url: c.toDataURL("image/png"), type: "image/png" });
            };
            img.onerror = () => resolve(null);
            img.src = reader.result;
          };
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(blob);
        } else {
          const reader = new FileReader();
          reader.onload = () => resolve({ url: reader.result, type: blob.type || "image/jpeg" });
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(blob);
        }
      }))
      .then((res) => {
        if (!res || !res.url || seq !== updateMediaSession._seq || !navigator.mediaSession.metadata) return;
        navigator.mediaSession.metadata = new MediaMetadata({
          title: currentSpace.title,
          artist: activeSpeaker ? `Speaking: @${activeSpeaker}` : `@${currentSpace.hostHandle}`,
          album: 'SpaceVault',
          artwork: [{ src: res.url, sizes: "256x256", type: res.type }]
        });
      })
      .catch(() => {});
  }
  navigator.mediaSession.setActionHandler('play', () => audio.play());
  navigator.mediaSession.setActionHandler('pause', () => audio.pause());
  navigator.mediaSession.setActionHandler('seekbackward', () => skip(-15));
  navigator.mediaSession.setActionHandler('seekforward', () => skip(30));
  navigator.mediaSession.setActionHandler('seekto', (d) => {
    if (typeof d.seekTime === 'number') audio.currentTime = d.seekTime;
  });
}
updateMediaSession._seq = 0;
function saveProgress(force = false) {
  if (!currentSpace) return;
  const now = Date.now();
  if (!force && now - lastSavedProgress < 5000) return;
  lastSavedProgress = now;
  fetch(`/api/spaces/${encodeURIComponent(currentSpace.id)}/progress`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ progress: audio.currentTime, playbackRate: audio.playbackRate })
  }).catch(() => {});
}

audio.addEventListener('play', () => { document.getElementById('playPauseBtn').textContent = '⏸'; });
audio.addEventListener('pause', () => { document.getElementById('playPauseBtn').textContent = '▶'; saveProgress(true); });
audio.addEventListener('timeupdate', () => {
  updateTimeUI();
  updateSpeakerUI(audio.currentTime);
  saveProgress(false);
});
seekBar.addEventListener('input', () => { isSeeking = true; document.getElementById('curTime').textContent = fmtTime(seekBar.value); });
seekBar.addEventListener('change', () => {
  isSeeking = false;
  audio.currentTime = Number(seekBar.value);
  updateSpeakerUI(audio.currentTime);
  saveProgress(true);
});

function renderSummary(summary) {
  const box = document.getElementById('summaryBox');
  if (!summary || !summary.text) {
    box.textContent = 'No summary yet. Tap "Generate / Refresh" once captions are available.';
    return;
  }

  const formatInline = (str) => {
    const escaped = escapeHtml(str);
    const withBold = escaped.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    return withBold.replace(/\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/g, (full, a, b, c) => {
      const sec = c !== undefined
        ? Number(a) * 3600 + Number(b) * 60 + Number(c)
        : Number(a) * 60 + Number(b);
      return `<span class="ts-link" onclick="jumpTo(${sec})">${full}</span>`;
    });
  };

  const lines = String(summary.text).split(/\r?\n/);
  const parts = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      parts.push('</ul>');
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      closeList();
      const level = Math.min(4, headingMatch[1].length + 1);
      parts.push(`<h${level} class="summary-heading">${formatInline(headingMatch[2])}</h${level}>`);
      continue;
    }

    const bulletMatch = line.match(/^[*-]\s+(.*)$/);
    if (bulletMatch) {
      if (!inList) {
        parts.push('<ul class="summary-list">');
        inList = true;
      }
      parts.push(`<li>${formatInline(bulletMatch[1])}</li>`);
      continue;
    }

    closeList();
    parts.push(`<p class="summary-p">${formatInline(line)}</p>`);
  }

  closeList();
  box.innerHTML = parts.join('');
}

async function requestSummary() {
  if (!currentSpace) return;
  const btn = document.getElementById('summarizeBtn');
  btn.textContent = 'Generating...';
  btn.disabled = true;
  try {
    const res = await fetch(`/api/spaces/${encodeURIComponent(currentSpace.id)}/summarize`, { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Summary failed');
    currentSpace.summary = data;
    renderSummary(data);
  } catch (err) {
    alert(err.message);
  } finally {
    btn.textContent = 'Generate / Refresh';
    btn.disabled = false;
  }
}

function renderTranscript() {
  const q = document.getElementById('transcriptSearch').value.trim().toLowerCase();
  const list = document.getElementById('transcriptList');
  if (!currentTranscript.length) {
    list.innerHTML = '<div class="empty" style="padding:20px;">No captions captured for this Space.</div>';
    return;
  }
  const filtered = currentTranscript
    .map((c, idx) => ({ ...c, idx }))
    .filter((c) => !q || c.text.toLowerCase().includes(q) || c.speakerHandle.toLowerCase().includes(q) || c.speakerName.toLowerCase().includes(q));

  list.innerHTML = filtered.map((c) => `
    <div id="cue-${c.idx}" class="cue ${c.idx === activeCueIndex ? 'active' : ''}" onclick="jumpTo(${c.startSec})">
      <div class="cue-meta">[${fmtTime(c.startSec)}] @${escapeHtml(c.speakerHandle)}</div>
      <div class="cue-text">${escapeHtml(c.text)}</div>
    </div>`).join('') || '<div class="empty" style="padding:20px;">No matching lines.</div>';
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from([...raw].map((ch) => ch.charCodeAt(0)));
}

async function enablePush() {
  const statusEl = document.getElementById('pushStatus');
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    statusEl.textContent = 'On iPhone, you must tap Share → Add to Home Screen in Safari and open SpaceVault from your Home Screen icon first.';
    return;
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    statusEl.textContent = 'Notification permission denied in iOS Settings.';
    return;
  }
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await (await fetch('/api/push/public-key')).json();
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey)
  });
  await fetch('/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(sub)
  });
  statusEl.textContent = 'Push notifications enabled on this iPhone!';
}

async function testPush() {
  await fetch('/api/push/test', { method: 'POST' });
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

loadLibrary();
loadAccounts();
loadStatus();
setInterval(loadStatus, 5000);
setInterval(loadLibrary, 30000);


function cleanHandle(h) {
  return String(h || "").replace(/^[\s|:@]+/, "").trim();
}

function getUniqueSpeakers() {
  const map = new Map();
  const list = Array.isArray(currentSpace?.speakers) ? currentSpace.speakers : [];
  for (const s of list) {
    const h = cleanHandle(s.handle);
    if (h) map.set(h.toLowerCase(), { handle: h, name: s.name || "@" + h });
  }
  const cues = Array.isArray(currentTranscript) ? currentTranscript : [];
  for (const c of cues) {
    const h = cleanHandle(c.speakerHandle || c.handle || c.speaker || "");
    if (h && !map.has(h.toLowerCase())) {
      map.set(h.toLowerCase(), { handle: h, name: "@" + h });
    }
  }
  return Array.from(map.values());
}

function renderSpeakerChips() {
  const el = document.getElementById("speakerChips");
  if (!el) return;
  const speakers = getUniqueSpeakers();
  if (speakers.length <= 1) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = speakers
    .map(
      (s) =>
        `<button class="speaker-chip" data-handle="${escapeHtml(s.handle.toLowerCase())}" onclick="jumpToNextSpeaker('${escapeHtml(s.handle)}')">` +
        `<img src="/api/avatar/${encodeURIComponent(s.handle)}" alt="" onerror="this.style.display='none'" />` +
        `<span>@${escapeHtml(s.handle)}</span>` +
        `</button>`
    )
    .join("");
}

function jumpToNextSpeaker(rawHandle) {
  const target = cleanHandle(rawHandle).toLowerCase();
  const cues = Array.isArray(currentTranscript) ? currentTranscript : [];
  if (!cues.length) return;
  const now = audio.currentTime || 0;
  let nextCue = cues.find((c) => {
    const h = cleanHandle(c.speakerHandle || c.handle || c.speaker || "").toLowerCase();
    const t = Number(c.startSec ?? c.start ?? c.time ?? c.sec ?? 0);
    return h === target && t > now + 1;
  });
  if (!nextCue) {
    nextCue = cues.find(
      (c) => cleanHandle(c.speakerHandle || c.handle || c.speaker || "").toLowerCase() === target
    );
  }
  if (nextCue) {
    const t = Number(nextCue.startSec ?? nextCue.start ?? nextCue.time ?? nextCue.sec ?? 0);
    jumpTo(t);
  }
}

function updateLiveMediaSession(handle, name) {
  if (!("mediaSession" in navigator) || !currentSpace) return;
  const h = cleanHandle(handle);
  if (!h || h === lastMediaSessionHandle) return;
  lastMediaSessionHandle = h;
  try {
    const avatarUrl = `${window.location.origin}/api/avatar/${encodeURIComponent(h)}`;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: currentSpace.title || "SpaceVault",
      artist: name && name !== "@" + h ? `${name} (@${h})` : `@${h}`,
      album: "SpaceVault",
      artwork: [
        { src: avatarUrl, sizes: "96x96", type: "image/jpeg" },
        { src: avatarUrl, sizes: "256x256", type: "image/jpeg" }
      ]
    });
    navigator.mediaSession.playbackState = audio.paused ? "paused" : "playing";
  } catch (_) {}
}


// === SpaceVault Backups Manager UI ===
function fmtBytes(b) {
  if (!b) return "0 B";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0, v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return v.toFixed(i === 0 ? 0 : 1) + " " + u[i];
}

function injectBackupsUI() {
  if (document.getElementById("svBackupsFab")) return;
  const fab = document.createElement("button");
  fab.id = "svBackupsFab";
  fab.textContent = "Backups";
  fab.style.cssText = "position:fixed;right:16px;bottom:84px;z-index:900;background:#1f2937;color:#fff;border:1px solid #374151;border-radius:999px;padding:8px 14px;font-size:13px;font-weight:600;box-shadow:0 4px 12px rgba(0,0,0,0.35);cursor:pointer;";
  fab.onclick = openBackupsModal;
  document.body.appendChild(fab);

  const modal = document.createElement("div");
  modal.id = "svBackupsModal";
  modal.style.cssText = "display:none;position:fixed;inset:0;z-index:1200;background:rgba(0,0,0,0.68);align-items:center;justify-content:center;padding:16px;";
  modal.innerHTML = `
    <div style="background:#111827;color:#f3f4f6;border:1px solid #374151;border-radius:14px;width:100%;max-width:520px;max-height:80vh;display:flex;flex-direction:column;overflow:hidden;">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid #1f2937;">
        <strong style="font-size:16px;">Backups Folder</strong>
        <div style="display:flex;gap:8px;align-items:center;">
          <button id="svDeleteAllBackupsBtn" style="background:#7f1d1d;color:#fecaca;border:1px solid #991b1b;border-radius:8px;padding:6px 10px;font-size:12px;font-weight:600;cursor:pointer;">Delete All</button>
          <button id="svCloseBackupsBtn" style="background:#1f2937;color:#e5e7eb;border:1px solid #374151;border-radius:8px;padding:6px 10px;font-size:12px;cursor:pointer;">Close</button>
        </div>
      </div>
      <div id="svBackupsList" style="padding:12px 16px;overflow-y:auto;display:flex;flex-direction:column;gap:10px;"></div>
    </div>
  `;
  document.body.appendChild(modal);
  document.getElementById("svCloseBackupsBtn").onclick = () => { modal.style.display = "none"; };
  document.getElementById("svDeleteAllBackupsBtn").onclick = deleteAllBackups;
  modal.onclick = (e) => { if (e.target === modal) modal.style.display = "none"; };
}

async function openBackupsModal() {
  injectBackupsUI();
  const modal = document.getElementById("svBackupsModal");
  modal.style.display = "flex";
  await refreshBackupsList();
}

async function refreshBackupsList() {
  const listEl = document.getElementById("svBackupsList");
  listEl.innerHTML = '<div style="color:#9ca3af;font-size:13px;">Loading backups…</div>';
  try {
    const r = await fetch("/api/backups");
    const data = await r.json();
    const items = data.items || [];
    if (!items.length) {
      listEl.innerHTML = '<div style="color:#9ca3af;font-size:13px;">Backup folder is empty.</div>';
      return;
    }
    listEl.innerHTML = items.map((it) => `
      <div style="background:#1f2937;border:1px solid #374151;border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;">
        <div style="display:flex;align-items:center;gap:10px;">
          <img src="${escapeHtml(it.avatarUrl || ('/api/backups/avatar/' + encodeURIComponent(it.user)))}" alt="@${escapeHtml(it.user)}" onerror="this.style.display='none'" style="width:32px;height:32px;border-radius:999px;object-fit:cover;flex-shrink:0;border:1px solid #4b5563;">
          <div style="font-size:13px;font-weight:600;word-break:break-word;">${escapeHtml(it.base)}</div>
        </div>
        <div style="font-size:12px;color:#9ca3af;">@${escapeHtml(it.user)} · ${new Date(it.recordedAt || it.mtimeMs).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })} · ${fmtBytes(it.sizeBytes)} · ${it.liveExists ? "In Library" : "Deleted from Library"}</div>
        <div style="display:flex;gap:8px;margin-top:2px;">
          <button onclick="restoreOneBackup('${encodeURIComponent(it.user)}','${encodeURIComponent(it.base)}')" style="background:#065f46;color:#d1fae5;border:1px solid #047857;border-radius:7px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;">Restore</button>
          <button onclick="deleteOneBackup('${encodeURIComponent(it.user)}','${encodeURIComponent(it.base)}')" style="background:#7f1d1d;color:#fecaca;border:1px solid #991b1b;border-radius:7px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;">Delete Backup</button>
        </div>
      </div>
    `).join("");
  } catch (e) {
    listEl.innerHTML = '<div style="color:#fca5a5;font-size:13px;">Failed to load backups.</div>';
  }
}

async function restoreOneBackup(uEnc, bEnc) {
  const user = decodeURIComponent(uEnc);
  const base = decodeURIComponent(bEnc);
  const r = await fetch("/api/backups/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user, base })
  });
  const data = await r.json();
  if (data.ok) {
    alert("Restored from backup! Refresh your library to see it.");
    refreshBackupsList();
    if (typeof loadSpaces === "function") loadSpaces();
  } else {
    alert("Restore failed: " + (data.error || "Unknown error"));
  }
}

async function deleteOneBackup(uEnc, bEnc) {
  const user = decodeURIComponent(uEnc);
  const base = decodeURIComponent(bEnc);
  if (!confirm("WARNING: Permanently delete this backup copy?\n\n" + base + "\n\nThis cannot be undone.")) return;
  const r = await fetch("/api/backups/one", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user, base })
  });
  const data = await r.json();
  if (data.ok) refreshBackupsList();
  else alert("Delete failed: " + (data.error || "Unknown error"));
}

async function deleteAllBackups() {
  if (!confirm("WARNING: Permanently delete ALL backup recordings from your backup folder?\n\nThis cannot be undone.")) return;
  const r = await fetch("/api/backups/all", { method: "DELETE" });
  const data = await r.json();
  if (data.ok) refreshBackupsList();
  else alert("Delete all failed: " + (data.error || "Unknown error"));
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", injectBackupsUI);
} else {
  injectBackupsUI();
}
// === End Backups Manager UI ===

const SV_LIB_SEEN_KEY='spacevault_seen_library_ids';
function svGetLibraryIds(data){const list=Array.isArray(data)?data:(Array.isArray(data&&data.items)?data.items:(Array.isArray(data&&data.spaces)?data.spaces:[]));return list.map((x,i)=>String((x&&(x.id||x.space_id||x.url||x.title))||i));}
function svRenderLibraryBadge(count){const b=document.getElementById('libraryBadge');if(!b)return;if(count>0){b.style.display='inline-block';b.textContent=count;}else{b.style.display='none';b.textContent='0';}}
function svSyncLibraryBadge(data){try{const ids=svGetLibraryIds(data);const raw=localStorage.getItem(SV_LIB_SEEN_KEY);const tabLib=document.getElementById('tab-library');const active=tabLib&&tabLib.classList.contains('active');if(!raw){localStorage.setItem(SV_LIB_SEEN_KEY,JSON.stringify(ids));svRenderLibraryBadge(0);return;}if(active){localStorage.setItem(SV_LIB_SEEN_KEY,JSON.stringify(ids));svRenderLibraryBadge(0);return;}const seen=new Set(JSON.parse(raw));const unseen=ids.filter((id)=>!seen.has(id)).length;svRenderLibraryBadge(unseen);}catch(e){}}

window.stopLiveRecording = async function(spaceId, btn) {
  if (!spaceId) return;
  if (btn) { btn.disabled = true; btn.textContent = "Stopping..."; }
  try {
    const res = await fetch("/api/record/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spaceId })
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const card = btn && btn.closest ? btn.closest(".card, [data-space-id]") : null;
    if (card) card.style.opacity = "0.4";
    if (typeof refreshStatus === "function") setTimeout(refreshStatus, 600);
    else if (typeof loadStatus === "function") setTimeout(loadStatus, 600);
    else setTimeout(() => location.reload(), 600);
    // Refresh Library tab after backend 3s remux + ingest completes
    setTimeout(() => {
      if (typeof loadSpaces === "function") loadSpaces();
      else if (typeof loadLibrary === "function") loadLibrary();
    }, 5000);
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = "Stop"; }
    alert("Failed to stop recording: " + err.message);
  }
};

// Smooth 1-second elapsed timer for Live tab (no extra API polling)
if (!window._svLiveElapsedTimer) {
  window._svLiveElapsedTimer = setInterval(() => {
    document.querySelectorAll(".live-elapsed[data-started-at]").forEach((el) => {
      const startedAt = Number(el.getAttribute("data-started-at"));
      if (!Number.isFinite(startedAt) || startedAt <= 0) return;
      const elapsedSec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      el.textContent = fmtTime(elapsedSec);
    });
  }, 1000);
}


window.playLiveSpace = function(spaceId, title, hostHandle, startedAtMs) {
  if (!spaceId) return;
  currentSpace = {
    id: spaceId,
    title: title || `Live Space (${spaceId})`,
    hostHandle: hostHandle || "",
    duration: 0,
    progress: 0,
    playbackRate: 1.0,
    speakers: []
  };
  currentTranscript = [];
  const tEl = document.getElementById("playerTitle");
  if (tEl) tEl.textContent = currentSpace.title;
  const h = currentSpace.hostHandle || "";
  const hEl = document.getElementById("playerHost");
  if (hEl) hEl.textContent = h ? `@${h}` : "LIVE";
  const hBadge = document.getElementById("playerHostBadge");
  if (hBadge) hBadge.textContent = h ? `@${h}` : "LIVE";
  if (typeof setAvatarElement === "function") setAvatarElement("playerHostAvatar", "playerHostFallback", h);
  if (typeof renderSummary === "function") renderSummary(null);
  if (typeof renderTranscript === "function") renderTranscript();
  if (typeof renderSpeakerChips === "function") renderSpeakerChips();

  const src = `/api/live/${encodeURIComponent(spaceId)}/playlist.m3u8`;
  audio.src = src;
  audio.playbackRate = 1.0;
  const sb = document.getElementById("speedBtn");
  if (sb) sb.textContent = "1.0x";
  if (window._svLiveDvrTimer) clearInterval(window._svLiveDvrTimer);
  const _startedAt = Number(startedAtMs) || Date.now();
  let _dvrSeenOpen = false;
  const syncLiveDuration = () => {
    const sheetOpen = document.getElementById("playerSheet")?.classList.contains("open");
    const miniOpen = document.getElementById("miniPlayer")?.classList.contains("open");
    if (sheetOpen || miniOpen) _dvrSeenOpen = true;
    else if (_dvrSeenOpen) {
      clearInterval(window._svLiveDvrTimer);
      window._svLiveDvrTimer = null;
      return;
    }
    let liveEnd = 0;
    if (audio.seekable && audio.seekable.length > 0) {
      liveEnd = Math.floor(audio.seekable.end(audio.seekable.length - 1));
    }
    if ((!liveEnd || !isFinite(liveEnd)) && isFinite(audio.duration) && audio.duration > 0) {
      liveEnd = Math.floor(audio.duration);
    }
    const elapsedEst = Math.max(0, Math.floor((Date.now() - _startedAt) / 1000));
    const targetMax = Math.max(liveEnd || 0, elapsedEst, 1);
    window._svLiveDvrMax = targetMax;
    seekBar.setAttribute("max", String(targetMax));
    seekBar.max = targetMax;
    const curSec = Math.floor(audio.currentTime || 0);
    if (!isSeeking && document.activeElement !== seekBar) {
      seekBar.value = Math.min(curSec, targetMax);
    }
    const curEl = document.getElementById("curTime");
    const remEl = document.getElementById("remTime");
    if (curEl && typeof fmtTime === "function") curEl.textContent = fmtTime(curSec);
    if (remEl && typeof fmtTime === "function") remEl.textContent = "-" + fmtTime(Math.max(0, targetMax - curSec));
  };
  audio.onloadedmetadata = () => {
    syncLiveDuration();
    if (typeof updateMediaSession === "function") updateMediaSession();
  };
  audio.ondurationchange = syncLiveDuration;
  audio.onprogress = syncLiveDuration;
  syncLiveDuration();
  window._svLiveDvrTimer = setInterval(syncLiveDuration, 1000);
  document.getElementById("playerSheet").classList.add("open");
  document.getElementById("miniPlayer").classList.remove("open");
  document.body.classList.remove("has-mini");
  document.getElementById("miniTitle").textContent = currentSpace.title;
  audio.play().catch((err) => {
    console.warn("Live playback error:", err);
  });
};
