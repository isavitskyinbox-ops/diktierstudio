/* ============================================================
   Diktierstudio – Hauptlogik
   Transkription: OpenAI  |  Aufbereitung/Zusammenfassung: Claude
   Speicherung: IndexedDB (lokal auf dem Geraet)
   ============================================================ */

"use strict";

/* ---------------- Konstanten ---------------- */

const MAX_REC_SECONDS = 20 * 60;      // 20 Minuten wie beim Vorbild
const WARN_REC_SECONDS = 19 * 60;     // Warnung ab Minute 19

const STYLES = [
  { id: "clean",  label: "Bereinigt" },
  { id: "formal", label: "Formell" },
  { id: "casual", label: "Locker" },
  { id: "raw",    label: "Roh" }
];

const STYLE_PROMPTS = {
  clean:  "Bereinige das Diktat behutsam: entferne Fuellwoerter (aeh, aehm, halt, quasi, sozusagen), Versprecher, Wortwiederholungen und Selbstkorrekturen. Setze korrekte Interpunktion, Gross-/Kleinschreibung und sinnvolle Absaetze. Wenn der Sprecher sich selbst korrigiert (z. B. 'um zwei, nein, um drei'), uebernimm nur die korrigierte Fassung. Veraendere Inhalt, Wortwahl und Ton ansonsten NICHT.",
  formal: "Forme das Diktat in einen professionellen, leicht formellen Text um, geeignet fuer geschaeftliche E-Mails und Dokumente: Fuellwoerter und Versprecher entfernen, vollstaendige Saetze, korrekte Interpunktion, sinnvolle Absaetze, sachlicher Ton. Der Inhalt und alle Fakten bleiben unveraendert.",
  casual: "Forme das Diktat in einen lockeren, natuerlichen Text um, geeignet fuer Chat-Nachrichten: Fuellwoerter und Versprecher entfernen, kurze klare Saetze, korrekte Interpunktion. Ton freundlich und direkt, keine Foermlichkeit. Der Inhalt bleibt unveraendert."
};

const LS_KEYS = {
  openai: "ds_key_openai",
  anthropic: "ds_key_anthropic",
  gemini: "ds_key_gemini",
  lang: "ds_lang",
  style: "ds_style",
  stt: "ds_model_stt",
  llm: "ds_model_llm",
  geminiModel: "ds_model_gemini",
  provStt: "ds_prov_stt",
  provLlm: "ds_prov_llm",
  dict: "ds_dictionary"
};

const GEMINI_MAX_AUDIO_BYTES = 14 * 1024 * 1024; // ~10 Min. Diktat, Grenze des Direktversands

const LANG_NAMES = {
  de: "Deutsch", en: "Englisch", fr: "Franzoesisch", es: "Spanisch",
  it: "Italienisch", nl: "Niederlaendisch", pl: "Polnisch", tr: "Tuerkisch", ru: "Russisch"
};

/* ---------------- Kleine Helfer ---------------- */

const $ = (id) => document.getElementById(id);

function toast(msg, isError = false) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.toggle("error", isError);
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 3200);
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
}

function fmtDate(ts) {
  return new Date(ts).toLocaleString("de-DE", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit"
  }) + " Uhr";
}

function wordCount(text) {
  if (!text) return 0;
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function uid() {
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 9);
}

function getSetting(key, fallback) {
  const v = localStorage.getItem(key);
  return v === null ? fallback : v;
}

function getDictionary() {
  try { return JSON.parse(localStorage.getItem(LS_KEYS.dict) || "[]"); }
  catch { return []; }
}

function setDictionary(arr) {
  localStorage.setItem(LS_KEYS.dict, JSON.stringify(arr));
}

/* ---------------- IndexedDB ---------------- */

let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("diktierstudio", 1);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains("transcripts")) {
        const s = d.createObjectStore("transcripts", { keyPath: "id" });
        s.createIndex("createdAt", "createdAt");
        s.createIndex("folderId", "folderId");
      }
      if (!d.objectStoreNames.contains("folders")) {
        d.createObjectStore("folders", { keyPath: "id" });
      }
    };
    req.onsuccess = () => { db = req.result; resolve(db); };
    req.onerror = () => reject(req.error);
  });
}

function idb(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    const out = fn(os);
    tx.oncomplete = () => resolve(out && out.result !== undefined ? out.result : undefined);
    tx.onerror = () => reject(tx.error);
  });
}

function idbGetAll(store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

const saveTranscript   = (t)  => idb("transcripts", "readwrite", (s) => s.put(t));
const deleteTranscript = (id) => idb("transcripts", "readwrite", (s) => s.delete(id));
const saveFolder       = (f)  => idb("folders", "readwrite", (s) => s.put(f));
const deleteFolder     = (id) => idb("folders", "readwrite", (s) => s.delete(id));

/* ---------------- API: Transkription (OpenAI oder Gemini) ---------------- */

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = () => reject(new Error("Audiodaten konnten nicht gelesen werden."));
    r.readAsDataURL(blob);
  });
}

async function transcribeAudio(blob, mimeType) {
  const provider = getSetting(LS_KEYS.provStt, "openai");
  if (provider === "gemini") return transcribeGemini(blob, mimeType);
  return transcribeOpenAI(blob, mimeType);
}

async function transcribeGemini(blob, mimeType) {
  const key = localStorage.getItem(LS_KEYS.gemini);
  if (!key) throw new Error("Kein Gemini-Key hinterlegt. Bitte in den Einstellungen eintragen.");
  if (blob.size > GEMINI_MAX_AUDIO_BYTES) {
    throw new Error("Aufnahme zu gross fuer den Gemini-Direktversand (Grenze ca. 10 Minuten). Bitte kuerzer diktieren oder die Transkription in den Einstellungen auf OpenAI umstellen.");
  }

  const model = getSetting(LS_KEYS.geminiModel, "gemini-2.5-flash");
  const lang = getSetting(LS_KEYS.lang, "de");
  const dict = getDictionary();

  const instruction =
    "Transkribiere die beigefuegte Audioaufnahme wortgetreu und vollstaendig. " +
    "Sprache der Aufnahme: " + (LANG_NAMES[lang] || lang) + ". " +
    "Setze korrekte Interpunktion und Gross-/Kleinschreibung." +
    (dict.length ? " Beachte diese korrekten Schreibweisen von Fachbegriffen und Namen: " + dict.join(", ") + "." : "") +
    " Gib AUSSCHLIESSLICH den transkribierten Text aus, ohne Kommentare, ohne Einleitung, ohne Anfuehrungszeichen.";

  const b64 = await blobToBase64(blob);

  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{
        parts: [
          { inline_data: { mime_type: mimeType.split(";")[0], data: b64 } },
          { text: instruction }
        ]
      }]
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || ("HTTP " + res.status);
    throw new Error("Transkription fehlgeschlagen (Gemini): " + msg);
  }

  const data = await res.json();
  const text = ((data.candidates?.[0]?.content?.parts) || [])
    .map((p) => p.text || "")
    .join("")
    .trim();
  if (!text) throw new Error("Die Gemini-Transkription kam leer zurueck. War das Mikrofon aktiv?");
  return text;
}

async function transcribeOpenAI(blob, mimeType) {
  const key = localStorage.getItem(LS_KEYS.openai);
  if (!key) throw new Error("Kein OpenAI-Key hinterlegt. Bitte in den Einstellungen eintragen.");

  const model = getSetting(LS_KEYS.stt, "gpt-4o-transcribe");
  const lang = getSetting(LS_KEYS.lang, "de");
  const dict = getDictionary();

  const ext = mimeType.includes("mp4") ? "m4a" : mimeType.includes("ogg") ? "ogg" : "webm";
  const fd = new FormData();
  fd.append("file", new File([blob], "diktat." + ext, { type: mimeType }));
  fd.append("model", model);
  fd.append("language", lang);
  if (dict.length) {
    fd.append("prompt", "Wichtige Begriffe und Namen: " + dict.join(", "));
  }

  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { "Authorization": "Bearer " + key },
    body: fd
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || ("HTTP " + res.status);
    throw new Error("Transkription fehlgeschlagen: " + msg);
  }

  const data = await res.json();
  const text = (data.text || "").trim();
  if (!text) throw new Error("Die Transkription kam leer zurueck. War das Mikrofon aktiv?");
  return text;
}

/* ---------------- API: Aufbereitung / Zusammenfassung (Claude oder Gemini) ---------------- */

async function llmCall(systemPrompt, userText, maxTokens = 4000) {
  const provider = getSetting(LS_KEYS.provLlm, "claude");
  if (provider === "gemini") return geminiTextCall(systemPrompt, userText, maxTokens);
  return claudeCall(systemPrompt, userText, maxTokens);
}

async function geminiTextCall(systemPrompt, userText, maxTokens = 4000) {
  const key = localStorage.getItem(LS_KEYS.gemini);
  if (!key) throw new Error("Kein Gemini-Key hinterlegt. Bitte in den Einstellungen eintragen.");

  const model = getSetting(LS_KEYS.geminiModel, "gemini-2.5-flash");

  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents: [{ parts: [{ text: userText }] }],
      generationConfig: { maxOutputTokens: maxTokens }
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || ("HTTP " + res.status);
    throw new Error("KI-Aufbereitung fehlgeschlagen (Gemini): " + msg);
  }

  const data = await res.json();
  const text = ((data.candidates?.[0]?.content?.parts) || [])
    .map((p) => p.text || "")
    .join("\n")
    .trim();
  if (!text) throw new Error("Die Gemini-Antwort kam leer zurueck.");
  return text;
}

async function claudeCall(systemPrompt, userText, maxTokens = 4000) {
  const key = localStorage.getItem(LS_KEYS.anthropic);
  if (!key) throw new Error("Kein Anthropic-Key hinterlegt. Bitte in den Einstellungen eintragen.");

  const model = getSetting(LS_KEYS.llm, "claude-haiku-4-5");

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true"
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: "user", content: userText }]
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || ("HTTP " + res.status);
    throw new Error("KI-Aufbereitung fehlgeschlagen: " + msg);
  }

  const data = await res.json();
  return (data.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function parseJsonLoose(text) {
  let t = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start >= 0 && end > start) t = t.slice(start, end + 1);
  return JSON.parse(t);
}

/** Aufbereitung + Titel in einem Aufruf (spart Kosten und Zeit). */
async function cleanupTranscript(rawText, styleId) {
  const dict = getDictionary();
  const dictHint = dict.length
    ? " Beachte diese korrekten Schreibweisen von Fachbegriffen und Namen: " + dict.join(", ") + "."
    : "";

  if (styleId === "raw") {
    const sys = "Du erstellst nur einen sehr kurzen Titel (maximal 6 Woerter, gleiche Sprache wie der Text) fuer das folgende Diktat. Antworte AUSSCHLIESSLICH mit JSON im Format {\"titel\":\"...\"} ohne weitere Zeichen.";
    try {
      const out = parseJsonLoose(await llmCall(sys, rawText.slice(0, 4000), 200));
      return { cleanText: rawText, title: out.titel || "Diktat" };
    } catch {
      return { cleanText: rawText, title: "Diktat" };
    }
  }

  const sys =
    "Du bist ein praeziser Diktat-Editor. Aufgabe: " + STYLE_PROMPTS[styleId] + dictHint +
    " Erfinde nichts hinzu und lasse keine inhaltliche Information weg. Die Sprache des Textes bleibt unveraendert." +
    " Erstelle zusaetzlich einen sehr kurzen Titel (maximal 6 Woerter, gleiche Sprache)." +
    " Antworte AUSSCHLIESSLICH mit JSON im Format {\"titel\":\"...\",\"text\":\"...\"} ohne weitere Zeichen davor oder danach.";

  const raw = await llmCall(sys, rawText, 6000);
  try {
    const out = parseJsonLoose(raw);
    if (!out.text) throw new Error("leer");
    return { cleanText: out.text.trim(), title: (out.titel || "Diktat").trim() };
  } catch {
    // Fallback: Antwort war kein sauberes JSON – dann als Text uebernehmen
    return { cleanText: raw, title: "Diktat" };
  }
}

async function summarizeText(text, mode) {
  const sys = mode === "long"
    ? "Fasse den folgenden Text ausfuehrlich und strukturiert zusammen: zuerst 2-3 Saetze Kernaussage, danach die wichtigsten Punkte als kurze Liste mit Spiegelstrichen. Gleiche Sprache wie der Text. Keine Einleitung, keine Meta-Kommentare."
    : "Fasse den folgenden Text in 3 bis 5 praegnanten Saetzen zusammen. Gleiche Sprache wie der Text. Keine Einleitung, keine Meta-Kommentare.";
  return await llmCall(sys, text, 2000);
}

/* ---------------- Aufnahme ---------------- */

const rec = {
  stream: null, recorder: null, chunks: [],
  audioCtx: null, analyser: null, raf: null,
  startTs: 0, timerInt: null, seconds: 0,
  active: false, cancelled: false, mimeType: ""
};

function pickMimeType() {
  const candidates = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
  for (const c of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(c)) return c;
  }
  return "";
}

async function startRecording() {
  if (rec.active) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    toast("Dieses Geraet/Browser unterstuetzt keine Mikrofonaufnahme.", true);
    return;
  }
  const provStt = getSetting(LS_KEYS.provStt, "openai");
  const provLlm = getSetting(LS_KEYS.provLlm, "claude");
  const missing = [];
  if (provStt === "openai" && !localStorage.getItem(LS_KEYS.openai)) missing.push("OpenAI");
  if (provLlm === "claude" && !localStorage.getItem(LS_KEYS.anthropic)) missing.push("Anthropic");
  if ((provStt === "gemini" || provLlm === "gemini") && !localStorage.getItem(LS_KEYS.gemini)) missing.push("Gemini");
  if (missing.length) {
    toast("Bitte zuerst folgende API-Keys in den Einstellungen hinterlegen: " + missing.join(", ") + ".", true);
    switchView("settings");
    return;
  }

  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: true
    }});
  } catch {
    toast("Mikrofonzugriff verweigert. Bitte in den Browser-/iOS-Einstellungen erlauben.", true);
    return;
  }

  rec.mimeType = pickMimeType();
  try {
    rec.recorder = rec.mimeType
      ? new MediaRecorder(rec.stream, { mimeType: rec.mimeType })
      : new MediaRecorder(rec.stream);
  } catch {
    rec.recorder = new MediaRecorder(rec.stream);
  }
  rec.mimeType = rec.recorder.mimeType || rec.mimeType || "audio/webm";

  rec.chunks = [];
  rec.cancelled = false;
  rec.recorder.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
  rec.recorder.onstop = onRecordingStopped;
  rec.recorder.start(1000);

  // Wellenform
  try {
    rec.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = rec.audioCtx.createMediaStreamSource(rec.stream);
    rec.analyser = rec.audioCtx.createAnalyser();
    rec.analyser.fftSize = 256;
    src.connect(rec.analyser);
    drawWaveform();
  } catch { /* Wellenform ist optional */ }

  rec.active = true;
  rec.seconds = 0;
  rec.startTs = Date.now();
  $("timer").textContent = "00:00";
  $("timer").classList.remove("warn");
  $("orb").classList.add("recording");
  $("rec-actions").hidden = false;
  $("rec-hint").textContent = "Aufnahme laeuft. Tippe auf den Kreis oder auf Fertig zum Beenden.";

  rec.timerInt = setInterval(() => {
    rec.seconds = Math.floor((Date.now() - rec.startTs) / 1000);
    $("timer").textContent = fmtTime(rec.seconds);
    if (rec.seconds >= WARN_REC_SECONDS) {
      $("timer").classList.add("warn");
      $("rec-hint").textContent = "Achtung: Bei 20 Minuten stoppt die Aufnahme automatisch.";
    }
    if (rec.seconds >= MAX_REC_SECONDS) stopRecording(false);
  }, 250);
}

function drawWaveform() {
  const canvas = $("waveform");
  const ctx = canvas.getContext("2d");
  const data = new Uint8Array(rec.analyser.frequencyBinCount);

  const grad = ctx.createLinearGradient(0, 0, canvas.width, 0);
  grad.addColorStop(0, "#4f7cff");
  grad.addColorStop(1, "#8b5cf6");

  const loop = () => {
    if (!rec.active) { ctx.clearRect(0, 0, canvas.width, canvas.height); return; }
    rec.raf = requestAnimationFrame(loop);
    rec.analyser.getByteFrequencyData(data);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = grad;
    const bars = 48;
    const step = Math.floor(data.length / bars);
    const bw = canvas.width / bars;
    for (let i = 0; i < bars; i++) {
      const v = data[i * step] / 255;
      const h = Math.max(4, v * canvas.height * 0.9);
      const x = i * bw + bw * 0.22;
      const y = (canvas.height - h) / 2;
      ctx.beginPath();
      if (ctx.roundRect) { ctx.roundRect(x, y, bw * 0.56, h, 4); } else { ctx.rect(x, y, bw * 0.56, h); }
      ctx.fill();
    }
  };
  loop();
}

function stopRecording(cancel) {
  if (!rec.active) return;
  rec.cancelled = !!cancel;
  rec.active = false;
  clearInterval(rec.timerInt);
  cancelAnimationFrame(rec.raf);
  try { rec.recorder.stop(); } catch { /* bereits gestoppt */ }
  rec.stream.getTracks().forEach((t) => t.stop());
  if (rec.audioCtx) { rec.audioCtx.close().catch(() => {}); rec.audioCtx = null; }
  $("orb").classList.remove("recording");
  $("rec-actions").hidden = true;
  $("rec-hint").textContent = "Tippe auf den Kreis zum Starten. Am PC startet und stoppt auch die Leertaste.";
}

async function onRecordingStopped() {
  if (rec.cancelled) { toast("Aufnahme verworfen."); return; }
  const blob = new Blob(rec.chunks, { type: rec.mimeType });
  if (!blob.size) { toast("Keine Audiodaten aufgenommen.", true); return; }

  const durationSec = rec.seconds || 1;
  $("dictate-idle").hidden = true;
  $("dictate-result").hidden = true;
  $("dictate-processing").hidden = false;
  $("processing-label").textContent = "Transkription laeuft …";

  try {
    const rawText = await transcribeAudio(blob, rec.mimeType);
    const styleId = state.currentStyle;
    $("processing-label").textContent = styleId === "raw"
      ? "Titel wird erstellt …" : "KI bereitet den Text auf …";
    const { cleanText, title } = await cleanupTranscript(rawText, styleId);

    const t = {
      id: uid(),
      createdAt: Date.now(),
      duration: durationSec,
      rawText,
      cleanText,
      title,
      style: styleId,
      folderId: null,
      summary: null,
      summaryType: null,
      words: wordCount(cleanText)
    };
    await saveTranscript(t);
    state.current = t;
    showNewResult(t);
    refreshLibrary();
    refreshStats();
  } catch (err) {
    toast(err.message || "Verarbeitung fehlgeschlagen.", true);
    $("dictate-processing").hidden = true;
    $("dictate-idle").hidden = false;
  }
}

/* ---------------- App-Zustand & Ansichten ---------------- */

const state = {
  currentStyle: getSetting(LS_KEYS.style, "clean"),
  current: null,          // frisch erstelltes Diktat (Diktat-Ansicht)
  detail: null,           // geoeffnetes Diktat (Bibliothek)
  showRaw: false,
  detailShowRaw: false,
  activeFolder: "all",
  search: ""
};

function switchView(name) {
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  $("view-" + name).classList.add("active");
  document.querySelectorAll("nav.tabbar button[data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === name);
  });
  if (name === "library") refreshLibrary();
  if (name === "stats") refreshStats();
  window.scrollTo(0, 0);
}

/* ---------------- Diktat: Ergebnis-Ansicht ---------------- */

function showNewResult(t) {
  $("dictate-processing").hidden = true;
  $("dictate-idle").hidden = true;
  $("dictate-result").hidden = false;
  state.showRaw = false;
  $("seg-clean").classList.add("active");
  $("seg-raw").classList.remove("active");
  $("res-title").textContent = t.title;
  $("res-meta").textContent =
    fmtDate(t.createdAt) + " · " + fmtTime(t.duration) + " · " + t.words + " Woerter · Stil: " + styleLabel(t.style);
  $("res-text").textContent = t.cleanText;
}

function styleLabel(id) {
  return (STYLES.find((s) => s.id === id) || {}).label || id;
}

function resetDictateView() {
  state.current = null;
  $("dictate-result").hidden = true;
  $("dictate-processing").hidden = true;
  $("dictate-idle").hidden = false;
}

/* ---------------- Bibliothek ---------------- */

let cacheTranscripts = [];
let cacheFolders = [];

async function refreshLibrary() {
  cacheTranscripts = (await idbGetAll("transcripts")).sort((a, b) => b.createdAt - a.createdAt);
  cacheFolders = (await idbGetAll("folders")).sort((a, b) => a.name.localeCompare(b.name, "de"));
  renderFolderRow();
  renderList();
}

function renderFolderRow() {
  const row = $("folder-row");
  row.innerHTML = "";

  const mk = (id, label, count) => {
    const b = document.createElement("button");
    b.className = "folder-chip" + (state.activeFolder === id ? " active" : "");
    b.textContent = label + (count !== undefined ? " (" + count + ")" : "");
    b.onclick = () => { state.activeFolder = id; renderFolderRow(); renderList(); };
    return b;
  };

  row.appendChild(mk("all", "Alle", cacheTranscripts.length));
  row.appendChild(mk("none", "Ohne Ordner", cacheTranscripts.filter((t) => !t.folderId).length));

  cacheFolders.forEach((f) => {
    const chip = mk(f.id, f.name, cacheTranscripts.filter((t) => t.folderId === f.id).length);
    chip.oncontextmenu = (e) => { e.preventDefault(); folderActions(f); };
    let pressTimer = null;
    chip.addEventListener("touchstart", () => { pressTimer = setTimeout(() => folderActions(f), 550); }, { passive: true });
    chip.addEventListener("touchend", () => clearTimeout(pressTimer));
    chip.addEventListener("touchmove", () => clearTimeout(pressTimer));
    if (state.activeFolder === f.id) {
      chip.ondblclick = () => folderActions(f);
    }
    row.appendChild(chip);
  });

  const add = document.createElement("button");
  add.className = "folder-chip add";
  add.textContent = "+ Neuer Ordner";
  add.onclick = createFolderFlow;
  row.appendChild(add);
}

function renderList() {
  const list = $("t-list");
  list.innerHTML = "";
  const q = state.search.trim().toLowerCase();

  let items = cacheTranscripts;
  if (state.activeFolder === "none") items = items.filter((t) => !t.folderId);
  else if (state.activeFolder !== "all") items = items.filter((t) => t.folderId === state.activeFolder);
  if (q) {
    items = items.filter((t) =>
      (t.title || "").toLowerCase().includes(q) ||
      (t.cleanText || "").toLowerCase().includes(q) ||
      (t.rawText || "").toLowerCase().includes(q) ||
      (t.summary || "").toLowerCase().includes(q)
    );
  }

  if (!items.length) {
    const d = document.createElement("div");
    d.className = "empty";
    d.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="19" x2="12" y2="22"/></svg><br>' +
      (q ? "Keine Treffer fuer deine Suche." : "Noch keine Diktate hier. Starte dein erstes Diktat ueber den Mikrofon-Tab.");
    list.appendChild(d);
    return;
  }

  items.forEach((t) => {
    const b = document.createElement("button");
    b.className = "t-item";
    const folder = cacheFolders.find((f) => f.id === t.folderId);
    b.innerHTML =
      "<h3></h3><div class='preview'></div>" +
      "<div class='meta'><span>" + fmtDate(t.createdAt) + "</span><span>" + fmtTime(t.duration) + "</span><span>" +
      t.words + " Woerter</span>" +
      (folder ? "<span class='tag'>" + escapeHtml(folder.name) + "</span>" : "") +
      (t.summary ? "<span class='tag sum'>Zusammengefasst</span>" : "") +
      "</div>";
    b.querySelector("h3").textContent = t.title || "Diktat";
    b.querySelector(".preview").textContent = t.cleanText || t.rawText || "";
    b.onclick = () => openDetail(t.id);
    list.appendChild(b);
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------------- Detail-Ansicht ---------------- */

function openDetail(id) {
  const t = cacheTranscripts.find((x) => x.id === id);
  if (!t) return;
  state.detail = t;
  state.detailShowRaw = false;
  $("library-list-wrap").hidden = true;
  $("library-detail").hidden = false;
  renderDetail();
  window.scrollTo(0, 0);
}

function renderDetail() {
  const t = state.detail;
  const folder = cacheFolders.find((f) => f.id === t.folderId);
  $("det-title").textContent = t.title || "Diktat";
  $("det-meta").textContent =
    fmtDate(t.createdAt) + " · " + fmtTime(t.duration) + " · " + t.words +
    " Woerter · Stil: " + styleLabel(t.style) + (folder ? " · Ordner: " + folder.name : "");
  $("det-seg-clean").classList.toggle("active", !state.detailShowRaw);
  $("det-seg-raw").classList.toggle("active", state.detailShowRaw);
  $("det-text").textContent = state.detailShowRaw ? t.rawText : t.cleanText;
  if (t.summary) {
    $("det-summary-box").hidden = false;
    $("det-summary-label").textContent =
      t.summaryType === "long" ? "Ausfuehrliche Zusammenfassung" : "Kurze Zusammenfassung";
    $("det-summary").textContent = t.summary;
  } else {
    $("det-summary-box").hidden = true;
  }
}

function closeDetail() {
  state.detail = null;
  $("library-detail").hidden = true;
  $("library-list-wrap").hidden = false;
  refreshLibrary();
}

/* ---------------- Modale Dialoge ---------------- */

function modal({ title, text, inputValue, inputPlaceholder, options, confirmLabel, danger }) {
  return new Promise((resolve) => {
    const root = $("modal-root");
    const back = document.createElement("div");
    back.className = "modal-backdrop";
    const m = document.createElement("div");
    m.className = "modal";

    let html = "<h3>" + escapeHtml(title) + "</h3>";
    if (text) html += "<p>" + escapeHtml(text) + "</p>";
    m.innerHTML = html;

    let input = null;
    if (inputValue !== undefined) {
      input = document.createElement("input");
      input.type = "text";
      input.value = inputValue;
      input.placeholder = inputPlaceholder || "";
      m.appendChild(input);
    }

    if (options) {
      const list = document.createElement("div");
      list.className = "opt-list";
      options.forEach((o) => {
        const b = document.createElement("button");
        b.textContent = o.label;
        b.onclick = () => { close(); resolve(o.value); };
        list.appendChild(b);
      });
      m.appendChild(list);
    }

    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.className = "btn small";
    cancel.textContent = "Abbrechen";
    cancel.onclick = () => { close(); resolve(null); };
    actions.appendChild(cancel);

    if (!options) {
      const ok = document.createElement("button");
      ok.className = "btn small " + (danger ? "danger" : "primary");
      ok.textContent = confirmLabel || "OK";
      ok.onclick = () => { close(); resolve(input ? input.value.trim() : true); };
      actions.appendChild(ok);
    }
    m.appendChild(actions);

    back.appendChild(m);
    back.onclick = (e) => { if (e.target === back) { close(); resolve(null); } };
    root.appendChild(back);
    if (input) { input.focus(); input.select(); }
    function close() { root.removeChild(back); }
  });
}

/* ---------------- Aktionen: Ordner ---------------- */

async function createFolderFlow() {
  const name = await modal({ title: "Neuer Ordner", inputValue: "", inputPlaceholder: "Ordnername", confirmLabel: "Anlegen" });
  if (!name) return;
  await saveFolder({ id: uid(), name });
  toast("Ordner angelegt.");
  refreshLibrary();
}

async function folderActions(f) {
  const action = await modal({
    title: 'Ordner "' + f.name + '"',
    options: [
      { label: "Umbenennen", value: "rename" },
      { label: "Loeschen (Diktate bleiben erhalten)", value: "delete" }
    ]
  });
  if (action === "rename") {
    const name = await modal({ title: "Ordner umbenennen", inputValue: f.name, confirmLabel: "Speichern" });
    if (!name) return;
    await saveFolder({ ...f, name });
    refreshLibrary();
  } else if (action === "delete") {
    const ok = await modal({ title: "Ordner loeschen?", text: "Die Diktate darin werden nicht geloescht, sondern nur aus dem Ordner entfernt.", confirmLabel: "Loeschen", danger: true });
    if (!ok) return;
    for (const t of cacheTranscripts.filter((x) => x.folderId === f.id)) {
      t.folderId = null;
      await saveTranscript(t);
    }
    await deleteFolder(f.id);
    if (state.activeFolder === f.id) state.activeFolder = "all";
    toast("Ordner geloescht.");
    refreshLibrary();
  }
}

async function moveToFolderFlow(t, afterSave) {
  const folders = (await idbGetAll("folders")).sort((a, b) => a.name.localeCompare(b.name, "de"));
  const options = [
    { label: "Kein Ordner", value: "__none__" },
    ...folders.map((f) => ({ label: f.name, value: f.id })),
    { label: "+ Neuen Ordner anlegen", value: "__new__" }
  ];
  let choice = await modal({ title: "In Ordner verschieben", options });
  if (choice === null) return;
  if (choice === "__new__") {
    const name = await modal({ title: "Neuer Ordner", inputValue: "", inputPlaceholder: "Ordnername", confirmLabel: "Anlegen" });
    if (!name) return;
    const nf = { id: uid(), name };
    await saveFolder(nf);
    choice = nf.id;
  }
  t.folderId = choice === "__none__" ? null : choice;
  await saveTranscript(t);
  toast("Verschoben.");
  await refreshLibrary();
  if (afterSave) afterSave();
}

/* ---------------- Aktionen: Kopieren / Teilen / Export ---------------- */

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Kopiert.");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); toast("Kopiert."); }
    catch { toast("Kopieren nicht moeglich.", true); }
    document.body.removeChild(ta);
  }
}

async function shareText(title, text) {
  if (navigator.share) {
    try { await navigator.share({ title, text }); } catch { /* abgebrochen */ }
  } else {
    await copyText(text);
    toast("Teilen wird hier nicht unterstuetzt – Text wurde kopiert.");
  }
}

function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function exportSingle(t) {
  const md =
    "# " + (t.title || "Diktat") + "\n\n" +
    "Datum: " + fmtDate(t.createdAt) + " · Dauer: " + fmtTime(t.duration) + " · " + t.words + " Woerter\n\n" +
    "## Aufbereiteter Text\n\n" + t.cleanText + "\n\n" +
    (t.summary ? "## Zusammenfassung\n\n" + t.summary + "\n\n" : "") +
    "## Rohtranskript\n\n" + t.rawText + "\n";
  const safe = (t.title || "diktat").toLowerCase().replace(/[^a-z0-9]+/gi, "-").slice(0, 40);
  downloadFile(safe + ".md", md, "text/markdown");
}

/* ---------------- Aktionen: Zusammenfassen ---------------- */

async function summarizeFlow(t, rerender) {
  const mode = await modal({
    title: "Zusammenfassen",
    options: [
      { label: "Kurz (3–5 Saetze)", value: "short" },
      { label: "Ausfuehrlich (Kernaussage + Punkte)", value: "long" }
    ]
  });
  if (!mode) return;
  toast("Zusammenfassung wird erstellt …");
  try {
    const summary = await summarizeText(t.cleanText || t.rawText, mode);
    t.summary = summary;
    t.summaryType = mode;
    await saveTranscript(t);
    toast("Zusammenfassung gespeichert.");
    await refreshLibrary();
    if (rerender) rerender();
  } catch (err) {
    toast(err.message || "Zusammenfassung fehlgeschlagen.", true);
  }
}

/* ---------------- Statistik ---------------- */

async function refreshStats() {
  const all = await idbGetAll("transcripts");
  const words = all.reduce((s, t) => s + (t.words || 0), 0);
  const secs = all.reduce((s, t) => s + (t.duration || 0), 0);
  const wpm = secs > 0 ? Math.round(words / (secs / 60)) : null;

  // Tages-Serie: aufeinanderfolgende Tage mit mindestens einem Diktat, bis heute/gestern
  const days = new Set(all.map((t) => new Date(t.createdAt).toDateString()));
  let streak = 0;
  const d = new Date();
  if (!days.has(d.toDateString())) d.setDate(d.getDate() - 1); // gestern zaehlt als Serienstart
  while (days.has(d.toDateString())) { streak++; d.setDate(d.getDate() - 1); }

  $("st-words").textContent = words.toLocaleString("de-DE");
  $("st-count").textContent = all.length.toLocaleString("de-DE");
  $("st-wpm").textContent = wpm === null ? "–" : wpm.toLocaleString("de-DE");
  $("st-streak").textContent = streak;

  let note = "";
  if (words >= 12000) note = "Das entspricht bereits dem Umfang einer laengeren Kurzgeschichte.";
  else if (words >= 3000) note = "Das entspricht etwa dem Umfang mehrerer Zeitungsartikel.";
  else if (words >= 500) note = "Das entspricht etwa dem Umfang einer ausfuehrlichen E-Mail-Serie.";
  else if (words > 0) note = "Guter Start – die Serie waechst mit jedem Diktat-Tag.";
  else note = "Noch keine Daten. Starte dein erstes Diktat.";
  $("st-note").textContent = note;
}

/* ---------------- Export / Import (Backup) ---------------- */

async function exportAll() {
  const transcripts = await idbGetAll("transcripts");
  const folders = await idbGetAll("folders");
  const payload = {
    app: "diktierstudio",
    version: 1,
    exportedAt: new Date().toISOString(),
    transcripts, folders,
    dictionary: getDictionary()
  };
  const date = new Date().toISOString().slice(0, 10);
  downloadFile("diktierstudio-backup-" + date + ".json", JSON.stringify(payload, null, 2), "application/json");
  toast("Backup exportiert (" + transcripts.length + " Diktate).");
}

async function importAll(file) {
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { toast("Datei konnte nicht gelesen werden.", true); return; }
  if (data.app !== "diktierstudio" || !Array.isArray(data.transcripts)) {
    toast("Das ist keine gueltige Diktierstudio-Backup-Datei.", true);
    return;
  }
  const existingT = new Set((await idbGetAll("transcripts")).map((t) => t.id));
  const existingF = new Set((await idbGetAll("folders")).map((f) => f.id));
  let addedT = 0, addedF = 0;
  for (const f of data.folders || []) {
    if (!existingF.has(f.id)) { await saveFolder(f); addedF++; }
  }
  for (const t of data.transcripts) {
    if (!existingT.has(t.id)) { await saveTranscript(t); addedT++; }
  }
  if (Array.isArray(data.dictionary)) {
    const merged = Array.from(new Set([...getDictionary(), ...data.dictionary]));
    setDictionary(merged);
    renderDictionary();
  }
  toast(addedT + " Diktate und " + addedF + " Ordner importiert.");
  refreshLibrary();
  refreshStats();
}

/* ---------------- Einstellungen ---------------- */

function renderDictionary() {
  const list = $("dict-list");
  list.innerHTML = "";
  const dict = getDictionary();
  if (!dict.length) {
    const s = document.createElement("span");
    s.style.cssText = "color:var(--text-3);font-size:.85rem;";
    s.textContent = "Noch keine Begriffe hinterlegt.";
    list.appendChild(s);
    return;
  }
  dict.forEach((term, i) => {
    const chip = document.createElement("span");
    chip.className = "dict-term";
    const txt = document.createElement("span");
    txt.textContent = term;
    const del = document.createElement("button");
    del.setAttribute("aria-label", "Entfernen");
    del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>';
    del.onclick = () => {
      const d = getDictionary();
      d.splice(i, 1);
      setDictionary(d);
      renderDictionary();
    };
    chip.appendChild(txt);
    chip.appendChild(del);
    list.appendChild(chip);
  });
}

function initSettings() {
  $("key-openai").value = localStorage.getItem(LS_KEYS.openai) || "";
  $("key-anthropic").value = localStorage.getItem(LS_KEYS.anthropic) || "";
  $("key-gemini").value = localStorage.getItem(LS_KEYS.gemini) || "";
  $("set-lang").value = getSetting(LS_KEYS.lang, "de");
  $("set-style").value = getSetting(LS_KEYS.style, "clean");
  $("set-stt").value = getSetting(LS_KEYS.stt, "gpt-4o-transcribe");
  $("set-llm").value = getSetting(LS_KEYS.llm, "claude-haiku-4-5");
  $("set-prov-stt").value = getSetting(LS_KEYS.provStt, "openai");
  $("set-prov-llm").value = getSetting(LS_KEYS.provLlm, "claude");
  $("set-gemini-model").value = getSetting(LS_KEYS.geminiModel, "gemini-2.5-flash");

  $("btn-save-keys").onclick = () => {
    localStorage.setItem(LS_KEYS.openai, $("key-openai").value.trim());
    localStorage.setItem(LS_KEYS.anthropic, $("key-anthropic").value.trim());
    localStorage.setItem(LS_KEYS.gemini, $("key-gemini").value.trim());
    toast("API-Keys gespeichert (nur auf diesem Geraet).");
  };

  document.querySelectorAll("[data-togglekey]").forEach((b) => {
    b.onclick = () => {
      const inp = $(b.dataset.togglekey);
      inp.type = inp.type === "password" ? "text" : "password";
      b.textContent = inp.type === "password" ? "Zeigen" : "Verbergen";
    };
  });

  $("set-lang").onchange  = (e) => localStorage.setItem(LS_KEYS.lang, e.target.value);
  $("set-style").onchange = (e) => {
    localStorage.setItem(LS_KEYS.style, e.target.value);
    state.currentStyle = e.target.value;
    renderStyleChips();
  };
  $("set-stt").onchange = (e) => localStorage.setItem(LS_KEYS.stt, e.target.value);
  $("set-llm").onchange = (e) => localStorage.setItem(LS_KEYS.llm, e.target.value);
  $("set-prov-stt").onchange = (e) => localStorage.setItem(LS_KEYS.provStt, e.target.value);
  $("set-prov-llm").onchange = (e) => localStorage.setItem(LS_KEYS.provLlm, e.target.value);
  $("set-gemini-model").onchange = (e) => localStorage.setItem(LS_KEYS.geminiModel, e.target.value);

  $("dict-add-btn").onclick = addDictTerm;
  $("dict-input").addEventListener("keydown", (e) => { if (e.key === "Enter") addDictTerm(); });
  renderDictionary();

  $("btn-export-all").onclick = exportAll;
  $("btn-import-all").onclick = () => $("import-file").click();
  $("import-file").onchange = (e) => {
    const f = e.target.files[0];
    if (f) importAll(f);
    e.target.value = "";
  };
}

function addDictTerm() {
  const inp = $("dict-input");
  const term = inp.value.trim();
  if (!term) return;
  const d = getDictionary();
  if (d.some((x) => x.toLowerCase() === term.toLowerCase())) { toast("Begriff ist bereits vorhanden."); return; }
  d.push(term);
  setDictionary(d);
  inp.value = "";
  renderDictionary();
}

/* ---------------- Stil-Chips ---------------- */

function renderStyleChips() {
  const wrap = $("style-chips");
  wrap.innerHTML = "";
  STYLES.forEach((s) => {
    const b = document.createElement("button");
    b.className = "chip" + (state.currentStyle === s.id ? " active" : "");
    b.textContent = s.label;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", state.currentStyle === s.id ? "true" : "false");
    b.onclick = () => { state.currentStyle = s.id; renderStyleChips(); };
    wrap.appendChild(b);
  });
}

/* ---------------- Initialisierung ---------------- */

async function init() {
  await openDB();

  // Navigation
  document.querySelectorAll("nav.tabbar button[data-view]").forEach((b) => {
    b.onclick = () => switchView(b.dataset.view);
  });

  // Diktat
  renderStyleChips();
  $("orb").onclick = () => (rec.active ? stopRecording(false) : startRecording());
  $("btn-stop-rec").onclick = () => stopRecording(false);
  $("btn-cancel-rec").onclick = () => stopRecording(true);

  document.addEventListener("keydown", (e) => {
    if (e.code !== "Space") return;
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select" || tag === "button") return;
    if (!$("view-dictate").classList.contains("active")) return;
    if (!$("dictate-result").hidden || !$("dictate-processing").hidden) return;
    e.preventDefault();
    rec.active ? stopRecording(false) : startRecording();
  });

  $("seg-clean").onclick = () => { state.showRaw = false; $("seg-clean").classList.add("active"); $("seg-raw").classList.remove("active"); $("res-text").textContent = state.current.cleanText; };
  $("seg-raw").onclick   = () => { state.showRaw = true;  $("seg-raw").classList.add("active"); $("seg-clean").classList.remove("active"); $("res-text").textContent = state.current.rawText; };

  $("btn-copy").onclick = () => copyText(state.showRaw ? state.current.rawText : state.current.cleanText);
  $("btn-share").onclick = () => shareText(state.current.title, state.showRaw ? state.current.rawText : state.current.cleanText);
  $("btn-new-dictate").onclick = resetDictateView;
  $("btn-summarize-new").onclick = () => summarizeFlow(state.current, () => {});
  $("btn-move-new").onclick = () => moveToFolderFlow(state.current, () => {});
  $("btn-delete-new").onclick = async () => {
    const ok = await modal({ title: "Diktat loeschen?", text: "Dieser Schritt kann nicht rueckgaengig gemacht werden.", confirmLabel: "Loeschen", danger: true });
    if (!ok) return;
    await deleteTranscript(state.current.id);
    toast("Diktat geloescht.");
    resetDictateView();
    refreshLibrary();
    refreshStats();
  };

  // Bibliothek
  $("search").addEventListener("input", (e) => { state.search = e.target.value; renderList(); });
  $("btn-back").onclick = closeDetail;
  $("btn-rename").onclick = async () => {
    const t = state.detail;
    const name = await modal({ title: "Titel aendern", inputValue: t.title || "", confirmLabel: "Speichern" });
    if (!name) return;
    t.title = name;
    await saveTranscript(t);
    renderDetail();
  };
  $("det-seg-clean").onclick = () => { state.detailShowRaw = false; renderDetail(); };
  $("det-seg-raw").onclick   = () => { state.detailShowRaw = true; renderDetail(); };
  $("det-copy").onclick   = () => copyText(state.detailShowRaw ? state.detail.rawText : state.detail.cleanText);
  $("det-share").onclick  = () => shareText(state.detail.title, state.detailShowRaw ? state.detail.rawText : state.detail.cleanText);
  $("det-summarize").onclick = () => summarizeFlow(state.detail, renderDetail);
  $("det-move").onclick   = () => moveToFolderFlow(state.detail, renderDetail);
  $("det-export").onclick = () => exportSingle(state.detail);
  $("det-delete").onclick = async () => {
    const ok = await modal({ title: "Diktat loeschen?", text: "Dieser Schritt kann nicht rueckgaengig gemacht werden.", confirmLabel: "Loeschen", danger: true });
    if (!ok) return;
    await deleteTranscript(state.detail.id);
    toast("Diktat geloescht.");
    closeDetail();
    refreshStats();
  };

  // Einstellungen
  initSettings();

  // Service Worker (PWA)
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  // Dauerhafte Speicherung anfragen (schuetzt IndexedDB auf iOS vor Aufraeumaktionen)
  if (navigator.storage?.persist) {
    navigator.storage.persist().catch(() => {});
  }

  refreshLibrary();
  refreshStats();
}

document.addEventListener("DOMContentLoaded", init);
