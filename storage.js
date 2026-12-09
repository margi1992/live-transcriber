// Transcripts are kept on this device in IndexedDB.
const DB = 'live-transcriber';
const STORE = 'transcripts';
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function tx(mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = () => reject(t.error);
  }));
}

export const saveTranscript = (tr) => tx('readwrite', (s) => s.put(JSON.parse(JSON.stringify(tr))));
export const getTranscript = (id) => tx('readonly', (s) => s.get(id));
export const deleteTranscript = (id) => tx('readwrite', (s) => s.delete(id));
export const listTranscripts = () =>
  tx('readonly', (s) => s.getAll()).then((all) => all.sort((a, b) => b.createdAt - a.createdAt));

export function newTranscript() {
  const now = new Date();
  return {
    id: String(now.getTime()),
    title: 'Transcript ' + formatDate(now),
    createdAt: now.getTime(),
    durationMs: 0,
    status: 'recording', // recording | done
    segments: [],
    speakerNames: {},
    driveFileId: null,
    driveUrl: null,
    driveSavedAt: null,
    updatedAt: now.getTime(),
  };
}

export function formatDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Simple settings in localStorage (stay on this device only).
export const settings = {
  get(key, fallback = '') {
    try { return localStorage.getItem('lt.' + key) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('lt.' + key, value); } catch { /* ignore */ }
  },
  remove(key) {
    try { localStorage.removeItem('lt.' + key); } catch { /* ignore */ }
  },
};
