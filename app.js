import { SpeechSession, TokenAssembler, isSupported, diagLog, log } from './speech.js';
import {
  saveTranscript, getTranscript, deleteTranscript, listTranscripts, newTranscript, formatDate, settings,
} from './storage.js';
import { getToken, saveDoc, isSignedIn, signOut } from './drive.js';

const $ = (id) => document.getElementById(id);
const DEMO = new URLSearchParams(location.search).has('demo');

const state = {
  tr: null,          // transcript being recorded
  session: null,
  asm: null,
  recording: false,
  busy: false,
  interrupted: false,
  startedAt: 0,
  wakeLock: null,
  timer: null,
  autosave: null,
  editing: null,     // transcript open in the edit screen
  speaker: '1',      // who is speaking now (tapped by the user)
  speakers: ['1', '2'],
  lang: settings.get('lang', 'el') === 'en' ? 'en' : 'el',
};

/* ================= speaker & language buttons ================= */

function renderSpeakerChips() {
  const box = $('speaker-chips');
  box.innerHTML = '';
  state.speakers.forEach((id) => {
    const b = document.createElement('button');
    b.className = 'chip ' + speakerClass(id) + (id === state.speaker ? ' active' : '');
    b.innerHTML = '<span class="chip-dot"></span>';
    b.appendChild(document.createTextNode(speakerName(state.tr || { speakerNames: {} }, id)));
    b.addEventListener('click', () => setSpeaker(id));
    box.appendChild(b);
  });
  if (state.speakers.length < 6) {
    const add = document.createElement('button');
    add.className = 'chip add';
    add.textContent = '+';
    add.setAttribute('aria-label', 'Νέος ομιλητής');
    add.addEventListener('click', () => {
      const id = String(state.speakers.length + 1);
      state.speakers.push(id);
      setSpeaker(id);
    });
    box.appendChild(add);
  }
}

function setSpeaker(id) {
  if (id === state.speaker) return;
  state.speaker = id;
  if (state.session && state.recording) state.session.flush(); // new speaker starts a new phrase
  renderSpeakerChips();
}

function renderLangToggle() {
  document.querySelectorAll('#lang-toggle button').forEach((b) =>
    b.classList.toggle('active', b.dataset.lang === state.lang));
}

document.querySelectorAll('#lang-toggle button').forEach((b) => b.addEventListener('click', () => {
  if (state.lang === b.dataset.lang) return;
  state.lang = b.dataset.lang;
  settings.set('lang', state.lang);
  renderLangToggle();
  if (state.session && state.recording) state.session.flush(); // restarts in the new language
}));

/* ================= helpers ================= */

function toast(msg, ms = 3200) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.add('hidden'), ms);
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(s % 60)}` : `${p(m)}:${p(s % 60)}`;
}

function speakerName(tr, id) {
  return (tr.speakerNames && tr.speakerNames[id]) || `Ομιλητής ${id}`;
}

function speakerClass(id) {
  const n = parseInt(id, 10);
  return 'sp-' + (Number.isFinite(n) ? ((n - 1) % 6 + 6) % 6 + 1 : 1);
}

function langLabel(langs) {
  return (langs || []).map((l) => l.toUpperCase()).join(' · ');
}

function wordCount(tr) {
  return tr.segments.reduce((n, s) => n + (s.text.trim() ? s.text.trim().split(/\s+/).length : 0), 0);
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/* ================= navigation ================= */

function show(screen) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === 'screen-' + screen));
  const tab = screen === 'edit' ? 'history' : screen;
  document.querySelectorAll('#tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.nav === tab));
  if (screen === 'history') renderHistory();
  if (screen === 'settings') loadSettings();
}

document.querySelectorAll('[data-nav]').forEach((b) => b.addEventListener('click', () => show(b.dataset.nav)));

function lockTabs(locked) { $('tabbar').classList.toggle('locked', locked); }

/* ================= live transcript rendering ================= */

let segEls = [];
let renderedCount = 0;
const pendingBox = document.createElement('div');

function resetLive() {
  segEls.forEach((el) => el.remove());
  segEls = [];
  renderedCount = 0;
  pendingBox.innerHTML = '';
  $('transcript').appendChild(pendingBox);
}

function makeSegEl(speaker) {
  const el = document.createElement('div');
  el.className = 'seg ' + speakerClass(speaker);
  el.innerHTML = '<div class="seg-head"><span class="speaker-name"></span><span class="lang-tag hidden"></span></div>' +
    '<div class="seg-text"><span class="final"></span><span class="pending"></span></div>';
  return el;
}

function renderLive() {
  const tr = state.tr;
  if (!tr) return;
  const box = $('transcript');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  const segs = tr.segments;
  const pending = state.asm ? state.asm.pending : [];

  $('empty-state').classList.toggle('hidden', segs.length > 0 || pending.length > 0);

  for (let i = Math.max(0, renderedCount - 1); i < segs.length; i++) {
    let el = segEls[i];
    if (!el) {
      el = makeSegEl(segs[i].speaker);
      box.insertBefore(el, pendingBox);
      segEls[i] = el;
    }
    el.querySelector('.speaker-name').textContent = speakerName(tr, segs[i].speaker);
    const lt = el.querySelector('.lang-tag');
    lt.textContent = langLabel(segs[i].langs);
    lt.classList.toggle('hidden', !segs[i].langs || !segs[i].langs.length);
    el.querySelector('.final').textContent = segs[i].text;
    el.querySelector('.pending').textContent = '';
  }
  renderedCount = segs.length;

  // non-final words: grey, may still change
  pendingBox.innerHTML = '';
  pending.forEach((g, idx) => {
    const last = segEls[segs.length - 1];
    if (idx === 0 && last && segs[segs.length - 1].speaker === g.speaker) {
      last.querySelector('.pending').textContent = g.text;
      return;
    }
    const el = makeSegEl(g.speaker);
    el.querySelector('.speaker-name').textContent = speakerName(tr, g.speaker);
    el.querySelector('.pending').textContent = g.text.replace(/^\s+/, '');
    pendingBox.appendChild(el);
  });

  if (nearBottom) box.scrollTop = box.scrollHeight;
}

/* ================= recording ================= */

function setRecUI(mode) {
  // mode: idle | connecting | recording | stopping | interrupted
  const btn = $('btn-record');
  btn.classList.toggle('recording', mode === 'recording' || mode === 'stopping');
  btn.disabled = mode === 'connecting' || mode === 'stopping';
  $('rec-label').textContent = {
    idle: 'Έναρξη', connecting: 'Ξεκινάει…', recording: 'Τέλος', stopping: 'Ολοκλήρωση…', interrupted: 'Συνέχεια',
  }[mode];
  btn.setAttribute('aria-label', $('rec-label').textContent);
  $('rec-status').classList.toggle('hidden', mode !== 'recording' && mode !== 'stopping');
  $('btn-dim').classList.toggle('hidden', mode !== 'recording');
  if (mode === 'connecting') setListenStatus('starting');
  else if (mode !== 'recording') setListenStatus(null);
  lockTabs(mode !== 'idle');
}

const LISTEN_TEXT = {
  starting: ['Ανοίγει το μικρόφωνο…', false],
  listening: ['🎙️ Ακούει — μίλα κανονικά', true],
  sound: ['🎙️ Ακούει ήχο…', true],
  speech: ['🗣️ Αναγνωρίζει ομιλία…', true],
  restarting: ['Το μικρόφωνο κόλλησε — ξαναξεκινά…', false],
};

function setListenStatus(s) {
  const el = $('listen-status');
  if (!s) { el.classList.add('hidden'); return; }
  const [text, ok] = LISTEN_TEXT[s] || [s, false];
  el.textContent = text;
  el.classList.toggle('ok', ok);
  el.classList.remove('hidden');
}

function elapsed() {
  return state.tr.durationMs + (state.recording ? Date.now() - state.startedAt : 0);
}

function tick() {
  const t = fmtDuration(elapsed());
  $('rec-timer').textContent = t;
  $('dim-timer').textContent = t;
}

async function lockScreen() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      state.wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch { /* not supported: screen may turn off */ }
}

function unlockScreen() {
  if (state.wakeLock) state.wakeLock.release().catch(() => {});
  state.wakeLock = null;
}

function persist() {
  if (!state.tr) return Promise.resolve();
  state.tr.updatedAt = Date.now();
  const copy = { ...state.tr, durationMs: elapsed() };
  return saveTranscript(copy).catch(() => {});
}

function hideBanner() { $('banner').classList.add('hidden'); }
function showBanner(text) {
  $('banner-text').textContent = text;
  $('banner').classList.remove('hidden');
}

async function startRecording(resume = false) {
  if (state.busy || state.recording) return;
  if (!isSupported() && !DEMO) {
    toast('Αυτός ο browser δεν έχει αναγνώριση ομιλίας. Άνοιξε την εφαρμογή στο Safari (iPhone) ή στο Chrome.', 6000);
    return;
  }
  state.busy = true;
  hideBanner();
  setRecUI('connecting');

  if (!resume || !state.tr) {
    state.tr = newTranscript();
    resetLive();
  }
  state.asm = new TokenAssembler(state.tr.segments);

  const Session = DEMO ? DemoSession : SpeechSession;
  const session = new Session({
    getSpeaker: () => state.speaker,
    getLang: () => state.lang,
    onStatus: (s) => setListenStatus(s),
    onTokens: (tokens) => {
      if (session !== state.session) return;
      state.asm.push(tokens);
      renderLive();
    },
    onError: (msg) => {
      if (session !== state.session) return;
      interrupt(msg);
    },
  });
  state.session = session;

  try {
    await session.start();
  } catch (e) {
    state.busy = false;
    state.session = null;
    const msg = e && e.name === 'NotAllowedError'
      ? 'Δεν δόθηκε άδεια για το μικρόφωνο. Επίτρεψέ το από τις ρυθμίσεις του browser.'
      : (e && e.message) || 'Κάτι πήγε στραβά στην έναρξη.';
    if (resume) { state.interrupted = true; setRecUI('interrupted'); showBanner(msg); }
    else { state.tr = null; setRecUI('idle'); toast(msg, 5000); }
    return;
  }

  state.busy = false;
  state.recording = true;
  state.interrupted = false;
  state.startedAt = Date.now();
  setRecUI('recording');
  lockScreen();
  tick();
  state.timer = setInterval(tick, 500);
  state.autosave = setInterval(persist, 5000);
  persist();
  renderLive();
}

function stopTimers() {
  clearInterval(state.timer);
  clearInterval(state.autosave);
}

function interrupt(msg) {
  if (!state.recording) return;
  state.tr.durationMs = elapsed();
  state.recording = false;
  state.interrupted = true;
  stopTimers();
  unlockScreen();
  $('dim').classList.add('hidden');
  if (state.asm) state.asm.clearPending();
  renderLive();
  persist();
  setRecUI('interrupted');
  showBanner(msg + ' Ό,τι γράφτηκε είναι αποθηκευμένο. Πάτα «Συνέχεια» για να συνεχίσει στο ίδιο κείμενο.');
}

async function stopRecording() {
  if (!state.recording || state.busy) return;
  state.busy = true;
  setRecUI('stopping');
  await state.session.stop();
  state.tr.durationMs = elapsed();
  state.recording = false;
  stopTimers();
  unlockScreen();
  $('dim').classList.add('hidden');
  state.busy = false;
  await finishTranscript();
}

async function finishTranscript() {
  const tr = state.tr;
  state.session = null;
  state.interrupted = false;
  if (state.asm) state.asm.clearPending();
  hideBanner();
  setRecUI('idle');
  if (!tr) return;
  state.speaker = '1';
  state.speakers = ['1', '2'];
  renderSpeakerChips();
  tr.segments = tr.segments.filter((s) => s.text.trim());
  tr.status = 'done';
  await saveTranscript(tr);
  state.tr = null;
  resetLive();
  $('empty-state').classList.remove('hidden');
  if (!tr.segments.length) {
    await deleteTranscript(tr.id);
    toast('Δεν καταγράφηκε ομιλία.');
    return;
  }
  openEdit(tr);
}

$('btn-record').addEventListener('click', () => {
  if (state.recording) stopRecording();
  else startRecording(state.interrupted);
});
$('banner-resume').addEventListener('click', () => startRecording(true));
$('banner-finish').addEventListener('click', () => finishTranscript());

$('btn-dim').addEventListener('click', () => $('dim').classList.remove('hidden'));
$('dim').addEventListener('click', () => $('dim').classList.add('hidden'));

document.addEventListener('visibilitychange', () => {
  if (!state.recording) return;
  if (document.visibilityState === 'hidden') {
    persist();
    return;
  }
  // back in the app: the iPhone pauses listening while you are away, so start it again
  lockScreen();
  state.session.resumeAudio().then((wasPaused) => {
    if (wasPaused) toast('Όσο ήσουν εκτός εφαρμογής δεν γράφτηκε τίποτα. Συνεχίζει τώρα.', 4500);
  });
});

window.addEventListener('pagehide', () => { if (state.recording) persist(); });

/* ================= edit screen ================= */

const saveEditing = debounce(() => {
  if (state.editing) {
    state.editing.updatedAt = Date.now();
    saveTranscript(state.editing).catch(() => {});
  }
}, 600);

function speakersOf(tr) {
  const ids = [];
  tr.segments.forEach((s) => { if (!ids.includes(s.speaker)) ids.push(s.speaker); });
  return ids.sort((a, b) => Number(a) - Number(b));
}

function autoGrow(ta) {
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + 'px';
}

function openEdit(tr) {
  state.editing = tr;
  tr.speakerNames = tr.speakerNames || {};
  $('edit-title').value = tr.title;
  $('edit-meta').textContent =
    `${formatDate(new Date(tr.createdAt))} · ${fmtDuration(tr.durationMs || 0)} · ${wordCount(tr)} λέξεις`;
  renderDriveStatus();
  renderEditSpeakers();
  renderEditSegments();
  show('edit');
  document.querySelector('#screen-edit .scroll').scrollTop = 0;
}

function renderEditSpeakers() {
  const tr = state.editing;
  const box = $('edit-speakers');
  box.innerHTML = '';
  speakersOf(tr).forEach((id) => {
    const row = document.createElement('div');
    row.className = 'speaker-row ' + speakerClass(id);
    row.innerHTML = '<span class="chip-dot"></span><input type="text">';
    const input = row.querySelector('input');
    input.value = speakerName(tr, id);
    input.addEventListener('input', () => {
      tr.speakerNames[id] = input.value.trim() || `Ομιλητής ${id}`;
      document.querySelectorAll(`#edit-segments option[value="${CSS.escape(id)}"]`)
        .forEach((o) => { o.textContent = tr.speakerNames[id]; });
      saveEditing();
    });
    box.appendChild(row);
  });
}

function renderEditSegments() {
  const tr = state.editing;
  const box = $('edit-segments');
  box.innerHTML = '';
  const ids = speakersOf(tr);
  tr.segments.forEach((seg) => {
    const el = document.createElement('div');
    el.className = 'edit-seg ' + speakerClass(seg.speaker);
    el.innerHTML = '<div class="edit-seg-head"><span class="chip-dot"></span><select></select>' +
      '<span class="lang-tag"></span><span class="spacer"></span><button class="del" aria-label="Διαγραφή">✕</button></div>' +
      '<textarea rows="1"></textarea>';
    const sel = el.querySelector('select');
    ids.forEach((id) => {
      const o = document.createElement('option');
      o.value = id;
      o.textContent = speakerName(tr, id);
      sel.appendChild(o);
    });
    sel.value = seg.speaker;
    sel.addEventListener('change', () => {
      seg.speaker = sel.value;
      el.className = 'edit-seg ' + speakerClass(seg.speaker);
      saveEditing();
    });
    const lt = el.querySelector('.lang-tag');
    lt.textContent = langLabel(seg.langs);
    lt.classList.toggle('hidden', !seg.langs || !seg.langs.length);
    const ta = el.querySelector('textarea');
    ta.value = seg.text.trim();
    ta.addEventListener('input', () => { seg.text = ta.value; autoGrow(ta); saveEditing(); });
    el.querySelector('.del').addEventListener('click', () => {
      if (!confirm('Να διαγραφεί αυτό το κομμάτι;')) return;
      tr.segments.splice(tr.segments.indexOf(seg), 1);
      saveEditing();
      renderEditSpeakers();
      renderEditSegments();
    });
    box.appendChild(el);
    requestAnimationFrame(() => autoGrow(ta));
  });
}

$('edit-title').addEventListener('input', () => {
  if (!state.editing) return;
  state.editing.title = $('edit-title').value.trim() || 'Transcript';
  saveEditing();
});

function renderDriveStatus(text) {
  const tr = state.editing;
  const el = $('drive-status');
  if (text) { el.textContent = text; return; }
  if (tr.driveUrl) {
    el.innerHTML = `Αποθηκεύτηκε στο Drive (${escapeHtml(formatDate(new Date(tr.driveSavedAt)))}) · ` +
      `<a href="${escapeHtml(tr.driveUrl)}" target="_blank" rel="noopener">Άνοιγμα</a>`;
    $('btn-drive').textContent = 'Ενημέρωση στο Google Drive';
  } else {
    el.textContent = 'Θα αποθηκευτεί ως Google Doc στον φάκελο «transcriptions».';
    $('btn-drive').textContent = 'Αποθήκευση στο Google Drive';
  }
}

function toHtml(tr) {
  const meta = `${formatDate(new Date(tr.createdAt))} · Διάρκεια ${fmtDuration(tr.durationMs || 0)}`;
  const body = tr.segments.filter((s) => s.text.trim()).map((s) =>
    `<p><b>${escapeHtml(speakerName(tr, s.speaker))}:</b> ${escapeHtml(s.text.trim()).replace(/\n/g, '<br>')}</p>`).join('\n');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(tr.title)}</title></head><body>` +
    `<h1>${escapeHtml(tr.title)}</h1><p style="color:#666">${escapeHtml(meta)}</p>\n${body}</body></html>`;
}

function toText(tr) {
  const head = `${tr.title}\n${formatDate(new Date(tr.createdAt))} · Διάρκεια ${fmtDuration(tr.durationMs || 0)}\n\n`;
  return head + tr.segments.filter((s) => s.text.trim())
    .map((s) => `${speakerName(tr, s.speaker)}: ${s.text.trim()}`).join('\n\n') + '\n';
}

$('btn-drive').addEventListener('click', () => {
  const tr = state.editing;
  if (!tr) return;
  const btn = $('btn-drive');
  btn.disabled = true;
  renderDriveStatus('Σύνδεση με Google…');
  // getToken must start inside this tap, before any await (Safari pop-up rule)
  getToken()
    .then((token) => {
      renderDriveStatus('Αποθήκευση…');
      return saveDoc(token, { title: tr.title, html: toHtml(tr), fileId: tr.driveFileId });
    })
    .then((file) => {
      tr.driveFileId = file.id;
      tr.driveUrl = file.webViewLink;
      tr.driveSavedAt = Date.now();
      return saveTranscript(tr);
    })
    .then(() => { renderDriveStatus(); toast('Αποθηκεύτηκε στο Google Drive ✓'); })
    .catch((e) => renderDriveStatus(e.message || 'Η αποθήκευση απέτυχε.'))
    .finally(() => { btn.disabled = false; });
});

$('btn-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(toText(state.editing));
    toast('Αντιγράφηκε ✓');
  } catch { toast('Η αντιγραφή δεν επιτράπηκε από τον browser.'); }
});

$('btn-txt').addEventListener('click', () => {
  const tr = state.editing;
  const blob = new Blob([toText(tr)], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = tr.title.replace(/[\\/:*?"<>|]/g, '-') + '.txt';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

$('btn-delete').addEventListener('click', async () => {
  const tr = state.editing;
  const extra = tr.driveUrl ? ' (Το Google Doc στο Drive δεν διαγράφεται.)' : '';
  if (!confirm('Να διαγραφεί αυτό το transcript από το κινητό;' + extra)) return;
  await deleteTranscript(tr.id);
  state.editing = null;
  show('history');
});

/* ================= history ================= */

async function renderHistory() {
  const box = $('history-list');
  const items = await listTranscripts();
  box.innerHTML = '';
  if (!items.length) {
    box.innerHTML = '<p class="muted center">Δεν υπάρχουν ακόμα transcripts.</p>';
    return;
  }
  items.forEach((tr) => {
    if (state.tr && tr.id === state.tr.id) return; // currently recording
    const b = document.createElement('button');
    b.className = 'hist-item';
    const preview = tr.segments.map((s) => s.text.trim()).join(' ').slice(0, 160);
    const badge = tr.status === 'recording' ? '<span class="badge">Μη ολοκληρωμένο</span>'
      : tr.driveUrl ? '<span class="badge ok">Drive ✓</span>' : '';
    b.innerHTML = `<div class="t">${escapeHtml(tr.title)}${badge}</div>` +
      `<div class="m">${escapeHtml(formatDate(new Date(tr.createdAt)))} · ${fmtDuration(tr.durationMs || 0)} · ${wordCount(tr)} λέξεις</div>` +
      `<div class="p">${escapeHtml(preview)}</div>`;
    b.addEventListener('click', async () => {
      const fresh = await getTranscript(tr.id);
      if (fresh.status === 'recording') { fresh.status = 'done'; await saveTranscript(fresh); }
      openEdit(fresh);
    });
    box.appendChild(b);
  });
}

/* ================= settings ================= */

function loadSettings() {
  $('set-google').value = settings.get('googleClientId');
  $('settings-status').textContent = '';
  renderGoogleStatus();
  $('diag').value = diagText();
}

function diagText() {
  const standalone = window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  return [
    `app: ${location.href.split('?')[0]}`,
    `mode: ${standalone ? 'οθόνη Αφετηρίας' : 'browser'}`,
    `speech: ${isSupported() ? 'yes' : 'NO'} · wakeLock: ${'wakeLock' in navigator ? 'yes' : 'no'}`,
    `ua: ${navigator.userAgent}`,
    '---',
    ...(diagLog.length ? diagLog : ['(δεν έχει γίνει ακόμα καταγραφή σε αυτό το άνοιγμα)']),
  ].join('\n');
}

$('btn-diag').addEventListener('click', async () => {
  const text = diagText();
  $('diag').value = text;
  try { await navigator.clipboard.writeText(text); toast('Αντιγράφηκε ✓'); }
  catch { $('diag').select(); toast('Επίλεξε το κείμενο και αντέγραψέ το.'); }
});

function renderGoogleStatus() {
  const signed = isSignedIn();
  $('google-status').textContent = signed ? 'Συνδεδεμένη ✓' : 'Δεν έχεις συνδεθεί (θα σου ζητηθεί στην πρώτη αποθήκευση).';
  $('btn-google').textContent = signed ? 'Αποσύνδεση' : 'Σύνδεση με Google';
}

$('btn-save-settings').addEventListener('click', () => {
  const oldClient = settings.get('googleClientId');
  settings.set('googleClientId', $('set-google').value.trim());
  if (oldClient !== $('set-google').value.trim()) { signOut(); settings.remove('driveFolderId'); }
  $('settings-status').textContent = 'Αποθηκεύτηκαν ✓';
  renderGoogleStatus();
});

$('btn-google').addEventListener('click', () => {
  if (isSignedIn()) { signOut(); renderGoogleStatus(); return; }
  settings.set('googleClientId', $('set-google').value.trim());
  getToken()
    .then(() => { renderGoogleStatus(); toast('Συνδέθηκες με Google ✓'); })
    .catch((e) => { $('google-status').textContent = e.message; });
});

/* ================= demo mode (?demo) — fake conversation, no key needed ================= */

class DemoSession {
  constructor({ onTokens }) { this.onTokens = onTokens; this.alive = true; }
  async start() {
    const script = [
      ['1', 'el', 'Καλημέρα, πώς πήγε το meeting με τον client χθες;'],
      ['2', 'el', 'Πολύ καλά! Μας είπαν ότι θέλουν να κάνουμε ένα quick follow-up την Παρασκευή.'],
      ['2', 'en', 'Honestly, I think they are ready to sign.'],
      ['1', 'el', 'Τέλεια. Θα στείλω εγώ το proposal μέχρι το βράδυ, okay;'],
    ];
    this.words = [];
    script.forEach(([speaker, language, text]) =>
      text.split(' ').forEach((w) => this.words.push({ text: ' ' + w, speaker, language })));
    this.i = 0;
    this.int = setInterval(() => this._step(), 220);
  }
  _step() {
    if (this.i >= this.words.length) { this._emit(this.words.length); clearInterval(this.int); return; }
    this.i++;
    this._emit(Math.max(0, this.i - 3));
  }
  _emit(finalUpTo) {
    const tokens = [];
    this.words.slice(this.sent || 0, finalUpTo).forEach((w) => tokens.push({ ...w, is_final: true }));
    this.sent = Math.max(this.sent || 0, finalUpTo);
    this.words.slice(this.sent, this.i).forEach((w) => tokens.push({ ...w, is_final: false }));
    this.onTokens(tokens);
  }
  flush() {}
  isAlive() { return this.alive; }
  resumeAudio() { return Promise.resolve(); }
  stop() { clearInterval(this.int); this.i = this.words.length; this._emit(this.words.length); this.alive = false; return Promise.resolve(); }
}

/* ================= startup ================= */

(async function init() {
  resetLive();
  setRecUI('idle');
  renderSpeakerChips();
  renderLangToggle();
  if (!isSupported() && !DEMO) {
    $('empty-state').querySelector('p:last-child').textContent =
      'Αυτός ο browser δεν έχει αναγνώριση ομιλίας. Άνοιξε την εφαρμογή στο Safari (iPhone) ή στο Chrome.';
  }
  // a recording that was cut off (app closed / phone restarted)?
  try {
    const all = await listTranscripts();
    const open = all.find((t) => t.status === 'recording');
    if (open) {
      state.tr = open;
      state.interrupted = true;
      state.asm = new TokenAssembler(open.segments);
      open.segments.forEach((s) => { if (!state.speakers.includes(s.speaker)) state.speakers.push(s.speaker); });
      state.speakers.sort((a, b) => Number(a) - Number(b));
      renderSpeakerChips();
      renderLive();
      setRecUI('interrupted');
      showBanner('Βρέθηκε καταγραφή που δεν ολοκληρώθηκε. Θες να συνεχίσεις ή να την τελειώσεις;');
    }
  } catch { /* storage unavailable */ }

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
