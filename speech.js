// Free speech-to-text using the browser's built-in recognition (Safari on iPhone, Chrome on computer).
// One language at a time; speakers are chosen by tapping in the app.

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const isSupported = () => !!SR;
export const LANGS = { el: 'el-GR', en: 'en-US' };

const FATAL = {
  'not-allowed': 'Δεν δόθηκε άδεια για μικρόφωνο ή αναγνώριση ομιλίας. Στο iPhone: Ρυθμίσεις → Γενικά → Πληκτρολόγιο → Ενεργοποίηση Υπαγόρευσης, και επίτρεψε το μικρόφωνο στο Safari.',
  'service-not-allowed': 'Η αναγνώριση ομιλίας δεν επιτρέπεται. Στο iPhone: Ρυθμίσεις → Γενικά → Πληκτρολόγιο → Ενεργοποίηση Υπαγόρευσης.',
  'language-not-supported': 'Η γλώσσα δεν υποστηρίζεται σε αυτή τη συσκευή.',
  'audio-capture': 'Δεν βρέθηκε μικρόφωνο.',
};

export class SpeechSession {
  /**
   * @param {object} o
   * @param {() => string} o.getSpeaker  who is speaking right now ('1', '2', …)
   * @param {() => string} o.getLang     'el' or 'en'
   * @param {(tokens: any[]) => void} o.onTokens
   * @param {(message: string) => void} o.onError
   */
  constructor({ getSpeaker, getLang, onTokens, onError }) {
    this.getSpeaker = getSpeaker;
    this.getLang = getLang;
    this.onTokens = onTokens;
    this.onError = onError;
    this.active = false;
    this.pausedHidden = false;
    this.restarts = [];
  }

  start() {
    return new Promise((resolve, reject) => {
      this.active = true;
      this.started = false;
      this._first = { resolve, reject };
      this._run();
    });
  }

  _run() {
    const rec = new SR();
    this.rec = rec;
    const lang = this.getLang();
    rec.lang = LANGS[lang];
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    const owner = new Map(); // result index -> speaker when it started
    const done = new Set();
    let fatal = null;

    rec.onstart = () => {
      this.started = true;
      if (this._first) { this._first.resolve(); this._first = null; }
    };

    rec.onresult = (e) => {
      const tokens = [];
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (done.has(i)) continue; // Safari sometimes repeats finished results
        if (!owner.has(i)) owner.set(i, this.getSpeaker());
        const r = e.results[i];
        const text = (r[0] && r[0].transcript || '').trim();
        if (!text) continue;
        if (r.isFinal) done.add(i);
        tokens.push({ text: ' ' + text, speaker: owner.get(i), language: lang, is_final: r.isFinal });
      }
      if (tokens.length) this.onTokens(tokens);
    };

    rec.onerror = (e) => {
      if (FATAL[e.error]) fatal = FATAL[e.error];
      // no-speech / aborted / network: we simply restart in onend
    };

    rec.onend = () => {
      if (rec !== this.rec) return;
      if (fatal) {
        this.active = false;
        if (this._first) { this._first.reject(new Error(fatal)); this._first = null; }
        else this.onError(fatal);
        return;
      }
      if (!this.active) {
        if (this._onStopped) { this._onStopped(); this._onStopped = null; }
        return;
      }
      if (document.visibilityState === 'hidden') { this.pausedHidden = true; return; }
      // keep listening: Safari ends recognition after pauses or ~1 minute
      const now = Date.now();
      this.restarts = this.restarts.filter((t) => now - t < 10000);
      this.restarts.push(now);
      if (this.restarts.length > 8) {
        this.active = false;
        this.onError('Η αναγνώριση ομιλίας σταματάει συνεχώς. Έλεγξε το internet.');
        return;
      }
      setTimeout(() => { if (this.active && rec === this.rec) this._run(); }, 120);
    };

    try {
      rec.start();
    } catch (err) {
      this.active = false;
      if (this._first) { this._first.reject(err); this._first = null; }
      else this.onError('Η αναγνώριση ομιλίας δεν ξεκίνησε ξανά.');
    }
  }

  /** End the current phrase so the next words start fresh (e.g. after changing speaker or language). */
  flush() {
    if (this.active && this.rec) { try { this.rec.stop(); } catch { /* ignore */ } }
  }

  isAlive() { return this.active && !this.pausedHidden; }

  /** Called when coming back to the app. Returns true if listening had paused and was restarted. */
  async resumeAudio() {
    if (this.active && this.pausedHidden) {
      this.pausedHidden = false;
      this._run();
      return true;
    }
    return false;
  }

  /** Stop listening; waits briefly for the last words. */
  stop() {
    this.active = false;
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
