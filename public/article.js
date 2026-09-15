// Article Shot: drives /api/article/* (server/articleshot.py). One session per loaded URL; every
// control change re-applies the recipe on the still-open page and re-shoots the viewport.
const $ = (id) => document.getElementById(id);
const OUT_W = 1080, OUT_H = 1920;

let session = null;   // {id, rules, images, hero, pageHeight, title, width, height}
let shotSeq = 0;

function setStatus(msg, error = false) {
  $("status").textContent = msg;
  $("status").className = error ? "error" : "";
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) throw new Error((await res.text()).replace(/<[^>]+>/g, "").trim().slice(0, 200) || res.statusText);
  return res;
}

async function load() {
  const url = $("url").value.trim();
  const width = Math.max(320, Math.min(800, parseInt($("vw").value, 10) || 432));
  const dpr = OUT_W / width;
  if (session) api(`/api/article/${session.id}`, { method: "DELETE" }).catch(() => {});
  session = null;
  $("panel").hidden = true;
  $("preview").removeAttribute("src");
  $("empty").hidden = false;
  $("loadBtn").disabled = true;
  setStatus("Loading page…");
  try {
    const res = await api("/api/article/open", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, width, height: Math.round(OUT_H / dpr), dpr }),
    });
    const info = await res.json();
    session = { id: info.session, ...info };
    $("recipeName").textContent = `· ${info.recipe}`;
    $("offset").value = 0; $("offsetRange").value = 0;
    $("offsetRange").max = Math.max(0, info.pageHeight - session.height);
    renderRules(); renderImages();
    $("panel").hidden = false;
    $("empty").hidden = true;
    history.replaceState(null, "", "?url=" + encodeURIComponent(url));
    await shoot();
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    $("loadBtn").disabled = false;
  }
}

function renderRules() {
  const box = $("rules");
  box.innerHTML = "";
  for (const r of session.rules) {
    const label = document.createElement("label");
    label.className = "rule";
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.checked = r.enabled;
    cb.addEventListener("change", () => { r.enabled = cb.checked; update({ enabled: session.rules.filter(x => x.enabled).map(x => x.id) }); });
    label.append(cb, document.createTextNode(r.label));
    box.append(label);
  }
}

function renderImages() {
  const box = $("images");
  box.innerHTML = "";
  const none = document.createElement("figure");
  none.className = "none" + (session.hero === null ? " selected" : "");
  none.textContent = "as published";
  none.addEventListener("click", () => update({ hero: -1 }));
  box.append(none);
  for (const im of session.images) {
    const fig = document.createElement("figure");
    fig.className = im.i === session.hero ? "selected" : "";
    fig.title = im.caption || im.alt;
    const img = document.createElement("img");
    img.src = im.src; img.alt = im.alt;
    const cap = document.createElement("figcaption");
    cap.textContent = im.caption || im.alt || `image ${im.i + 1}`;
    fig.append(img, cap);
    fig.addEventListener("click", () => update({ hero: im.i }));
    box.append(fig);
  }
  if (!session.images.length) box.append(Object.assign(document.createElement("p"), { className: "hint", textContent: "No body images found." }));
}

async function update(patch) {
  if (!session) return;
  setStatus("Applying…");
  try {
    const res = await api(`/api/article/${session.id}/update`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
    });
    const info = await res.json();
    Object.assign(session, info);
    $("offsetRange").max = Math.max(0, info.pageHeight - session.height);
    $("recipeName").textContent = `· ${info.recipe}`;
    renderRules(); renderImages();
    await shoot();
  } catch (e) {
    setStatus(e.message, true);
    if (/expired/.test(e.message)) load();
  }
}

async function shoot() {
  if (!session) return;
  const seq = ++shotSeq;
  const offset = parseInt($("offset").value, 10) || 0;
  $("preview").classList.add("busy");
  setStatus("Shooting…");
  try {
    const res = await api(`/api/article/${session.id}/shot.png?offset=${offset}&t=${Date.now()}`);
    if (seq !== shotSeq) return; // a newer shot is on its way
    const blob = await res.blob();
    const old = $("preview").src;
    $("preview").src = URL.createObjectURL(blob);
    if (old) URL.revokeObjectURL(old);
    setStatus(`${OUT_W}×${OUT_H} · ${session.title.replace(/\s*\|.*$/, "")}`);
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    if (seq === shotSeq) $("preview").classList.remove("busy");
  }
}

async function save() {
  if (!session) return;
  const offset = parseInt($("offset").value, 10) || 0;
  const title = session.title.replace(/\s*\|.*$/, "");
  setStatus("Saving…");
  try {
    const res = await api(`/api/article/${session.id}/shot.png?offset=${offset}&save=1&title=${encodeURIComponent(title)}`);
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) + ".png";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    setStatus("Saved to projects/article-shots/ and downloaded");
  } catch (e) {
    setStatus(e.message, true);
  }
}

// ---- wiring
$("urlForm").addEventListener("submit", (e) => { e.preventDefault(); load(); });
$("reloadBtn").addEventListener("click", load);
$("reapplyBtn").addEventListener("click", () => update({}));
$("saveBtn").addEventListener("click", save);

let offsetTimer = null;
const scheduleShot = () => { clearTimeout(offsetTimer); offsetTimer = setTimeout(shoot, 200); };
$("offsetRange").addEventListener("input", () => { $("offset").value = $("offsetRange").value; scheduleShot(); });
$("offset").addEventListener("input", () => { $("offsetRange").value = $("offset").value; scheduleShot(); });

window.addEventListener("beforeunload", () => {
  if (session) navigator.sendBeacon?.(`/api/article/${session.id}`, new Blob([], { type: "text/plain" }));
});

const initial = new URLSearchParams(location.search).get("url");
if (initial) { $("url").value = initial; load(); }
