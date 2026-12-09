// Free speech-to-text using the browser's built-in recognition (Safari on iPhone, Chrome on computer).
// One language at a time; speakers are chosen by tapping in the app.
//
// iPhone Safari is unreliable in "continuous" mode and can hang silently (no events at all).
// So on iPhone we listen one phrase at a time, restart right after each phrase, and a
// watchdog restarts recognition if the microphone never actually opens.

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const isSupported = () => !!SR;
export const LANGS = { el: 'el-GR', en: 'en-US' };
export const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/* ---------- diagnostics log (shown in Settings → Διάγνωση) ---------- */
export const diagLog = [];
export function log(msg) {
  const d = new Date();
  const t = d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  diagLog.push(`${t} ${msg}`);
  if (diagLog.length > 200) diagLog.shift();
}

const FATAL = {
  'not-allowed': 'Δεν δόθηκε άδεια για μικρόφωνο ή αναγνώριση ομιλίας. Στο iPhone: Ρυθμίσεις → Safari → Μικρόφωνο: Να επιτρέπεται, και Ρυθμίσεις → Γενικά → Πληκτρολόγιο → Ενεργοποίηση Υπαγόρευσης.',
  'service-not-allowed': 'Η αναγνώριση ομιλίας δεν επιτρέπεται. Στο iPhone: Ρυθμίσεις → Γενικά → Πληκτρολόγιο → Ενεργοποίηση Υπαγόρευσης, και Ρυθμίσεις → Siri: ενεργό.',
  'language-not-supported': 'Η γλώσσα δεν υποστηρίζεται σε αυτή τη συσκευή.',
  'audio-capture': 'Δεν βρέθηκε μικρόφωνο ή το χρησιμοποιεί άλλη εφαρμογή.',
};

function kickAudio() {
  // a tiny silent sound wakes up the iPhone audio system after a hang
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    g.gain.value = 0;
    osc.connect(g).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.05);
    setTimeout(() => ctx.close().catch(() => {}), 300);
  } catch { /* ignore */ }
}

export class SpeechSession {
  /**
   * @param {object} o
   * @param {() => string} o.getSpeaker  who is speaking right now ('1', '2', …)
   * @param {() => string} o.getLang     'el' or 'en'
   * @param {(tokens: any[]) => void} o.onTokens
   * @param {(message: string) => void} o.onError
   * @param {(status: string) => void} [o.onStatus] starting | listening | sound | speech | restarting
   */
  constructor({ getSpeaker, getLang, onTokens, onError, onStatus = () => {} }) {
    this.getSpeaker = getSpeaker;
    this.getLang = getLang;
    this.onTokens = onTokens;
    this.onError = onError;
    this.onStatus = onStatus;
    this.active = false;
    this.pausedHidden = false;
    this.failures = [];
  }

  start() {
    log(`start: ios=${IS_IOS} lang=${LANGS[this.getLang()]} ua=${navigator.userAgent}`);
    return new Promise((resolve, reject) => {
      this.active = true;
      this._first = { resolve, reject };
      this._run();
      // if nothing at all happens in 8 s, tell the user instead of hanging forever
      this._firstTimer = setTimeout(() => {
        if (this._first) {
          log('first start timeout');
          this.active = false;
          this._abort();
          this._first.reject(new Error('Η αναγνώριση ομιλίας δεν ξεκίνησε. Έλεγξε ότι η Υπαγόρευση και η Siri είναι ενεργές και ότι το Safari έχει άδεια για μικρόφωνο, και δοκίμασε ξανά.'));
          this._first = null;
        }
      }, 8000);
    });
  }

  _run() {
    const rec = new SR();
    this.rec = rec;
    const lang = this.getLang();
    rec.lang = LANGS[lang];
    rec.continuous = !IS_IOS;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    const owner = new Map();
    const done = new Set();
    let fatal = null;
    let gotAudio = false;
    let gotResult = false;
    this.onStatus('starting');

    const resolveFirst = () => {
      if (this._first) {
        clearTimeout(this._firstTimer);
        this._first.resolve();
        this._first = null;
      }
    };

    rec.onstart = () => {
      log('onstart');
      // watchdog: the microphone should open within 4 s, otherwise Safari is stuck
      clearTimeout(this._watch);
      this._watch = setTimeout(() => {
        if (rec === this.rec && !gotAudio && this.active) {
          log('watchdog: no audiostart -> restart');
          this.onStatus('restarting');
          this._abort();
          kickAudio();
          this._scheduleRestart(rec, true);
        }
      }, 4000);
    };
    rec.onaudiostart = () => {
      gotAudio = true;
      log('onaudiostart');
      this.failures = [];
      resolveFirst();
      this.onStatus('listening');
    };
    rec.onsoundstart = () => { gotAudio = true; resolveFirst(); log('onsoundstart'); this.onStatus('sound'); };
    rec.onspeechstart = () => { gotAudio = true; resolveFirst(); log('onspeechstart'); this.onStatus('speech'); };
    rec.onnomatch = () => log('onnomatch');

    rec.onresult = (e) => {
      gotResult = true;
      const tokens = [];
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (done.has(i)) continue; // Safari sometimes repeats finished results
        if (!owner.has(i)) owner.set(i, this.getSpeaker());
        const r = e.results[i];
        const text = ((r[0] && r[0].transcript) || '').trim();
        if (!text) continue;
        if (r.isFinal) done.add(i);
        tokens.push({ text: ' ' + text, speaker: owner.get(i), language: lang, is_final: r.isFinal });
      }
      if (tokens.length) {
        log(`onresult ${tokens.map((t) => (t.is_final ? 'F' : 'i') + ':' + t.text.length).join(',')}`);
        this.onTokens(tokens);
      }
    };

    rec.onerror = (e) => {
      log('onerror ' + e.error + (e.message ? ' ' + e.message : ''));
      if (FATAL[e.error]) fatal = FATAL[e.error];
    };

    rec.onend = () => {
      log('onend');
      clearTimeout(this._watch);
      if (rec !== this.rec) return;
      // iPhone: a phrase that was still grey when it ended — keep it as final
      if (IS_IOS && this._lastInterim && this._lastInterim.rec === rec) {
        this.onTokens(this._lastInterim.tokens.map((t) => ({ ...t, is_final: true })));
      }
      this._lastInterim = null;
      if (fatal) {
        this.active = false;
        if (this._first) { clearTimeout(this._firstTimer); this._first.reject(new Error(fatal)); this._first = null; }
        else this.onError(fatal);
        return;
      }
      if (!this.active) {
        if (this._onStopped) { this._onStopped(); this._onStopped = null; }
        return;
      }
      if (document.visibilityState === 'hidden') { this.pausedHidden = true; return; }
      this._scheduleRestart(rec, !gotAudio && !gotResult);
    };

    // remember the grey (not yet final) words so they are not lost when iPhone ends the phrase
    const origOnResult = rec.onresult;
    rec.onresult = (e) => {
      resolveFirst();
      origOnResult(e);
      const interim = [];
      for (let i = 0; i < e.results.length; i++) {
        const r = e.results[i];
        if (!r.isFinal && !done.has(i)) {
          const text = ((r[0] && r[0].transcript) || '').trim();
          if (text) interim.push({ text: ' ' + text, speaker: owner.get(i), language: lang });
        }
      }
      this._lastInterim = interim.length ? { rec, tokens: interim } : null;
    };

    try {
      rec.start();
      log('rec.start() called');
    } catch (err) {
      log('rec.start() threw ' + (err && err.message));
      this._scheduleRestart(rec, true);
    }
  }

  _scheduleRestart(rec, failed) {
    if (!this.active || rec !== this.rec) return;
    if (failed) {
      const now = Date.now();
      this.failures = this.failures.filter((t) => now - t < 30000);
      this.failures.push(now);
      if (this.failures.length > 6) {
        this.active = false;
        const msg = 'Το iPhone δεν αφήνει την αναγνώριση ομιλίας να ακούσει. Κλείσε τελείως το Safari, ξανάνοιξέ το και δοκίμασε ξανά. Αν συνεχιστεί, άνοιξε Ρυθμίσεις → Διάγνωση και στείλε μου τι γράφει.';
        log('too many failures');
        if (this._first) { clearTimeout(this._firstTimer); this._first.reject(new Error(msg)); this._first = null; }
        else this.onError(msg);
        return;
      }
    }
    const nextRec = rec;
    setTimeout(() => {
      if (this.active && nextRec === this.rec && document.visibilityState !== 'hidden') this._run();
    }, failed ? 600 : 80);
  }

  _abort() {
    const rec = this.rec;
    if (!rec) return;
    rec.onend = null;
    try { rec.abort(); } catch { /* ignore */ }
  }

  /** End the current phrase so the next words start fresh (after changing speaker or language). */
  flush() {
    if (this.active && this.rec) { try { this.rec.stop(); } catch { /* ignore */ } }
  }

  isAlive() { return this.active && !this.pausedHidden; }

  /** Called when coming back to the app. Returns true if listening had paused and was restarted. */
  async resumeAudio() {
    if (this.active && this.pausedHidden) {
      this.pausedHidden = false;
      log('resume after background');
      this._run();
      return true;
    }
    return false;
  }

  /** Stop listening; waits briefly for the last words. */
  stop() {
    log('stop');
    this.active = false;
    clearTimeout(this._watch);
    clearTimeout(this._firstTimer);
    return new Promise((resolve) => {
      if (!this.rec || this.pausedHidden) { resolve(); return; }
      this._onStopped = resolve;
      try { this.rec.stop(); } catch { resolve(); }
      setTimeout(resolve, 2500);
    });
  }
}

/**
 * Builds transcript segments from recognised text.
 * Final text is kept; non-final text is a grey preview that may still change.
 */
export class TokenAssembler {
  constructor(segments = []) {
    this.segments = segments; // [{ speaker, text, langs: [] }]
    this.pending = [];        // [{ speaker, text }]
  }

  push(tokens) {
    const nonFinal = [];
    for (const t of tokens) {
      if (!t.text) continue;
      if (t.is_final) this._appendFinal(t);
      else nonFinal.push(t);
    }
    this.pending = group(nonFinal);
  }

  _appendFinal(t) {
    const speaker = t.speaker || '1';
    const last = this.segments[this.segments.length - 1];
    if (last && last.speaker === speaker) {
      last.text += t.text;
      if (t.language && !last.langs.includes(t.language)) last.langs.push(t.language);
    } else {
      this.segments.push({ speaker, text: t.text.replace(/^\s+/, ''), langs: t.language ? [t.language] : [] });
    }
  }

  clearPending() { this.pending = []; }
}

function group(tokens) {
  const out = [];
  for (const t of tokens) {
    const speaker = t.speaker || '1';
    const last = out[out.length - 1];
    if (last && last.speaker === speaker) last.text += t.text;
    else out.push({ speaker, text: t.text });
  }
  return out;
}
