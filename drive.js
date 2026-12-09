// Google Drive: sign in in the browser and save transcripts as Google Docs
// in a folder called "transcriptions". Uses the drive.file scope, so the app
// only ever sees files it created itself.
import { settings } from './storage.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_NAME = 'transcriptions';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

let tokenClient = null;
let tokenClientId = null;
let pendingCallbacks = [];

function cachedToken() {
  const token = settings.get('gToken');
  const exp = Number(settings.get('gTokenExp', '0'));
  return token && Date.now() < exp - 60_000 ? token : null;
}

export function isSignedIn() { return !!cachedToken(); }

export function signOut() {
  settings.remove('gToken');
  settings.remove('gTokenExp');
}

function ensureClient() {
  const clientId = settings.get('googleClientId').trim();
  if (!clientId) throw new Error('Βάλε πρώτα το Google Client ID στις Ρυθμίσεις.');
  if (!window.google || !google.accounts || !google.accounts.oauth2) {
    throw new Error('Η σύνδεση Google δεν φόρτωσε ακόμα. Έλεγξε το internet και δοκίμασε ξανά.');
  }
  if (!tokenClient || tokenClientId !== clientId) {
    tokenClientId = clientId;
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (resp) => {
        const cbs = pendingCallbacks;
        pendingCallbacks = [];
        if (resp.error) {
          cbs.forEach((cb) => cb.reject(new Error('Η σύνδεση Google ακυρώθηκε ή απέτυχε (' + resp.error + ').')));
          return;
        }
        settings.set('gToken', resp.access_token);
        settings.set('gTokenExp', String(Date.now() + Number(resp.expires_in || 3600) * 1000));
        cbs.forEach((cb) => cb.resolve(resp.access_token));
      },
      error_callback: (err) => {
        const cbs = pendingCallbacks;
        pendingCallbacks = [];
        const msg = err && err.type === 'popup_closed' ? 'Έκλεισε το παράθυρο σύνδεσης Google.'
          : err && err.type === 'popup_failed_to_open' ? 'Ο browser μπλόκαρε το παράθυρο Google. Επίτρεψε τα pop-ups και ξαναδοκίμασε.'
          : 'Η σύνδεση Google απέτυχε.';
        cbs.forEach((cb) => cb.reject(new Error(msg)));
      },
    });
  }
}

/**
 * Must be called directly inside a tap/click handler (before any await),
 * otherwise Safari blocks the Google sign-in window.
 */
export function getToken() {
  const t = cachedToken();
  if (t) return Promise.resolve(t);
  try { ensureClient(); } catch (e) { return Promise.reject(e); }
  return new Promise((resolve, reject) => {
    pendingCallbacks.push({ resolve, reject });
    tokenClient.requestAccessToken({ prompt: '' });
  });
}

async function api(token, url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { Authorization: 'Bearer ' + token, ...(opts.headers || {}) },
  });
  if (res.status === 401) {
    signOut();
    throw new Error('Η σύνδεση Google έληξε. Πάτα ξανά «Αποθήκευση στο Google Drive».');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error('Σφάλμα Google Drive (' + res.status + ').');
    err.status = res.status;
    err.detail = text;
    throw err;
  }
  return res.json();
}

async function getFolderId(token) {
  const cached = settings.get('driveFolderId');
  if (cached) {
    try {
      const f = await api(token, `${API}/files/${cached}?fields=id,trashed`);
      if (!f.trashed) return f.id;
    } catch (e) { if (e.status !== 404) throw e; }
  }
  const q = encodeURIComponent(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const found = await api(token, `${API}/files?q=${q}&fields=files(id)&spaces=drive`);
  let id = found.files && found.files[0] && found.files[0].id;
  if (!id) {
    const created = await api(token, `${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    });
    id = created.id;
  }
  settings.set('driveFolderId', id);
  return id;
}

function multipart(metadata, html) {
  const boundary = 'lt' + Math.random().toString(36).slice(2);
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${html}\r\n` +
    `--${boundary}--`;
  return { body, type: `multipart/related; boundary=${boundary}` };
}

/**
 * Creates (or updates, if fileId is given) a Google Doc in the "transcriptions" folder.
 * @returns {Promise<{id: string, webViewLink: string}>}
 */
export async function saveDoc(token, { title, html, fileId }) {
  if (fileId) {
    try {
      const { body, type } = multipart({ name: title }, html);
      return await api(token, `${UPLOAD}/files/${fileId}?uploadType=multipart&fields=id,webViewLink,trashed`, {
        method: 'PATCH', headers: { 'Content-Type': type }, body,
      }).then((f) => {
        if (f.trashed) throw Object.assign(new Error('trashed'), { status: 404 });
        return f;
      });
    } catch (e) {
      if (e.status !== 404 && e.status !== 403) throw e;
      // the old doc was deleted: create a new one below
    }
  }
  const folderId = await getFolderId(token);
  const { body, type } = multipart(
    { name: title, mimeType: 'application/vnd.google-apps.document', parents: [folderId] }, html);
  return api(token, `${UPLOAD}/files?uploadType=multipart&fields=id,webViewLink`, {
    method: 'POST', headers: { 'Content-Type': type }, body,
  });
}
