// CDP Audio Processor dialog. Plain browser JS: no framework, no build step,
// no assumptions about the web view beyond fetch, <audio> and <canvas>.
"use strict";

const TOKEN = new URLSearchParams(location.search).get("t") || "";
const $ = (id) => document.getElementById(id);
const api = async (path, opts = {}) => {
  const r = await fetch(path, { ...opts, headers: { "Content-Type": "application/json", "X-CDP-Token": TOKEN, ...(opts.headers || {}) } });
  if (r.status === 204) return null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
};
const log = (level, ...parts) => {
  const message = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  api("/api/log", { method: "POST", body: JSON.stringify({ level, message }) }).catch(() => {});
};
window.addEventListener("error", (e) => log("error", e.message, e.filename, e.lineno));
window.addEventListener("unhandledrejection", (e) => log("error", String(e.reason)));

const closeAndSend = (s) => {
  const bridge = (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.live) || (window.chrome && window.chrome.webview);
  if (bridge) bridge.postMessage({ method: "close_and_send", params: [s] });
  else log("warn", "no host bridge; result:", s);
};

// ------------------------------------------------------------------ state
let BOOT = null;
const S = {
  processors: new Map(),
  category: "All",
  query: "",
  selectedId: null,
  chain: [], // [{processorId, values}]
  stage: 0,
  job: null, // {id, state, ...}
  pollTimer: 0,
  seed: Math.floor(Math.random() * 1e9),
  settings: null,
  dirty: true, // params changed since last preview
};

// ------------------------------------------------------------------ boot
(async function boot() {
  try {
    BOOT = await api("/api/bootstrap");
  } catch (e) {
    document.body.textContent = "Could not load: " + e.message;
    return;
  }
  for (const p of BOOT.processors) S.processors.set(p.id, p);
  S.settings = BOOT.settings;
  $("clipName").textContent = BOOT.clip.name;
  const i = BOOT.input;
  $("clipMeta").textContent = `${BOOT.clip.trackName} · ${i.durationSec.toFixed(2)} s · ${i.channels === 1 ? "mono" : i.channels === 2 ? "stereo" : i.channels + " ch"} · ${i.sampleRate} Hz · ${i.format === "float" ? "32-bit float" : i.bitsPerSample + "-bit"}`;
  $("cdpStatus").textContent = `CDP ${BOOT.cdp.version} · ${BOOT.cdp.programsDir}`;
  $("seed").value = String(S.seed);
  for (const m of BOOT.placementModes) {
    const o = document.createElement("option");
    o.value = m.value;
    o.textContent = m.label;
    o.disabled = !m.available;
    $("placement").appendChild(o);
  }
  $("placement").value = BOOT.placementModes.some((m) => m.value === S.settings.lastPlacement) ? S.settings.lastPlacement : "newTrack";
  renderCategories();
  renderList();
  renderPresets();
  const first = S.settings.recents.find((id) => S.processors.has(id)) || BOOT.processors[0]?.id;
  if (first) {
    selectProcessor(first);
    S.chain = [{ processorId: first, values: defaults(S.processors.get(first)) }];
    S.stage = 0;
    renderChain();
    renderParams();
  }
  drawPeaks($("waveIn"), await api(`/api/input/peaks`), "#ffad56");
  wire();
})();

// ------------------------------------------------------------------ browser
function renderCategories() {
  const counts = new Map();
  for (const p of BOOT.processors) counts.set(p.category, (counts.get(p.category) || 0) + 1);
  const el = $("categories");
  el.textContent = "";
  el.add(new Option(`All categories (${BOOT.processors.length})`, "All"));
  el.add(new Option("★ Favorites", "★"));
  for (const c of [...counts.keys()].sort()) el.add(new Option(`${c} (${counts.get(c)})`, c));
  el.value = S.category;
  el.onchange = () => {
    S.category = el.value;
    renderList();
  };
}
const isVerified = (p) => p.verification.status === "verified-cli" || p.verification.status === "verified-live";

function renderList() {
  const q = S.query.trim().toLowerCase();
  const favs = new Set(S.settings.favorites);
  const match = (p) =>
    (!q || [p.name, p.category, p.description, p.program, p.subcommand || ""].join(" ").toLowerCase().includes(q)) &&
    (S.category === "All" || (S.category === "★" ? favs.has(p.id) : p.category === S.category)) &&
    (!S.verifiedOnly || isVerified(p));
  const list = $("list");
  list.textContent = "";
  const groups = new Map();
  const recents = S.settings.recents.map((id) => S.processors.get(id)).filter((p) => p && match(p));
  if (!q && S.category === "All" && recents.length) groups.set("Recent", recents.slice(0, 5));
  for (const p of BOOT.processors) {
    if (!match(p)) continue;
    if (!groups.has(p.category)) groups.set(p.category, []);
    groups.get(p.category).push(p);
  }
  for (const [g, items] of groups) {
    const h = document.createElement("div");
    h.className = "group";
    h.textContent = g;
    list.appendChild(h);
    for (const p of items) {
      const d = document.createElement("div");
      d.className = "item" + (p.id === S.selectedId ? " sel" : "");
      d.setAttribute("role", "option");
      d.title = p.description;
      d.innerHTML = `<span class="star"></span><span class="nm"></span><span class="tag"></span>`;
      d.querySelector(".star").textContent = favs.has(p.id) ? "★" : "";
      d.querySelector(".nm").textContent = p.name;
      d.querySelector(".tag").textContent = [isVerified(p) ? "✓" : "", p.domain === "spectral" ? "spec" : "", p.deterministic ? "" : "rnd"].filter(Boolean).join(" ");
      d.onclick = () => {
        selectProcessor(p.id);
        // Clicking a processor sets the current stage's processor.
        const cur = S.chain[S.stage];
        if (!cur || cur.processorId !== p.id) {
          S.chain[S.stage] = { processorId: p.id, values: defaults(p) };
          markDirty();
          renderChain();
          renderParams();
        }
      };
      d.ondblclick = () => addStage(p.id);
      list.appendChild(d);
    }
  }
}

function selectProcessor(id) {
  S.selectedId = id;
  const p = S.processors.get(id);
  $("procName").textContent = p.name;
  $("procDesc").textContent = p.description + (p.input.channels === "mono" ? " (CDP processes mono only; channels are processed separately.)" : "");
  $("docs").href = p.docs;
  const badges = $("procBadges");
  badges.textContent = "";
  const badge = (text, cls, title) => {
    const b = document.createElement("span");
    b.className = "badge " + (cls || "");
    b.textContent = text;
    if (title) b.title = title;
    badges.appendChild(b);
  };
  if (isVerified(p)) badge("verified", "ok", "Checked against direct CDP command-line runs by automated tests.");
  else badge("smoke-tested", "warn", "Imported automatically: CDP accepted its default values on test audio. Some parameter combinations may fail; CDP's error is shown if so.");
  if (p.domain === "spectral") badge("spectral", "", "Runs on a phase-vocoder analysis (pvoc anal → process → pvoc synth).");
  if (p.input.channels === "mono" && !p.output.channels) badge("per channel", "", "CDP processes mono only; stereo clips are processed one channel at a time.");
  if (p.output.channels === 2) badge("mono → stereo", "", "Stereo clips are mixed to mono first (CDP housekeep chans 4).");
  if (p.input.channels === "stereo") badge("stereo only", "", "Mono clips are made stereo first (CDP housekeep chans 5).");
  if (p.output.length === "variable") badge("length changes");
  if (!p.deterministic) badge("random", "", "Each run gives a different result.");
  $("usage").textContent = p.usage || "";
  $("usageBox").hidden = !p.usage;
  $("fav").textContent = S.settings.favorites.includes(id) ? "★" : "☆";
  $("fav").classList.toggle("on", S.settings.favorites.includes(id));
  renderList();
}

// ------------------------------------------------------------------ chain
function renderChain() {
  const el = $("chain");
  el.textContent = "";
  S.chain.forEach((st, i) => {
    const p = S.processors.get(st.processorId);
    const box = document.createElement("div");
    box.className = "stage" + (i === S.stage ? " sel" : "");
    const left = btn("◀", "Move earlier", () => move(i, -1), i === 0);
    const name = document.createElement("span");
    name.textContent = `${i + 1}. ${p.name}`;
    name.onclick = () => {
      S.stage = i;
      selectProcessor(st.processorId);
      renderChain();
      renderParams();
    };
    const right = btn("▶", "Move later", () => move(i, 1), i === S.chain.length - 1);
    const del = btn("×", "Remove stage", () => {
      S.chain.splice(i, 1);
      S.stage = Math.max(0, Math.min(S.stage, S.chain.length - 1));
      markDirty();
      renderChain();
      renderParams();
    }, S.chain.length === 1);
    box.append(left, name, right, del);
    el.appendChild(box);
  });
}
function btn(label, title, fn, disabled) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.title = title;
  b.disabled = !!disabled;
  b.onclick = fn;
  return b;
}
function move(i, d) {
  const j = i + d;
  [S.chain[i], S.chain[j]] = [S.chain[j], S.chain[i]];
  S.stage = j;
  markDirty();
  renderChain();
}
function addStage(id) {
  if (S.chain.length >= 16) return;
  const p = S.processors.get(id || S.selectedId);
  if (!p) return;
  S.chain.push({ processorId: p.id, values: defaults(p) });
  S.stage = S.chain.length - 1;
  markDirty();
  renderChain();
  renderParams();
}

// ------------------------------------------------------------------ params
function defaults(p) {
  return Object.fromEntries(p.params.map((x) => [x.id, x.default]));
}
const toSlider = (prm, v) => {
  const lo = prm.displayMin ?? prm.min ?? 0;
  const hi = prm.displayMax ?? prm.max ?? 1;
  if (prm.scale === "log" && lo > 0) return (Math.log(v / lo) / Math.log(hi / lo)) * 1000;
  return ((v - lo) / (hi - lo)) * 1000;
};
const fromSlider = (prm, s) => {
  const lo = prm.displayMin ?? prm.min ?? 0;
  const hi = prm.displayMax ?? prm.max ?? 1;
  let v = prm.scale === "log" && lo > 0 ? lo * Math.pow(hi / lo, s / 1000) : lo + (s / 1000) * (hi - lo);
  if (prm.type === "int") v = Math.round(v);
  else v = Math.round(v * 1000) / 1000;
  return v;
};

function renderParams() {
  const form = $("params");
  form.textContent = "";
  const st = S.chain[S.stage];
  if (!st) return;
  const p = S.processors.get(st.processorId);
  if (!p.params.length) {
    form.innerHTML = `<span class="dim" style="grid-column: 1 / -1">This processor has no parameters.</span>`;
    return;
  }
  for (const prm of p.params) {
    const v = st.values[prm.id] ?? prm.default;
    const label = document.createElement("label");
    label.textContent = prm.label;
    label.title = prm.description;
    const unit = document.createElement("span");
    unit.className = "unit";
    unit.textContent = prm.unit || "";
    const showHelp = () => ($("help").textContent = `${prm.label}: ${prm.description}${prm.min !== undefined ? `  Range ${prm.min}…${prm.max}${prm.maxFrom ? " (depends on the audio)" : ""}${prm.unit ? " " + prm.unit : ""}.` : ""}`);
    if (prm.type === "bool") {
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = v === true;
      cb.onchange = () => setValue(prm, cb.checked);
      cb.onfocus = showHelp;
      cb.id = label.htmlFor = `p_${prm.id}`;
      form.append(label, cb, document.createElement("span"), unit);
      continue;
    }
    if (prm.type === "enum") {
      const sel = document.createElement("select");
      for (const o of prm.options) sel.add(new Option(o.label, o.value, false, o.value === v));
      sel.onchange = () => setValue(prm, sel.value);
      sel.onfocus = showHelp;
      sel.id = label.htmlFor = `p_${prm.id}`;
      form.append(label, sel, document.createElement("span"), unit);
      continue;
    }
    const isEnv = typeof v === "object" && v !== null;
    const range = document.createElement("input");
    range.type = "range";
    range.min = "0";
    range.max = "1000";
    range.step = "1";
    const num = document.createElement("input");
    num.type = "number";
    num.step = prm.type === "int" ? "1" : "any";
    if (prm.min !== undefined) num.min = String(prm.min);
    if (prm.max !== undefined) num.max = String(prm.max);
    const sync = (val) => {
      range.value = String(toSlider(prm, val));
      num.value = String(val);
      num.classList.toggle("invalid", !valid(prm, val));
    };
    range.oninput = () => {
      const val = fromSlider(prm, Number(range.value));
      sync(val);
      setValue(prm, val, true);
    };
    num.onchange = () => {
      const val = Number(num.value);
      sync(val);
      setValue(prm, val, true);
    };
    range.onfocus = num.onfocus = showHelp;
    range.disabled = num.disabled = isEnv;
    num.id = label.htmlFor = `p_${prm.id}`;
    range.setAttribute("aria-label", prm.label);
    if (!isEnv) sync(v);
    form.append(label, range, num, unit);
    if (prm.timeVarying) {
      const envToggle = document.createElement("label");
      envToggle.className = "dim";
      envToggle.style.gridColumn = "1";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = isEnv;
      envToggle.append(cb, " envelope");
      const envBox = document.createElement("div");
      envBox.className = "env";
      const ta = document.createElement("textarea");
      ta.placeholder = "time(s) value — one pair per line, starting at time 0";
      ta.hidden = !isEnv;
      ta.value = isEnv ? v.points.map((pt) => pt.join(" ")).join("\n") : `0 ${prm.default}\n${(BOOT.input.durationSec).toFixed(2)} ${prm.default}`;
      const parseEnv = () => {
        const pts = ta.value.split(/\n+/).map((l) => l.trim()).filter(Boolean).map((l) => l.split(/[\s,]+/).map(Number));
        const ok = pts.length > 0 && pts.every((pt, i) => pt.length === 2 && pt.every(Number.isFinite) && (i === 0 ? pt[0] === 0 : pt[0] > pts[i - 1][0]) && valid(prm, pt[1]));
        ta.classList.toggle("invalid", !ok);
        if (ok) setValue(prm, { points: pts }, true);
      };
      cb.onchange = () => {
        ta.hidden = !cb.checked;
        range.disabled = num.disabled = cb.checked;
        if (cb.checked) parseEnv();
        else setValue(prm, Number(num.value) || prm.default, true);
      };
      ta.oninput = parseEnv;
      ta.onfocus = showHelp;
      envBox.appendChild(ta);
      form.append(envToggle, envBox);
    }
  }
}

function valid(prm, v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return false;
  if (prm.type === "int" && !Number.isInteger(v)) return false;
  let max = prm.max;
  if (prm.maxFrom === "nyquist") max = BOOT.input.sampleRate / 2;
  if (prm.maxFrom === "durationSec") max = BOOT.input.durationSec;
  if (prm.min !== undefined && v < prm.min) return false;
  if (max !== undefined && v > max) return false;
  return true;
}

function setValue(prm, v, noRender) {
  S.chain[S.stage].values[prm.id] = v;
  markDirty();
  if (!noRender) renderParams();
}

function markDirty() {
  S.dirty = true;
  $("apply").disabled = true;
  $("outLabel").textContent = S.job && S.job.state === "done" ? "Processed (out of date — preview again)" : "Processed";
}

// ------------------------------------------------------------------ randomize (reproducible)
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomize() {
  const seed = Number($("seed").value) >>> 0;
  const rnd = mulberry32(seed);
  const st = S.chain[S.stage];
  const p = S.processors.get(st.processorId);
  for (const prm of p.params) {
    if (prm.type === "bool") st.values[prm.id] = rnd() < 0.5;
    else if (prm.type === "enum") st.values[prm.id] = prm.options[Math.floor(rnd() * prm.options.length)].value;
    else if (prm.type === "int" || prm.type === "float") st.values[prm.id] = fromSlider(prm, Math.floor(rnd() * 1001));
  }
  // Advance the seed so repeated clicks explore; the used seed stays reproducible via history.
  $("seed").value = String((seed + 1) >>> 0);
  markDirty();
  renderParams();
}

// ------------------------------------------------------------------ jobs
async function preview() {
  stopAudio();
  try {
    S.job = await api("/api/jobs", { method: "POST", body: JSON.stringify({ chain: S.chain }) });
  } catch (e) {
    setNote(e.message, "err");
    return;
  }
  S.dirty = false;
  showProgress(true);
  clearInterval(S.pollTimer);
  S.pollTimer = setInterval(poll, 150);
}

async function poll() {
  if (!S.job) return;
  const j = await api(`/api/jobs/${S.job.id}`).catch(() => null);
  if (!j) return;
  S.job = j;
  $("bar").style.setProperty("--p", `${Math.round(j.fraction * 100)}%`);
  $("progressText").textContent = j.message;
  if (j.state === "running") return;
  clearInterval(S.pollTimer);
  showProgress(false);
  if (j.state === "done") {
    $("outLabel").textContent = `Processed · ${j.output.durationSec.toFixed(2)} s${j.output.peak > 1 ? ` · peak ${(20 * Math.log10(j.output.peak)).toFixed(1)} dBFS (over 0 dB, float)` : ""}`;
    drawPeaks($("waveOut"), await api(`/api/jobs/${j.id}/peaks`), "#5ec2d6");
    $("playProc").disabled = false;
    await checkPlacement();
    playJob();
  } else if (j.state === "error") {
    setNote(j.error, "err");
    clearCanvas($("waveOut"));
  } else {
    setNote("Cancelled.", "ok");
  }
}

function showProgress(on) {
  $("progress").hidden = !on;
  $("preview").disabled = on;
}

async function checkPlacement() {
  if (!S.job || S.job.state !== "done" || S.dirty) {
    $("apply").disabled = true;
    return;
  }
  const mode = $("placement").value;
  try {
    const plan = await api(`/api/jobs/${S.job.id}/placement?mode=${encodeURIComponent(mode)}`);
    $("apply").disabled = !plan.ok;
    setNote(plan.ok ? (mode === "export" ? "The file is copied into the project; the arrangement is not changed." : "") : plan.reason, plan.ok ? "ok" : "warn");
  } catch (e) {
    $("apply").disabled = true;
    setNote(e.message, "err");
  }
}

function setNote(text, kind) {
  const n = $("placementNote");
  n.textContent = text || "";
  n.title = text || "";
  n.className = "note " + (kind || "");
}

// ------------------------------------------------------------------ audio
function playUrl(url) {
  const a = $("audio");
  a.src = url;
  a.play().catch((e) => {
    log("warn", "playback failed", String(e));
    setNote("Playback failed: " + String(e), "err");
  });
}
function playJob() {
  if (S.job && S.job.state === "done") playUrl(`/api/jobs/${S.job.id}/output.wav?t=${TOKEN}`);
}
/** Plays the processed result if there is an up-to-date one, otherwise the original. */
function togglePlay() {
  const a = $("audio");
  if (!a.paused) return stopAudio();
  if (S.job && S.job.state === "done") playJob();
  else playUrl(`/api/input.wav?t=${TOKEN}`);
}
function stopAudio() {
  const a = $("audio");
  a.pause();
  a.removeAttribute("src");
  a.load();
}

function clearCanvas(c) {
  const g = c.getContext("2d");
  g.clearRect(0, 0, c.width, c.height);
}
function drawPeaks(c, peaks, color) {
  const dpr = window.devicePixelRatio || 1;
  c.width = c.clientWidth * dpr;
  c.height = c.clientHeight * dpr;
  const g = c.getContext("2d");
  g.clearRect(0, 0, c.width, c.height);
  if (!peaks || !peaks.max.length) return;
  const mid = c.height / 2;
  g.fillStyle = color;
  const n = peaks.max.length;
  const w = c.width / n;
  for (let i = 0; i < n; i++) {
    const top = mid - Math.min(1, peaks.max[i]) * mid;
    const bot = mid - Math.max(-1, peaks.min[i]) * mid;
    g.fillRect(i * w, top, Math.max(1, w), Math.max(1, bot - top));
  }
  g.fillStyle = "#404040";
  g.fillRect(0, mid, c.width, 1);
}

// ------------------------------------------------------------------ presets/settings
function renderPresets() {
  const sel = $("presetSelect");
  sel.length = 1;
  S.settings.presets.forEach((p, i) => sel.add(new Option(p.name, String(i))));
}
async function saveSettings(patch) {
  try {
    S.settings = await api("/api/settings", { method: "POST", body: JSON.stringify(patch) });
  } catch (e) {
    log("warn", "settings save failed", e.message);
  }
}

// ------------------------------------------------------------------ wiring
function wire() {
  $("verifiedOnly").onchange = (e) => {
    S.verifiedOnly = e.target.checked;
    renderList();
  };
  $("search").oninput = (e) => {
    S.query = e.target.value;
    renderList();
  };
  $("addStage").onclick = () => addStage();
  $("fav").onclick = async () => {
    const id = S.selectedId;
    const favs = new Set(S.settings.favorites);
    favs.has(id) ? favs.delete(id) : favs.add(id);
    await saveSettings({ favorites: [...favs] });
    selectProcessor(id);
  };
  $("preview").onclick = preview;
  $("cancelJob").onclick = () => S.job && api(`/api/jobs/${S.job.id}/cancel`, { method: "POST" }).catch(() => {});
  $("playOrig").onclick = () => playUrl(`/api/input.wav?t=${TOKEN}`);
  $("playProc").onclick = playJob;
  $("stop").onclick = stopAudio;
  $("randomize").onclick = randomize;
  $("reset").onclick = () => {
    const st = S.chain[S.stage];
    st.values = defaults(S.processors.get(st.processorId));
    markDirty();
    renderParams();
  };
  $("placement").onchange = async () => {
    await saveSettings({ lastPlacement: $("placement").value });
    checkPlacement();
  };
  $("savePreset").onclick = async () => {
    const name = $("presetName").value.trim();
    if (!name) return;
    const presets = [...S.settings.presets.filter((p) => p.name !== name), { name, chain: JSON.parse(JSON.stringify(S.chain)) }];
    await saveSettings({ presets });
    $("presetName").value = "";
    renderPresets();
  };
  $("presetSelect").onchange = () => {
    const p = S.settings.presets[Number($("presetSelect").value)];
    if (!p) return;
    const chain = p.chain.filter((st) => S.processors.has(st.processorId));
    if (!chain.length) return;
    S.chain = JSON.parse(JSON.stringify(chain));
    S.stage = 0;
    selectProcessor(S.chain[0].processorId);
    markDirty();
    renderChain();
    renderParams();
    $("presetSelect").value = "";
  };
  $("close").onclick = () => closeAndSend("");
  $("apply").onclick = () => {
    if (!S.job || S.job.state !== "done" || S.dirty) return;
    closeAndSend(JSON.stringify({ action: "apply", jobId: S.job.id, placement: $("placement").value }));
  };
  // Space = play/stop, like Live. It is only left alone while typing text.
  // Sliders, checkboxes, dropdowns and buttons don't keep it (a focused button
  // would otherwise be "clicked" by space, e.g. re-running Preview).
  const typing = (el) =>
    el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && /^(text|search|number)$/.test(el.type)));
  const isSpace = (e) => e.key === " " || e.code === "Space" || e.key === "Spacebar";
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") return closeAndSend("");
      if (!isSpace(e) || typing(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
      togglePlay();
    },
    true,
  );
  window.addEventListener("keyup", (e) => {
    if (isSpace(e) && !typing(document.activeElement)) e.preventDefault();
  }, true);
}
