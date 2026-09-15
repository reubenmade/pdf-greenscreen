// PDF Greenscreen editor -- arrangement canvas.
//
// The Python service (server/) slices each page into paint *units* (one per fill,
// image or text run) and proposes a tree that groups them into visual objects.
// Here an *element* is an editable set of units. The canvas asks the service to
// render each element's unit set on transparency; regrouping is just moving units
// between sets and re-rendering, so nothing is ever cropped or hole-punched.

const BASE_SCALE = 2; // minimum rendered px per PDF point at 1:1 on stage

const FRAME_PRESETS = {
  "1080x1920": { w: 1080, h: 1920, label: "1080 × 1920 (Vertical 9:16)" },
  "1920x1080": { w: 1920, h: 1080, label: "1920 × 1080 (Horizontal 16:9)" },
};

// ---------- app state ----------
const state = {
  docId: null,
  docName: "",
  project: null, // { id, name, pdfName, screens: [...], nextScreenNo }
  activeScreenId: null, // screen receiving steps; null = fresh, unsaved layout
  pageData: new Map(), // page number -> { units, tree, page } (analysis cache)
  pageNum: 1,
  numPages: 1,
  units: new Map(), // unit id -> unit (page-space geometry, y-down points)
  tree: [],
  elements: [],
  selectedIds: new Set(),
  uiScale: 1,
  nextZ: 1,
  fullPageEl: null,
  hoverId: null,
  // Export size in pixels...
  outputW: FRAME_PRESETS["1080x1920"].w,
  outputH: FRAME_PRESETS["1080x1920"].h,
  // ...and the region of the stage (in stage px = PDF points) that gets scaled
  // into it. The stage is exactly the page; the frame is cropped within it.
  frame: { x: 0, y: 0, w: 607.5, h: 1080 },
  pageW: 1920,
  pageH: 1080,
  selectMode: "touch",
};

function exportScale() {
  return state.outputW / state.frame.w;
}

// ---------- DOM refs ----------
const $ = (id) => document.getElementById(id);
const pdfInput = $("pdfInput");
const pdfNameEl = $("pdfName");
const pageNav = $("pageNav");
const pageIndicator = $("pageIndicator");
const prevPageBtn = $("prevPage");
const nextPageBtn = $("nextPage");
const includeFullPageChk = $("includeFullPage");
const bgColorInput = $("bgColor");
const resetLayoutBtn = $("resetLayout");
const exportPngBtn = $("exportPng");
const exportAllBtn = $("exportAll");
const saveStateEl = $("saveState");
const recentProjectsEl = $("recentProjects");
const projectListEl = $("projectList");
const screensPanel = $("screensPanel");
const projectTitleEl = $("projectTitle");
const screenListEl = $("screenList");
const stepsPanel = $("stepsPanel");
const stepsTitleEl = $("stepsTitle");
const stepListEl = $("stepList");
const btnNewScreen = $("btnNewScreen");
const btnDupScreen = $("btnDupScreen");
const btnUndo = $("btnUndo");
const btnRedo = $("btnRedo");
const stage = $("stage");
const stageOuter = $("stageOuter");
const stageWrap = $("stageWrap");
const stageStatus = $("stageStatus");
const selectionBox = $("selectionBox");
const layerListEl = $("layerList");
const cropBg = $("cropBg");
const cropFrame = $("cropFrame");
const cropWindowHandle = $("cropWindowHandle");
const cropResizeHandle = $("cropResizeHandle");
const frameSizeSelect = $("frameSize");
const selectModeSelect = $("selectMode");
const groupBox = $("groupBox");
const groupResizeHandle = $("groupResizeHandle");
const unitHighlight = $("unitHighlight");
const btnGroup = $("btnGroup");
const btnUngroup = $("btnUngroup");
const btnFront = $("btnFront");
const btnForward = $("btnForward");
const btnBackward = $("btnBackward");
const btnBack = $("btnBack");
const selectionTitle = $("selectionTitle");
const selectionHint = $("selectionHint");
const memberTree = $("memberTree");
const nearbyBlock = $("nearbyBlock");
const nearbyList = $("nearbyList");

for (const [value, preset] of Object.entries(FRAME_PRESETS)) {
  const opt = document.createElement("option");
  opt.value = value;
  opt.textContent = preset.label;
  frameSizeSelect.appendChild(opt);
}
frameSizeSelect.value = `${state.outputW}x${state.outputH}`;

function updateFrameLabels() {
  const pct = Math.round((state.frame.h / state.pageH) * 100);
  cropWindowHandle.textContent = `Export frame ${state.outputW}×${state.outputH} · ${pct}% of page height — drag to move`;
  exportPngBtn.title = `Export the frame as a ${state.outputW}×${state.outputH} PNG`;
}

function applyStageSize() {
  stage.style.width = `${state.pageW}px`;
  stage.style.height = `${state.pageH}px`;
  fitStage();
}

// Start the frame at full page height (the whole page fits in it top to
// bottom), cropped to the export aspect and centred horizontally.
function resetFrame() {
  const aspect = state.outputW / state.outputH;
  let h = state.pageH;
  let w = h * aspect;
  if (w > state.pageW) {
    w = state.pageW;
    h = w / aspect;
  }
  state.frame = { x: (state.pageW - w) / 2, y: (state.pageH - h) / 2, w, h };
  applyFrameStyle();
}

function applyFrameStyle() {
  const f = state.frame;
  for (const node of [cropBg, cropFrame]) {
    node.style.left = `${f.x}px`;
    node.style.top = `${f.y}px`;
    node.style.width = `${f.w}px`;
    node.style.height = `${f.h}px`;
  }
  updateFrameLabels();
}

frameSizeSelect.addEventListener("change", () => {
  const preset = FRAME_PRESETS[frameSizeSelect.value];
  state.outputW = preset.w;
  state.outputH = preset.h;
  // Keep the frame's height, swap its aspect.
  const f = state.frame;
  const cx = f.x + f.w / 2;
  f.w = f.h * (state.outputW / state.outputH);
  f.x = cx - f.w / 2;
  applyFrameStyle();
  rerenderForExport();
  commit(`Frame ${state.outputW}×${state.outputH}`);
});

selectModeSelect.addEventListener("change", () => {
  state.selectMode = selectModeSelect.value;
  try {
    localStorage.setItem("pdfgs.selectMode", state.selectMode);
  } catch (_) {}
});
try {
  const saved = localStorage.getItem("pdfgs.selectMode");
  if (saved === "touch" || saved === "enclose") {
    state.selectMode = saved;
    selectModeSelect.value = saved;
  }
} catch (_) {}

cropBg.style.background = bgColorInput.value;
applyStageSize();
resetFrame();

// ---------- service calls ----------
async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res;
}

// Rendered bitmaps are cached per (page, unit set, scale) so stepping through
// history or switching screens doesn't refetch what's already been drawn.
const renderCache = new Map();

function fetchRender(unitIds, scale) {
  const units = unitIds === "all" ? "all" : [...unitIds].sort((a, b) => a - b).join(",");
  const key = `${state.docId}|${state.pageNum}|${units}|${scale}`;
  if (!renderCache.has(key)) {
    const p = (async () => {
      const res = await api(`/api/doc/${state.docId}/page/${state.pageNum - 1}/render.png?units=${units}&scale=${scale}`);
      const bbox = res.headers.get("X-BBox").split(",").map(Number);
      const blob = await res.blob();
      const img = await createImageBitmap(blob);
      return { img, bbox: { x0: bbox[0], y0: bbox[1], x1: bbox[2], y1: bbox[3] }, url: URL.createObjectURL(blob) };
    })();
    p.catch(() => renderCache.delete(key));
    renderCache.set(key, p);
  }
  return renderCache.get(key);
}

// ---------- PDF loading ----------
pdfInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  pdfInput.value = "";
  if (!file) return;
  stageStatus.textContent = "Creating project...";
  try {
    await flushSave();
    const res = await api("/api/projects", { method: "POST", body: await file.arrayBuffer(), headers: { "X-Filename": file.name, "Content-Type": "application/pdf" } });
    await openProject(await res.json());
  } catch (err) {
    stageStatus.textContent = `Could not open PDF: ${err.message}. Is the Python server running (npm start)?`;
  }
});

async function openProject(info) {
  state.project = info.project;
  state.docId = info.docId;
  state.docName = info.project.pdfName;
  state.numPages = info.pages.length;
  state.pageData.clear();
  state.activeScreenId = null;
  pdfNameEl.textContent = info.project.name;
  pageNav.hidden = false;
  recentProjectsEl.hidden = true;
  screensPanel.hidden = false;
  projectTitleEl.textContent = info.project.name;
  const screens = state.project.screens;
  if (screens.length) {
    const last = [...screens].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    await loadPage(last.page, last.id);
  } else {
    await loadPage(1);
  }
}

async function loadRecentProjects() {
  try {
    const res = await api("/api/projects");
    const { projects } = await res.json();
    projectListEl.innerHTML = "";
    if (!projects.length) {
      const p = document.createElement("p");
      p.className = "hint";
      p.textContent = "No projects yet.";
      projectListEl.appendChild(p);
    }
    for (const pr of projects) {
      const row = document.createElement("div");
      row.className = "project-row";
      const meta = document.createElement("div");
      meta.className = "meta";
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = pr.name;
      const sub = document.createElement("div");
      sub.className = "sub";
      sub.textContent = `${pr.screenCount} screen${pr.screenCount === 1 ? "" : "s"} · ${new Date((pr.updatedAt || pr.createdAt) * 1000).toLocaleString()}`;
      meta.append(name, sub);
      const del = document.createElement("button");
      del.className = "del";
      del.textContent = "×";
      del.title = "Delete project";
      del.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete project "${pr.name}" and all its screens?`)) return;
        await api(`/api/projects/${pr.id}`, { method: "DELETE" });
        loadRecentProjects();
      });
      row.append(meta, del);
      row.addEventListener("click", async () => {
        stageStatus.textContent = "Opening project...";
        const r = await api(`/api/projects/${pr.id}`);
        await openProject(await r.json());
      });
      projectListEl.appendChild(row);
    }
  } catch (err) {
    projectListEl.textContent = `Server not reachable: ${err.message}`;
  }
}
loadRecentProjects();

prevPageBtn.addEventListener("click", () => {
  if (state.pageNum > 1) confirmSwitchPage(state.pageNum - 1);
});
nextPageBtn.addEventListener("click", () => {
  if (state.pageNum < state.numPages) confirmSwitchPage(state.pageNum + 1);
});

// Every tweak is already committed to a screen, so switching pages loses nothing.
function confirmSwitchPage(newPageNum) {
  loadPage(newPageNum);
}

includeFullPageChk.addEventListener("change", () => {
  if (!state.docId) return;
  if (includeFullPageChk.checked) addFullPageLayer();
  else removeFullPageLayer();
  renderLayerList();
  commit(includeFullPageChk.checked ? "Add full page layer" : "Remove full page layer");
});

bgColorInput.addEventListener("input", () => {
  cropBg.style.background = bgColorInput.value;
});
bgColorInput.addEventListener("change", () => commit(`Background ${bgColorInput.value}`));

cropWindowHandle.addEventListener("pointerdown", (evt) => {
  evt.stopPropagation();
  const start = stagePoint(evt);
  const f0 = { ...state.frame };
  cropWindowHandle.setPointerCapture(evt.pointerId);
  function onMove(mv) {
    const p = stagePoint(mv);
    state.frame.x = f0.x + (p.x - start.x);
    state.frame.y = f0.y + (p.y - start.y);
    applyFrameStyle();
  }
  function onUp() {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    if (state.frame.x !== f0.x || state.frame.y !== f0.y) commit("Move frame");
  }
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
});

// Scale the frame (aspect locked) from its bottom-right corner.
cropResizeHandle.addEventListener("pointerdown", (evt) => {
  evt.stopPropagation();
  const start = stagePoint(evt);
  const f0 = { ...state.frame };
  const aspect = state.outputW / state.outputH;
  cropResizeHandle.setPointerCapture(evt.pointerId);
  function onMove(mv) {
    const p = stagePoint(mv);
    const h = Math.max(40, f0.h + (p.y - start.y));
    state.frame.h = h;
    state.frame.w = h * aspect;
    applyFrameStyle();
  }
  function onUp() {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    rerenderForExport();
    if (state.frame.h !== f0.h) commit("Scale frame");
  }
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
});

// A smaller frame means more export pixels per stage px; bump resolution to match.
function rerenderForExport() {
  state.elements.forEach((el) => renderElement(el));
}

let loadSeq = 0;
async function pageAnalysis(pageNum) {
  if (!state.pageData.has(pageNum)) {
    const res = await api(`/api/doc/${state.docId}/page/${pageNum - 1}/analysis`);
    state.pageData.set(pageNum, await res.json());
  }
  return state.pageData.get(pageNum);
}

// Show a page. With `screenId`, open that screen at its current step; without
// it, open the page's most recently edited screen, or a fresh layout if it
// has none yet (a screen gets created on the first tweak).
async function loadPage(pageNum, screenId = null) {
  const seq = ++loadSeq; // a newer load supersedes this one at every await
  state.pageNum = pageNum;
  pageIndicator.textContent = `Page ${pageNum} / ${state.numPages}`;
  prevPageBtn.disabled = pageNum <= 1;
  nextPageBtn.disabled = pageNum >= state.numPages;
  stageStatus.textContent = "Analysing page...";
  clearElements();

  const data = await pageAnalysis(pageNum);
  if (seq !== loadSeq) return;
  state.units = new Map(data.units.map((u) => [u.id, u]));
  state.tree = data.tree;
  state.pageW = data.page.width;
  state.pageH = data.page.height;
  applyStageSize();

  let screen = null;
  if (screenId) screen = screenById(screenId);
  else if (state.project) {
    const mine = state.project.screens.filter((sc) => sc.page === pageNum);
    if (mine.length) screen = mine.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }
  state.activeScreenId = screen ? screen.id : null;

  if (screen) {
    await applySnapshot(screen.steps[screen.cursor].snap, seq);
  } else {
    await freshLayout(seq);
  }
  if (seq !== loadSeq) return;
  renderProjectPanel();
  stageStatus.textContent = `Page ${pageNum}: ${state.elements.length} objects. Click to select, drag to move.`;
}

// The page's proposed objects at 1:1, frame at page height, nothing tweaked.
async function freshLayout(seq) {
  clearElements();
  resetFrame();
  const frame = { ox: 0, oy: 0, sx: 1, sy: 1 };
  state.nextZ = 1;
  const created = state.tree.map((node) => createElement(node, frame, state.nextZ++));
  stageStatus.textContent = `Rendering ${created.length} elements...`;
  await Promise.all(created.map((el) => renderElement(el)));
  if (seq !== undefined && seq !== loadSeq) return;
  if (includeFullPageChk.checked) addFullPageLayer();
  refreshSelectionUI();
}

// ---------- tree helpers ----------
function leavesOf(node) {
  const out = [];
  (function walk(n) {
    if (n.unit !== null && n.unit !== undefined) out.push(n.unit);
    for (const c of n.children || []) walk(c);
  })(node);
  return out;
}

function cloneNode(node) {
  return JSON.parse(JSON.stringify(node));
}

function removeNode(root, target) {
  // Prune `target` from the tree under `root`. Returns true if removed.
  const kids = root.children || [];
  const i = kids.indexOf(target);
  if (i >= 0) {
    kids.splice(i, 1);
    return true;
  }
  return kids.some((k) => removeNode(k, target));
}

function unitBBoxUnion(unitIds) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const id of unitIds) {
    const u = state.units.get(id);
    if (!u) continue;
    x0 = Math.min(x0, u.bbox[0]);
    y0 = Math.min(y0, u.bbox[1]);
    x1 = Math.max(x1, u.bbox[2]);
    y1 = Math.max(y1, u.bbox[3]);
  }
  return { x0, y0, x1, y1 };
}

// ---------- elements ----------
// An element's placement is a frame mapping page points -> stage px:
//   stage = (ox + px * sx, oy + py * sy)
// The rendered bitmap covers el.bbox (page points), so the element's box on
// stage is derived from the two. Re-rendering only changes bbox; the frame is
// untouched, so regrouping never moves anything.
let elementSeq = 0;

function createElement(node, frame, z, extra = {}) {
  const el = {
    id: `el-${++elementSeq}`,
    kind: "units",
    label: node.label,
    node,
    units: new Set(leavesOf(node)),
    img: null,
    imgUrl: null,
    bbox: null,
    frame: { ...frame },
    orig: { ...frame },
    z,
    visible: true,
    edited: false,
    renderScale: 0,
    renderToken: 0,
    ...extra,
  };
  el.bbox = unitBBoxUnion(el.units);

  const dom = document.createElement("div");
  dom.className = "element";
  const imgEl = document.createElement("img");
  imgEl.draggable = false;
  dom.appendChild(imgEl);
  const handle = document.createElement("div");
  handle.className = "resize-handle";
  handle.hidden = true;
  dom.appendChild(handle);
  stage.appendChild(dom);
  el.dom = dom;
  el.imgEl = imgEl;
  el.handle = handle;
  attachResizeHandlers(el);
  applyElementStyle(el);
  state.elements.push(el);
  return el;
}

function elementRect(el) {
  const b = el.bbox;
  return {
    x: el.frame.ox + b.x0 * el.frame.sx,
    y: el.frame.oy + b.y0 * el.frame.sy,
    w: (b.x1 - b.x0) * el.frame.sx,
    h: (b.y1 - b.y0) * el.frame.sy,
  };
}

function setElementRect(el, x, y, w, h) {
  const b = el.bbox;
  const bw = Math.max(1e-6, b.x1 - b.x0);
  const bh = Math.max(1e-6, b.y1 - b.y0);
  el.frame.sx = w / bw;
  el.frame.sy = h / bh;
  el.frame.ox = x - b.x0 * el.frame.sx;
  el.frame.oy = y - b.y0 * el.frame.sy;
}

function applyElementStyle(el) {
  const r = elementRect(el);
  el.dom.style.left = `${r.x}px`;
  el.dom.style.top = `${r.y}px`;
  el.dom.style.width = `${r.w}px`;
  el.dom.style.height = `${r.h}px`;
  el.dom.style.zIndex = String(el.z);
  el.dom.hidden = !el.visible;
}

function desiredRenderScale(el) {
  // Enough pixels for the export (frame region -> output size) and for the
  // on-screen view, whichever needs more.
  const s = Math.max(el.frame.sx, el.frame.sy) * Math.max(BASE_SCALE, exportScale());
  return Math.min(8, Math.max(1, Math.ceil(s * 2) / 2));
}

async function renderElement(el, force = false) {
  const scale = desiredRenderScale(el);
  if (!force && el.img && Math.abs(scale - el.renderScale) < 0.01) return;
  const token = ++el.renderToken;
  const which = el.kind === "page" ? "all" : el.units;
  if (which !== "all" && which.size === 0) return;
  try {
    const { img, bbox, url } = await fetchRender(which, scale);
    if (token !== el.renderToken) return; // superseded
    el.img = img;
    el.imgUrl = url;
    el.imgEl.src = url;
    el.bbox = bbox;
    el.renderScale = scale;
    applyElementStyle(el);
    refreshThumb(el);
  } catch (err) {
    console.error("render failed", el.label, err);
  }
}

function refreshThumb(el) {
  const thumb = layerListEl.querySelector(`[data-el="${el.id}"] img.thumb`);
  if (thumb) thumb.src = el.imgUrl;
}

function removeElement(el) {
  el.dom.remove();
  state.elements = state.elements.filter((e) => e !== el);
  state.selectedIds.delete(el.id);
  if (state.fullPageEl === el) state.fullPageEl = null;
}

function addFullPageLayer() {
  if (state.fullPageEl) return;
  const el = createElement({ id: "page", unit: null, label: "Full page (background)", cls: "page", children: [] }, { ox: 0, oy: 0, sx: 1, sy: 1 }, 0, { kind: "page" });
  el.bbox = { x0: 0, y0: 0, x1: state.pageW, y1: state.pageH };
  state.fullPageEl = el;
  applyElementStyle(el);
  renderElement(el);
}

function removeFullPageLayer() {
  if (state.fullPageEl) removeElement(state.fullPageEl);
}

function clearElements() {
  [...state.elements].forEach(removeElement);
  state.elements = [];
  state.selectedIds.clear();
  state.fullPageEl = null;
  hideUnitHighlight();
  refreshSelectionUI();
}

function getSelected() {
  return state.elements.filter((el) => state.selectedIds.has(el.id));
}

// ---------- regrouping: split / merge ----------
function elementFor(unitId) {
  return state.elements.find((el) => el.kind === "units" && el.units.has(unitId));
}

async function splitOut(el, node) {
  // `node` (a subtree of el.node) becomes its own element, inheriting el's frame.
  if (node === el.node) return;
  if (!removeNode(el.node, node)) return;
  el.units = new Set(leavesOf(el.node));
  el.edited = true;
  const child = createElement(node, el.frame, state.nextZ++);
  child.edited = true;
  const jobs = [renderElement(child, true)];
  if (el.units.size === 0) removeElement(el);
  else jobs.push(renderElement(el, true));
  await Promise.all(jobs);
  refreshSelectionUI();
  commit(`Split off "${node.label}"`);
}

async function mergeInto(target, unitId) {
  const source = elementFor(unitId);
  if (!source || source === target) return;
  const leaf = findLeaf(source.node, unitId);
  if (!leaf) return;
  removeNode(source.node, leaf) || (source.node = { id: "empty", unit: null, label: "", cls: "group", children: [] });
  source.units.delete(unitId);
  source.edited = true;
  if (target.node.unit !== null && target.node.unit !== undefined) {
    target.node = { id: `g-${target.id}`, unit: null, label: target.label, cls: "group", children: [target.node] };
  }
  target.node.children.push(leaf);
  target.units.add(unitId);
  target.edited = true;
  const jobs = [renderElement(target, true)];
  if (source.units.size === 0) removeElement(source);
  else jobs.push(renderElement(source, true));
  await Promise.all(jobs);
  refreshSelectionUI();
  commit(`Add "${leaf.label}" to "${target.label}"`);
}

function findLeaf(node, unitId) {
  if (node.unit === unitId) return node;
  for (const c of node.children || []) {
    const f = findLeaf(c, unitId);
    if (f) return f;
  }
  return null;
}

async function mergeSelected() {
  const sel = getSelected().filter((e) => e.kind === "units").sort((a, b) => a.z - b.z);
  if (sel.length < 2) return;
  const target = sel[0];
  const node = { id: `g-${target.id}-${Date.now()}`, unit: null, label: target.label, cls: "group", children: [target.node] };
  for (const other of sel.slice(1)) {
    node.children.push(other.node);
    other.units.forEach((u) => target.units.add(u));
    removeElement(other);
  }
  target.node = node;
  target.edited = true;
  target.z = state.nextZ++;
  state.selectedIds = new Set([target.id]);
  await renderElement(target, true);
  refreshSelectionUI();
  commit(`Merge ${sel.length} objects`);
}

async function splitSelected() {
  const sel = getSelected().filter((e) => e.kind === "units" && (e.node.children || []).length > 0);
  if (!sel.length) return;
  const jobs = [];
  const newIds = [];
  for (const el of sel) {
    const kids = [...el.node.children];
    state.selectedIds.delete(el.id);
    for (const kid of kids) {
      const child = createElement(kid, el.frame, state.nextZ++);
      child.edited = true;
      newIds.push(child.id);
      jobs.push(renderElement(child, true));
    }
    removeElement(el);
  }
  newIds.forEach((id) => state.selectedIds.add(id));
  await Promise.all(jobs);
  refreshSelectionUI();
  commit(`Split ${sel.map((e) => `"${e.label}"`).join(", ")}`);
}

btnGroup.addEventListener("click", mergeSelected);
btnUngroup.addEventListener("click", splitSelected);

// ---------- hit testing ----------
function pointInPoly(poly, x, y) {
  // even-odd across all subpaths, so holes (the tag's punch-out) test as outside
  let inside = false;
  for (const sp of poly) {
    for (let i = 0, j = sp.length - 1; i < sp.length; j = i++) {
      const [xi, yi] = sp[i];
      const [xj, yj] = sp[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

const MIN_HIT_SCREEN_PX = 10;

function unitHit(u, px, py) {
  const b = u.bbox;
  // A hairline rule is unclickable at its true thickness; give anything
  // thinner than ~10 screen px a padded box instead of its exact path.
  const minSize = MIN_HIT_SCREEN_PX / state.uiScale;
  const w = b[2] - b[0];
  const h = b[3] - b[1];
  if (w < minSize || h < minSize) {
    const padX = Math.max(0, (minSize - w) / 2);
    const padY = Math.max(0, (minSize - h) / 2);
    return px >= b[0] - padX && px <= b[2] + padX && py >= b[1] - padY && py <= b[3] + padY;
  }
  if (px < b[0] || px > b[2] || py < b[1] || py > b[3]) return false;
  if (u.poly && u.poly.length) return pointInPoly(u.poly, px, py);
  return true;
}

function hitTest(p) {
  const els = state.elements.filter((el) => el.visible && el.kind === "units").sort((a, b) => b.z - a.z);
  for (const el of els) {
    const r = elementRect(el);
    if (p.x < r.x || p.x > r.x + r.w || p.y < r.y || p.y > r.y + r.h) continue;
    const px = (p.x - el.frame.ox) / el.frame.sx;
    const py = (p.y - el.frame.oy) / el.frame.sy;
    const ids = [...el.units].sort((a, b) => b - a); // topmost paint first
    for (const id of ids) {
      const u = state.units.get(id);
      if (u && unitHit(u, px, py)) return { el, unit: u };
    }
  }
  return null;
}

// Element boxes are checked before their units above, so a padded hairline
// whose box is only 1pt tall would be skipped; run a thin-unit pass first.
function hitTestThin(p) {
  const minSize = MIN_HIT_SCREEN_PX / state.uiScale;
  const els = state.elements.filter((el) => el.visible && el.kind === "units").sort((a, b) => b.z - a.z);
  for (const el of els) {
    const px = (p.x - el.frame.ox) / el.frame.sx;
    const py = (p.y - el.frame.oy) / el.frame.sy;
    for (const id of el.units) {
      const u = state.units.get(id);
      if (!u) continue;
      const w = u.bbox[2] - u.bbox[0];
      const h = u.bbox[3] - u.bbox[1];
      if ((w < minSize || h < minSize) && unitHit(u, px, py)) return { el, unit: u };
    }
  }
  return null;
}

// ---------- selection ----------
function selectOnly(id) {
  state.selectedIds.clear();
  if (id) state.selectedIds.add(id);
  refreshSelectionUI();
}

function toggleSelect(id) {
  if (state.selectedIds.has(id)) state.selectedIds.delete(id);
  else state.selectedIds.add(id);
  refreshSelectionUI();
}

function refreshSelectionUI() {
  state.elements.forEach((el) => {
    el.dom.classList.toggle("selected", state.selectedIds.has(el.id));
    el.handle.hidden = !(state.selectedIds.size === 1 && state.selectedIds.has(el.id));
  });
  const sel = getSelected();
  const selCount = sel.length;
  btnGroup.disabled = sel.filter((e) => e.kind === "units").length < 2;
  btnUngroup.disabled = !sel.some((e) => e.kind === "units" && (e.node.children || []).length > 0);
  btnFront.disabled = selCount === 0;
  btnBack.disabled = selCount === 0;
  btnForward.disabled = selCount !== 1;
  btnBackward.disabled = selCount !== 1;
  updateGroupOverlay();
  renderLayerList();
  renderSelectionPanel();
}

// ---------- selection panel: members + nearby ----------
function swatch(u) {
  const s = document.createElement("span");
  s.className = "swatch";
  if (u.cls === "photo") s.classList.add("photo");
  else if (u.color) s.style.background = u.color;
  return s;
}

function memberRow(node, depth, checked, onToggle, ownerLabel, disclosure) {
  const row = document.createElement("label");
  row.className = "member-row";
  row.style.paddingLeft = `${6 + depth * 14}px`;
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = checked;
  cb.addEventListener("change", () => onToggle(cb.checked));
  row.appendChild(cb);
  const u = node.unit !== null && node.unit !== undefined ? state.units.get(node.unit) : null;
  const isGroup = !u;
  if (isGroup && disclosure) {
    const tri = document.createElement("button");
    tri.type = "button";
    tri.className = "disclosure";
    tri.textContent = disclosure.open ? "\u25BE" : "\u25B8";
    tri.title = disclosure.open ? "Collapse" : "Expand";
    tri.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      disclosure.toggle();
    });
    row.appendChild(tri);
  }
  if (u) row.appendChild(swatch(u));
  const text = document.createElement("span");
  text.className = "member-label";
  text.textContent = isGroup ? `${node.label || "Group"} · ${leavesOf(node).length}` : node.label;
  if (isGroup) text.classList.add("group");
  row.appendChild(text);
  if (ownerLabel) {
    const from = document.createElement("span");
    from.className = "member-from";
    from.textContent = ownerLabel;
    row.appendChild(from);
  }
  const ids = u ? [u.id] : leavesOf(node);
  row.addEventListener("pointerenter", () => showUnitHighlight(ids));
  row.addEventListener("pointerleave", hideUnitHighlight);
  return row;
}

function renderSelectionPanel() {
  const sel = getSelected();
  memberTree.innerHTML = "";
  nearbyList.innerHTML = "";
  hideUnitHighlight();
  if (sel.length !== 1 || sel[0].kind !== "units") {
    selectionTitle.hidden = true;
    selectionHint.hidden = false;
    nearbyBlock.hidden = true;
    if (sel.length > 1) selectionHint.textContent = `${sel.length} objects selected. Drag to move them together, or Merge to make them one object.`;
    else selectionHint.textContent = "Click anything on the page. The whole object it belongs to is selected; untick parts you don't want, tick nearby parts you do.";
    return;
  }
  const el = sel[0];
  selectionTitle.hidden = false;
  selectionHint.hidden = true;
  selectionTitle.textContent = el.label;

  const isLeaf = el.node.unit !== null && el.node.unit !== undefined;
  if (!el.expanded) el.expanded = new Set();
  const walk = (node, depth) => {
    const isGroup = (node.children || []).length > 0;
    // Small groups start open; big ones (a table's rows) start collapsed.
    const open = isGroup && (el.expanded.has(node.id) || (leavesOf(node).length <= 6 && !el.expanded.has("!" + node.id)));
    const disclosure = isGroup
      ? {
          open,
          toggle: () => {
            if (open) {
              el.expanded.delete(node.id);
              el.expanded.add("!" + node.id);
            } else {
              el.expanded.add(node.id);
              el.expanded.delete("!" + node.id);
            }
            renderSelectionPanel();
          },
        }
      : null;
    const row = memberRow(node, depth, true, () => splitOut(el, node), null, disclosure);
    if (node === el.node) row.querySelector("input").disabled = true;
    memberTree.appendChild(row);
    if (open) for (const c of node.children || []) walk(c, depth + 1);
  };
  if (isLeaf) walk(el.node, 0);
  else (el.node.children || []).forEach((c) => walk(c, 0));

  // Nearby: units belonging to other objects whose boxes overlap this one on
  // stage -- excluding backgrounds that contain it (page fill, full-bleed photo).
  const r = elementRect(el);
  const candidates = [];
  for (const other of state.elements) {
    if (other === el || other.kind !== "units" || !other.visible) continue;
    for (const id of other.units) {
      const u = state.units.get(id);
      if (!u || u.cls === "page-bg" || u.fullBleed) continue;
      const ux = other.frame.ox + u.bbox[0] * other.frame.sx;
      const uy = other.frame.oy + u.bbox[1] * other.frame.sy;
      const uw = (u.bbox[2] - u.bbox[0]) * other.frame.sx;
      const uh = (u.bbox[3] - u.bbox[1]) * other.frame.sy;
      const overlaps = ux < r.x + r.w && ux + uw > r.x && uy < r.y + r.h && uy + uh > r.y;
      const containsSel = ux <= r.x && uy <= r.y && ux + uw >= r.x + r.w && uy + uh >= r.y + r.h;
      if (overlaps && !containsSel) candidates.push({ u, other });
    }
  }
  nearbyBlock.hidden = candidates.length === 0;
  candidates.sort((a, b) => b.u.id - a.u.id);
  for (const { u, other } of candidates) {
    const leaf = findLeaf(other.node, u.id) || { unit: u.id, label: u.label, cls: u.cls, children: [] };
    nearbyList.appendChild(memberRow(leaf, 0, false, () => mergeInto(el, u.id), other.label));
  }
}

function showUnitHighlight(unitIds) {
  const el = unitIds.length ? elementFor(unitIds[0]) : null;
  if (!el) return hideUnitHighlight();
  const b = unitBBoxUnion(unitIds);
  unitHighlight.style.left = `${el.frame.ox + b.x0 * el.frame.sx}px`;
  unitHighlight.style.top = `${el.frame.oy + b.y0 * el.frame.sy}px`;
  unitHighlight.style.width = `${(b.x1 - b.x0) * el.frame.sx}px`;
  unitHighlight.style.height = `${(b.y1 - b.y0) * el.frame.sy}px`;
  unitHighlight.hidden = false;
}
function hideUnitHighlight() {
  unitHighlight.hidden = true;
}

// ---------- group bounding-box overlay + resize ----------
function selectionBounds(sel) {
  const rects = sel.map(elementRect);
  return {
    minX: Math.min(...rects.map((r) => r.x)),
    minY: Math.min(...rects.map((r) => r.y)),
    maxX: Math.max(...rects.map((r) => r.x + r.w)),
    maxY: Math.max(...rects.map((r) => r.y + r.h)),
  };
}

function updateGroupOverlay() {
  const sel = getSelected();
  if (sel.length < 2) {
    groupBox.hidden = true;
    return;
  }
  const { minX, minY, maxX, maxY } = selectionBounds(sel);
  groupBox.style.left = `${minX}px`;
  groupBox.style.top = `${minY}px`;
  groupBox.style.width = `${maxX - minX}px`;
  groupBox.style.height = `${maxY - minY}px`;
  groupBox.hidden = false;
}

groupResizeHandle.addEventListener("pointerdown", (evt) => {
  evt.stopPropagation();
  const sel = getSelected();
  if (sel.length < 2) return;
  const { minX, minY, maxX, maxY } = selectionBounds(sel);
  const startW = maxX - minX;
  const startH = maxY - minY;
  const start = stagePoint(evt);
  const startRects = sel.map((e) => ({ el: e, ...elementRect(e) }));
  const snapper = makeSnapper(sel);
  groupResizeHandle.setPointerCapture(evt.pointerId);
  function onMove(mv) {
    const p = stagePoint(mv);
    let newW = Math.max(8, startW + (p.x - start.x));
    let newH = Math.max(8, startH + (p.y - start.y));
    const lock = !mv.shiftKey;
    if (lock) {
      const s = Math.max(newW / startW, newH / startH);
      newW = startW * s;
      newH = startH * s;
    }
    if (!mv.metaKey && !mv.ctrlKey) {
      const snapped = snapper.snapResize({ x: minX, y: minY, w: startW, h: startH }, newW, newH, lock);
      newW = snapped.w;
      newH = snapped.h;
      drawGuides(snapped.guides);
    } else drawGuides([]);
    const scaleX = newW / startW;
    const scaleY = newH / startH;
    startRects.forEach(({ el, x, y, w, h }) => {
      setElementRect(el, minX + (x - minX) * scaleX, minY + (y - minY) * scaleY, w * scaleX, h * scaleY);
      applyElementStyle(el);
    });
    updateGroupOverlay();
  }
  function onUp() {
    drawGuides([]);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    sel.forEach((el) => renderElement(el));
    commit(`Resize ${sel.length} objects`);
  }
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
});

// ---------- z-order ----------
function bringToFront(el) {
  el.z = state.nextZ++;
  el.dom.style.zIndex = String(el.z);
}
btnFront.addEventListener("click", () => {
  getSelected().sort((a, b) => a.z - b.z).forEach(bringToFront);
  renderLayerList();
  commit("Bring to front");
});
btnBack.addEventListener("click", () => {
  const sel = getSelected().sort((a, b) => b.z - a.z);
  if (!sel.length) return;
  const minZ = Math.min(...state.elements.map((e) => e.z));
  sel.forEach((el, i) => {
    el.z = minZ - 1 - i;
    applyElementStyle(el);
  });
  renderLayerList();
  commit("Send to back");
});
btnForward.addEventListener("click", () => {
  if (state.selectedIds.size !== 1) return;
  const el = getSelected()[0];
  const higher = state.elements.filter((e) => e.z > el.z).sort((a, b) => a.z - b.z)[0];
  if (!higher) return;
  [el.z, higher.z] = [higher.z, el.z];
  applyElementStyle(el);
  applyElementStyle(higher);
  renderLayerList();
  commit("Bring forward");
});
btnBackward.addEventListener("click", () => {
  if (state.selectedIds.size !== 1) return;
  const el = getSelected()[0];
  const lower = state.elements.filter((e) => e.z < el.z).sort((a, b) => b.z - a.z)[0];
  if (!lower) return;
  [el.z, lower.z] = [lower.z, el.z];
  applyElementStyle(el);
  applyElementStyle(lower);
  renderLayerList();
  commit("Send backward");
});

// ---------- snapping, alignment guides, spacing hints ----------
const SNAP_SCREEN_PX = 8;
const guidesLayer = document.createElement("div");
guidesLayer.id = "guides";
stage.appendChild(guidesLayer);

function rangesOverlap(a0, a1, b0, b1) {
  return a0 < b1 && b0 < a1;
}

// Builds a snapper for a drag: knows the static rects (other elements, the
// frame, the page) and, given the moving selection's proposed bounds, returns
// the correction that lines it up plus the guides to draw.
function makeSnapper(moving) {
  const movingIds = new Set(moving.map((m) => m.id));
  const others = state.elements
    .filter((el) => el.visible && el.kind === "units" && !movingIds.has(el.id))
    .map(elementRect)
    .filter((r) => r.w > 0 && r.h > 0);
  const f = state.frame;
  const lines = {
    x: [
      { v: f.x, kind: "frame" },
      { v: f.x + f.w / 2, kind: "frame-center" },
      { v: f.x + f.w, kind: "frame" },
      { v: 0, kind: "page" },
      { v: state.pageW / 2, kind: "page-center" },
      { v: state.pageW, kind: "page" },
    ],
    y: [
      { v: f.y, kind: "frame" },
      { v: f.y + f.h / 2, kind: "frame-center" },
      { v: f.y + f.h, kind: "frame" },
      { v: 0, kind: "page" },
      { v: state.pageH / 2, kind: "page-center" },
      { v: state.pageH, kind: "page" },
    ],
  };
  for (const r of others) {
    lines.x.push({ v: r.x, kind: "el" }, { v: r.x + r.w / 2, kind: "el-center" }, { v: r.x + r.w, kind: "el" });
    lines.y.push({ v: r.y, kind: "el" }, { v: r.y + r.h / 2, kind: "el-center" }, { v: r.y + r.h, kind: "el" });
  }

  function axisSnap(axis, B) {
    // axis "x": B.x/B.w and rect.x/rect.w; "y" likewise.
    const pos = axis === "x" ? B.x : B.y;
    const size = axis === "x" ? B.w : B.h;
    const perp0 = axis === "x" ? B.y : B.x;
    const perp1 = perp0 + (axis === "x" ? B.h : B.w);
    const thr = SNAP_SCREEN_PX / state.uiScale;
    const candidates = [];

    // Edge / centre alignment against lines.
    for (const t of lines[axis]) {
      for (const [mine, label] of [
        [pos, "start"],
        [pos + size / 2, "center"],
        [pos + size, "end"],
      ]) {
        const d = t.v - mine;
        if (Math.abs(d) <= thr) candidates.push({ d, prio: t.kind.includes("center") ? 0 : 1, guides: [{ type: "line", axis, v: t.v, kind: t.kind }] });
      }
    }

    // Spacing: neighbours along this axis that overlap in the perpendicular axis.
    const neigh = others
      .map((r) => ({
        r,
        start: axis === "x" ? r.x : r.y,
        end: axis === "x" ? r.x + r.w : r.y + r.h,
        p0: axis === "x" ? r.y : r.x,
        p1: axis === "x" ? r.y + r.h : r.x + r.w,
      }))
      .filter((n) => rangesOverlap(n.p0, n.p1, perp0, perp1));
    const before = neigh.filter((n) => n.end <= pos + size / 2).sort((a, b) => b.end - a.end);
    const after = neigh.filter((n) => n.start >= pos + size / 2).sort((a, b) => a.start - b.start);
    const gapGuide = (a0, a1, n, mineRect) => ({ type: "gap", axis, from: a0, to: a1, at: perpMid(n, mineRect) });
    const perpMid = (n, mine) => {
      const m0 = mine ? perp0 : n.p0;
      const m1 = mine ? perp1 : n.p1;
      const lo = Math.max(n.p0, m0);
      const hi = Math.min(n.p1, m1);
      return (lo + hi) / 2;
    };

    // Equal distribution between the nearest neighbour on each side.
    if (before.length && after.length) {
      const A = before[0];
      const C = after[0];
      const target = (A.end + C.start - size) / 2;
      const d = target - pos;
      if (Math.abs(d) <= thr) {
        const g = target - A.end;
        candidates.push({ d, prio: 0, guides: [gapGuide(A.end, target, A, true), gapGuide(target + size, C.start, C, true)], gap: g });
      }
    }
    // Repeat an existing gap: the nearest neighbour's gap to *its* neighbour.
    for (const [side, list] of [
      ["before", before],
      ["after", after],
    ]) {
      if (!list.length) continue;
      const N = list[0];
      const chain = neigh.filter((m) => m !== N && rangesOverlap(m.p0, m.p1, N.p0, N.p1));
      const prev = side === "before" ? chain.filter((m) => m.end <= N.start).sort((a, b) => b.end - a.end)[0] : chain.filter((m) => m.start >= N.end).sort((a, b) => a.start - b.start)[0];
      if (!prev) continue;
      const g = side === "before" ? N.start - prev.end : prev.start - N.end;
      if (g < 0) continue;
      const target = side === "before" ? N.end + g : N.start - g - size;
      const d = target - pos;
      if (Math.abs(d) <= thr) {
        const ref = side === "before" ? gapGuide(prev.end, N.start, N, false) : gapGuide(N.end, prev.start, N, false);
        const mine = side === "before" ? gapGuide(N.end, target, N, true) : gapGuide(target + size, N.start, N, true);
        candidates.push({ d, prio: 0, guides: [ref, mine], gap: g });
      }
    }

    if (!candidates.length) return { d: 0, guides: [] };
    candidates.sort((a, b) => Math.abs(a.d) - Math.abs(b.d) || a.prio - b.prio);
    const best = candidates[0];
    // Merge every candidate that lands on the same correction (e.g. centre + gap).
    const guides = candidates.filter((c) => Math.abs(c.d - best.d) < 0.01).flatMap((c) => c.guides);
    return { d: best.d, guides };
  }

  // Resizing from the bottom-right corner: the right/bottom edges snap to
  // lines, and the width/height snap to match another element's size.
  function resizeAxis(axis, r0, newSize) {
    const thr = SNAP_SCREEN_PX / state.uiScale;
    const origin = axis === "x" ? r0.x : r0.y;
    const candidates = [];
    for (const t of lines[axis]) {
      const d = t.v - (origin + newSize);
      if (Math.abs(d) <= thr) candidates.push({ d, prio: 1, guides: [{ type: "line", axis, v: t.v, kind: t.kind }] });
    }
    for (const o of others) {
      const size = axis === "x" ? o.w : o.h;
      const d = size - newSize;
      if (Math.abs(d) <= thr) candidates.push({ d, prio: 0, guides: [{ type: "size", rect: o, axis }] });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => Math.abs(a.d) - Math.abs(b.d) || a.prio - b.prio);
    const best = candidates[0];
    return { d: best.d, guides: candidates.filter((c) => Math.abs(c.d - best.d) < 0.01).flatMap((c) => c.guides) };
  }

  return {
    snap(B) {
      const sx = axisSnap("x", B);
      const sy = axisSnap("y", { ...B, x: B.x + sx.d });
      return { dx: sx.d, dy: sy.d, guides: [...sx.guides, ...sy.guides] };
    },
    snapResize(r0, newW, newH, lockAspect) {
      const sx = resizeAxis("x", r0, newW);
      const sy = resizeAxis("y", r0, newH);
      if (lockAspect) {
        // One axis decides; the other follows the aspect ratio.
        const aspect = newW / newH;
        const pick = sx && (!sy || Math.abs(sx.d) <= Math.abs(sy.d) * aspect) ? "x" : sy ? "y" : null;
        if (pick === "x") return { w: newW + sx.d, h: (newW + sx.d) / aspect, guides: sx.guides };
        if (pick === "y") return { w: (newH + sy.d) * aspect, h: newH + sy.d, guides: sy.guides };
        return { w: newW, h: newH, guides: [] };
      }
      return {
        w: newW + (sx ? sx.d : 0),
        h: newH + (sy ? sy.d : 0),
        guides: [...(sx ? sx.guides : []), ...(sy ? sy.guides : [])],
      };
    },
  };
}

function drawGuides(guides) {
  guidesLayer.innerHTML = "";
  const inv = 1 / state.uiScale;
  for (const g of guides) {
    if (g.type === "line") {
      const d = document.createElement("div");
      d.className = `guide-line ${g.kind}`;
      if (g.axis === "x") {
        d.style.left = `${g.v}px`;
        d.style.top = "0";
        d.style.height = `${state.pageH}px`;
        d.style.width = `${inv}px`;
      } else {
        d.style.top = `${g.v}px`;
        d.style.left = "0";
        d.style.width = `${state.pageW}px`;
        d.style.height = `${inv}px`;
      }
      guidesLayer.appendChild(d);
    } else if (g.type === "size") {
      const d = document.createElement("div");
      d.className = "guide-size";
      d.style.left = `${g.rect.x}px`;
      d.style.top = `${g.rect.y}px`;
      d.style.width = `${g.rect.w}px`;
      d.style.height = `${g.rect.h}px`;
      d.style.borderWidth = `${inv}px`;
      const label = document.createElement("span");
      label.textContent = g.axis === "x" ? `same width · ${Math.round(g.rect.w)}` : `same height · ${Math.round(g.rect.h)}`;
      d.appendChild(label);
      guidesLayer.appendChild(d);
    } else if (g.type === "gap") {
      const len = g.to - g.from;
      if (len <= 0) continue;
      const d = document.createElement("div");
      d.className = "guide-gap";
      const label = document.createElement("span");
      label.textContent = String(Math.round(len));
      d.appendChild(label);
      if (g.axis === "x") {
        d.style.left = `${g.from}px`;
        d.style.width = `${len}px`;
        d.style.top = `${g.at}px`;
        d.style.height = `${inv}px`;
      } else {
        d.style.top = `${g.from}px`;
        d.style.height = `${len}px`;
        d.style.left = `${g.at}px`;
        d.style.width = `${inv}px`;
        d.classList.add("vertical");
      }
      guidesLayer.appendChild(d);
    }
  }
}

// ---------- pointer interaction on the stage ----------
function stagePoint(evt) {
  const rect = stage.getBoundingClientRect();
  return { x: (evt.clientX - rect.left) / state.uiScale, y: (evt.clientY - rect.top) / state.uiScale };
}

// Elements don't take pointer events themselves (their boxes overlap and are
// mostly transparent); the stage hit-tests the real unit geometry instead.
stage.addEventListener("pointerdown", (evt) => {
  if (evt.button !== 0) return;
  const p = stagePoint(evt);
  const hit = hitTestThin(p) || hitTest(p);
  if (hit) {
    beginDrag(evt, hit.el);
  } else {
    beginRubberBand(evt, p);
  }
});

// Starting a band outside the page is the way to sweep a page whose
// background covers everything (every click on it would hit something).
stageWrap.addEventListener("pointerdown", (evt) => {
  if (evt.button !== 0) return;
  if (stage.contains(evt.target)) return; // the stage handles its own
  evt.preventDefault();
  beginRubberBand(evt, stagePoint(evt));
});

let hoverRaf = 0;
stage.addEventListener("pointermove", (evt) => {
  if (hoverRaf) return;
  hoverRaf = requestAnimationFrame(() => {
    hoverRaf = 0;
    const sp = stagePoint(evt);
    const hit = hitTestThin(sp) || hitTest(sp);
    const id = hit ? hit.el.id : null;
    if (id === state.hoverId) return;
    // (hover uses the same thin-first order as click)
    state.hoverId = id;
    state.elements.forEach((el) => el.dom.classList.toggle("hover", el.id === id));
    stage.style.cursor = id ? "grab" : "default";
  });
});
stage.addEventListener("pointerleave", () => {
  state.hoverId = null;
  state.elements.forEach((el) => el.dom.classList.remove("hover"));
});

function beginDrag(evt, el) {
  const shift = evt.shiftKey;
  if (!state.selectedIds.has(el.id)) {
    if (shift) toggleSelect(el.id);
    else selectOnly(el.id);
  } else if (shift) {
    toggleSelect(el.id);
    return;
  }
  const moving = getSelected();
  const start = stagePoint(evt);
  const startFrames = moving.map((m) => ({ el: m, ox: m.frame.ox, oy: m.frame.oy }));
  const b0 = selectionBounds(moving);
  const startBounds = { x: b0.minX, y: b0.minY, w: b0.maxX - b0.minX, h: b0.maxY - b0.minY };
  const snapper = makeSnapper(moving);
  let moved = false;
  stage.setPointerCapture(evt.pointerId);
  function onMove(mv) {
    const p = stagePoint(mv);
    let dx = p.x - start.x;
    let dy = p.y - start.y;
    if (!moved && Math.hypot(dx, dy) > 2) {
      moved = true;
      moving.forEach((m) => m.dom.classList.add("dragging"));
    }
    if (!moved) return;
    if (!mv.metaKey && !mv.ctrlKey) {
      // Hold Cmd/Ctrl to drag freely without snapping.
      const snapped = snapper.snap({ x: startBounds.x + dx, y: startBounds.y + dy, w: startBounds.w, h: startBounds.h });
      dx += snapped.dx;
      dy += snapped.dy;
      drawGuides(snapped.guides);
    } else {
      drawGuides([]);
    }
    startFrames.forEach(({ el: m, ox, oy }) => {
      m.frame.ox = ox + dx;
      m.frame.oy = oy + dy;
      applyElementStyle(m);
    });
    updateGroupOverlay();
  }
  function onUp() {
    moving.forEach((m) => m.dom.classList.remove("dragging"));
    drawGuides([]);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    renderLayerList();
    if (moved) commit(moving.length === 1 ? `Move "${moving[0].label}"` : `Move ${moving.length} objects`);
  }
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function beginRubberBand(evt, bandStart) {
  selectionBox.hidden = false;
  selectionBox.style.left = `${bandStart.x}px`;
  selectionBox.style.top = `${bandStart.y}px`;
  selectionBox.style.width = "0px";
  selectionBox.style.height = "0px";
  if (!evt.shiftKey) selectOnly(null);
  function onMove(mv) {
    const p = stagePoint(mv);
    selectionBox.style.left = `${Math.min(bandStart.x, p.x)}px`;
    selectionBox.style.top = `${Math.min(bandStart.y, p.y)}px`;
    selectionBox.style.width = `${Math.abs(p.x - bandStart.x)}px`;
    selectionBox.style.height = `${Math.abs(p.y - bandStart.y)}px`;
  }
  function onUp(up) {
    const p = stagePoint(up);
    const x0 = Math.min(bandStart.x, p.x), y0 = Math.min(bandStart.y, p.y);
    const x1 = Math.max(bandStart.x, p.x), y1 = Math.max(bandStart.y, p.y);
    if (x1 - x0 > 3 || y1 - y0 > 3) {
      // Touch: anything the band overlaps. Enclose: only what lies fully
      // inside it (so a big sweep doesn't grab the background). Alt inverts.
      let mode = state.selectMode;
      if (up.altKey) mode = mode === "touch" ? "enclose" : "touch";
      state.elements.forEach((el) => {
        if (!el.visible || el.kind === "page") return;
        const r = elementRect(el);
        const hit =
          mode === "enclose"
            ? r.x >= x0 && r.x + r.w <= x1 && r.y >= y0 && r.y + r.h <= y1
            : r.x < x1 && r.x + r.w > x0 && r.y < y1 && r.y + r.h > y0;
        if (hit) state.selectedIds.add(el.id);
      });
      refreshSelectionUI();
    }
    selectionBox.hidden = true;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  }
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function attachResizeHandlers(el) {
  el.handle.addEventListener("pointerdown", (evt) => {
    evt.stopPropagation();
    const start = stagePoint(evt);
    const r0 = elementRect(el);
    const aspect = r0.w / r0.h;
    const snapper = makeSnapper([el]);
    el.handle.setPointerCapture(evt.pointerId);
    function onMove(mv) {
      const p = stagePoint(mv);
      let newW = Math.max(8, r0.w + (p.x - start.x));
      let newH = Math.max(8, r0.h + (p.y - start.y));
      const lock = !mv.shiftKey; // hold shift to stretch freely
      if (lock) newH = newW / aspect;
      if (!mv.metaKey && !mv.ctrlKey) {
        const snapped = snapper.snapResize(r0, newW, newH, lock);
        newW = snapped.w;
        newH = snapped.h;
        drawGuides(snapped.guides);
      } else drawGuides([]);
      setElementRect(el, r0.x, r0.y, newW, newH);
      applyElementStyle(el);
    }
    function onUp() {
      drawGuides([]);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      renderElement(el); // re-render crisp at the new scale
      commit(`Resize "${el.label}"`);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
}

// keyboard: delete/hide + nudge
let nudgeTimer = 0;
window.addEventListener("keydown", (evt) => {
  if (document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) return;
  if ((evt.metaKey || evt.ctrlKey) && evt.key.toLowerCase() === "z") {
    evt.preventDefault();
    if (evt.shiftKey) redo();
    else undo();
    return;
  }
  const selected = getSelected();
  if (!selected.length) return;
  if (evt.key === "Delete" || evt.key === "Backspace") {
    evt.preventDefault();
    selected.forEach((el) => {
      el.visible = false;
      applyElementStyle(el);
    });
    state.selectedIds.clear();
    refreshSelectionUI();
    commit(selected.length === 1 ? `Hide "${selected[0].label}"` : `Hide ${selected.length} objects`);
    return;
  }
  if (evt.key === "Escape") {
    selectOnly(null);
    return;
  }
  const step = evt.shiftKey ? 10 : 1;
  let dx = 0, dy = 0;
  if (evt.key === "ArrowLeft") dx = -step;
  else if (evt.key === "ArrowRight") dx = step;
  else if (evt.key === "ArrowUp") dy = -step;
  else if (evt.key === "ArrowDown") dy = step;
  else return;
  evt.preventDefault();
  selected.forEach((el) => {
    el.frame.ox += dx;
    el.frame.oy += dy;
    applyElementStyle(el);
  });
  updateGroupOverlay();
  clearTimeout(nudgeTimer);
  nudgeTimer = setTimeout(() => commit("Nudge"), 400);
});

// ---------- layer panel ----------
function renderLayerList() {
  layerListEl.innerHTML = "";
  const sorted = [...state.elements].sort((a, b) => b.z - a.z);
  for (const el of sorted) {
    const row = document.createElement("div");
    row.className = "layer-row";
    row.dataset.el = el.id;
    if (state.selectedIds.has(el.id)) row.classList.add("selected");
    if (!el.visible) row.classList.add("hidden-layer");

    const thumb = document.createElement("img");
    thumb.className = "thumb";
    if (el.imgUrl) thumb.src = el.imgUrl;
    row.appendChild(thumb);

    const label = document.createElement("span");
    label.className = "label";
    const n = el.kind === "page" ? "" : ` · ${el.units.size}`;
    label.textContent = `${el.label}${n}`;
    label.title = el.label;
    row.appendChild(label);

    const eye = document.createElement("button");
    eye.className = "eye";
    eye.textContent = el.visible ? "\u{1F441}" : "\u{1F648}";
    eye.title = el.visible ? "Hide" : "Show";
    eye.addEventListener("click", (e) => {
      e.stopPropagation();
      el.visible = !el.visible;
      applyElementStyle(el);
      renderLayerList();
      commit(`${el.visible ? "Show" : "Hide"} "${el.label}"`);
    });
    row.appendChild(eye);

    row.addEventListener("click", (e) => {
      if (e.shiftKey) toggleSelect(el.id);
      else selectOnly(el.id);
    });
    row.addEventListener("pointerenter", () => el.dom.classList.add("hover"));
    row.addEventListener("pointerleave", () => el.dom.classList.remove("hover"));
    layerListEl.appendChild(row);
  }
}

// ---------- project: screens and steps ----------
// A screen is one composition built from a page. Every tweak appends a step
// (a full snapshot of the layout) so any point can be revisited; a new tweak
// after undoing discards the redo tail. Screens live in the project on the
// server, saved shortly after each change.

function screenById(id) {
  return state.project ? state.project.screens.find((sc) => sc.id === id) : null;
}

function activeScreen() {
  return screenById(state.activeScreenId);
}

function snapshot() {
  return {
    page: state.pageNum,
    bgColor: bgColorInput.value,
    outputW: state.outputW,
    outputH: state.outputH,
    frame: { ...state.frame },
    elements: state.elements.map((el) => ({
      kind: el.kind,
      label: el.label,
      node: cloneNode(el.node),
      frame: { ...el.frame },
      z: el.z,
      visible: el.visible,
    })),
  };
}

async function applySnapshot(snap, seq) {
  clearElements();
  bgColorInput.value = snap.bgColor || "#ffffff";
  cropBg.style.background = bgColorInput.value;
  state.outputW = snap.outputW;
  state.outputH = snap.outputH;
  const match = Object.entries(FRAME_PRESETS).find(([, p]) => p.w === snap.outputW && p.h === snap.outputH);
  if (match) frameSizeSelect.value = match[0];
  state.frame = { ...snap.frame };
  applyFrameStyle();
  const jobs = [];
  state.nextZ = 1;
  for (const spec of snap.elements) {
    const el = createElement(cloneNode(spec.node), spec.frame, spec.z, { kind: spec.kind });
    el.label = spec.label;
    el.visible = spec.visible;
    if (spec.kind === "page") {
      el.bbox = { x0: 0, y0: 0, x1: state.pageW, y1: state.pageH };
      state.fullPageEl = el;
    }
    state.nextZ = Math.max(state.nextZ, spec.z + 1);
    jobs.push(renderElement(el, true));
  }
  includeFullPageChk.checked = !!state.fullPageEl;
  await Promise.all(jobs);
  if (seq !== undefined && seq !== loadSeq) return;
  refreshSelectionUI();
}

function commit(label) {
  if (!state.project) return;
  let screen = activeScreen();
  const now = Date.now() / 1000;
  if (!screen) {
    screen = {
      id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      name: `Screen ${state.project.nextScreenNo++}`,
      page: state.pageNum,
      createdAt: now,
      updatedAt: now,
      steps: [],
      cursor: -1,
      thumb: null,
    };
    state.project.screens.push(screen);
    state.activeScreenId = screen.id;
  }
  screen.steps.length = screen.cursor + 1; // drop any redo tail
  screen.steps.push({ label, at: now, snap: snapshot() });
  screen.cursor = screen.steps.length - 1;
  screen.updatedAt = now;
  scheduleSave();
  renderProjectPanel();
  scheduleThumb(screen);
}

async function gotoStep(screen, index) {
  if (index < 0 || index >= screen.steps.length) return;
  screen.cursor = index;
  screen.updatedAt = Date.now() / 1000;
  const seq = ++loadSeq;
  if (screen.page !== state.pageNum || state.activeScreenId !== screen.id) {
    await loadPage(screen.page, screen.id);
    return;
  }
  await applySnapshot(screen.steps[index].snap, seq);
  scheduleSave();
  renderProjectPanel();
  scheduleThumb(screen);
}

function undo() {
  const sc = activeScreen();
  if (sc && sc.cursor > 0) gotoStep(sc, sc.cursor - 1);
}
function redo() {
  const sc = activeScreen();
  if (sc && sc.cursor < sc.steps.length - 1) gotoStep(sc, sc.cursor + 1);
}
btnUndo.addEventListener("click", undo);
btnRedo.addEventListener("click", redo);

let saveTimer = 0;
let savePending = false;
function scheduleSave() {
  savePending = true;
  saveStateEl.textContent = "Unsaved";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 600);
}
async function flushSave() {
  clearTimeout(saveTimer);
  if (!savePending || !state.project) return;
  savePending = false;
  saveStateEl.textContent = "Saving…";
  try {
    await api(`/api/projects/${state.project.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(state.project) });
    saveStateEl.textContent = "Saved";
  } catch (err) {
    savePending = true;
    saveStateEl.textContent = "Save failed";
    console.error("save failed", err);
  }
}
window.addEventListener("beforeunload", () => {
  if (savePending && state.project) {
    navigator.sendBeacon && fetch(`/api/projects/${state.project.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(state.project), keepalive: true });
  }
});

// Small preview of the frame for the screen list, drawn from the live elements.
let thumbTimer = 0;
function makeThumb(screen) {
  if (state.activeScreenId !== screen.id) return;
  const h = 120;
  const w = Math.round((h * state.outputW) / state.outputH);
  screen.thumb = renderFrame(w, h).toDataURL("image/jpeg", 0.7);
}
function scheduleThumb(screen) {
  makeThumb(screen); // immediate, so a quick page switch still leaves one behind
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(() => {
    // ...and again once any pending re-renders have landed.
    makeThumb(screen);
    renderProjectPanel();
    scheduleSave();
  }, 800);
}

function renderFrame(w, h) {
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d");
  ctx.fillStyle = bgColorInput.value;
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = "high";
  const k = w / state.frame.w;
  const f = state.frame;
  const visible = state.elements.filter((el) => el.visible && el.img).sort((a, b) => a.z - b.z);
  for (const el of visible) {
    const r = elementRect(el);
    ctx.drawImage(el.img, (r.x - f.x) * k, (r.y - f.y) * k, r.w * k, r.h * k);
  }
  return out;
}

btnNewScreen.addEventListener("click", async () => {
  if (!state.project) return;
  await flushSave();
  state.activeScreenId = null;
  await freshLayout();
  renderProjectPanel();
  stageStatus.textContent = `Page ${state.pageNum}: fresh layout. Your first change starts a new screen.`;
});

btnDupScreen.addEventListener("click", () => {
  const sc = activeScreen();
  if (!sc) return;
  const now = Date.now() / 1000;
  const copy = {
    id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
    name: `${sc.name} copy`,
    page: sc.page,
    createdAt: now,
    updatedAt: now,
    steps: [{ label: `Duplicated from ${sc.name}`, at: now, snap: snapshot() }],
    cursor: 0,
    thumb: sc.thumb,
  };
  state.project.screens.push(copy);
  state.activeScreenId = copy.id;
  scheduleSave();
  renderProjectPanel();
});

resetLayoutBtn.addEventListener("click", async () => {
  if (!state.docId) return;
  await freshLayout();
  if (activeScreen()) commit("Reset to page layout");
});

function renderProjectPanel() {
  if (!state.project) return;
  const sc = activeScreen();
  btnDupScreen.disabled = !sc;
  screenListEl.innerHTML = "";
  const byPage = new Map();
  for (const s of state.project.screens) {
    if (!byPage.has(s.page)) byPage.set(s.page, []);
    byPage.get(s.page).push(s);
  }
  if (!state.project.screens.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "No screens yet. Move, resize or regroup something and a screen appears here.";
    screenListEl.appendChild(p);
  }
  for (const page of [...byPage.keys()].sort((a, b) => a - b)) {
    const head = document.createElement("div");
    head.className = "page-heading";
    head.textContent = `Page ${page}`;
    screenListEl.appendChild(head);
    for (const s of byPage.get(page).sort((a, b) => a.createdAt - b.createdAt)) {
      const row = document.createElement("div");
      row.className = "screen-row";
      if (s.id === state.activeScreenId) row.classList.add("active");
      const shot = document.createElement("img");
      shot.className = "shot";
      const snap = s.steps[s.cursor] && s.steps[s.cursor].snap;
      if (snap && snap.outputW > snap.outputH) shot.classList.add("landscape");
      if (s.thumb) shot.src = s.thumb;
      const meta = document.createElement("div");
      meta.className = "meta";
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = s.name;
      name.title = "Double-click to rename";
      const sub = document.createElement("div");
      sub.className = "sub";
      sub.textContent = `${s.steps.length} step${s.steps.length === 1 ? "" : "s"}${s.cursor < s.steps.length - 1 ? ` (at ${s.cursor + 1})` : ""}`;
      meta.append(name, sub);
      const del = document.createElement("button");
      del.className = "del";
      del.textContent = "×";
      del.title = "Delete screen";
      del.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete "${s.name}"?`)) return;
        state.project.screens = state.project.screens.filter((x) => x !== s);
        if (state.activeScreenId === s.id) {
          state.activeScreenId = null;
          await freshLayout();
        }
        scheduleSave();
        renderProjectPanel();
      });
      row.append(shot, meta, del);
      row.addEventListener("click", async () => {
        if (s.id === state.activeScreenId) return;
        await flushSave();
        await loadPage(s.page, s.id);
      });
      row.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        const n = prompt("Screen name", s.name);
        if (n && n.trim()) {
          s.name = n.trim();
          scheduleSave();
          renderProjectPanel();
        }
      });
      screenListEl.appendChild(row);
    }
  }

  // Steps of the active screen, newest last; click any to jump there.
  stepsPanel.hidden = !sc;
  if (sc) {
    stepsTitleEl.textContent = `${sc.name} · steps`;
    btnUndo.disabled = sc.cursor <= 0;
    btnRedo.disabled = sc.cursor >= sc.steps.length - 1;
    stepListEl.innerHTML = "";
    sc.steps.forEach((st, i) => {
      const row = document.createElement("div");
      row.className = "step-row";
      if (i === sc.cursor) row.classList.add("current");
      if (i > sc.cursor) row.classList.add("future");
      row.textContent = `${i + 1}. ${st.label}`;
      row.addEventListener("click", () => gotoStep(sc, i));
      stepListEl.appendChild(row);
    });
    stepListEl.scrollTop = stepListEl.scrollHeight;
  }
}

// ---------- export ----------
exportPngBtn.addEventListener("click", () => {
  if (!state.elements.length) {
    alert("Load a PDF first.");
    return;
  }
  const out = renderFrame(state.outputW, state.outputH);
  const sc = activeScreen();
  const base = `${state.project ? state.project.name : "background"} - page ${state.pageNum}${sc ? " - " + sc.name : ""}`;
  out.toBlob((blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${safeName(base)}.png`;
    a.click();
    URL.revokeObjectURL(url);
  }, "image/png");
});

// ---------- export all screens as a zip ----------
// PNGs are already compressed, so a "store" zip (no deflate) is all we need;
// that's small enough to write here rather than pull in a library.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeZip(files) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  const u16 = (v) => [v & 0xff, (v >>> 8) & 0xff];
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const local = new Uint8Array([...u32(0x04034b50), ...u16(20), ...u16(0x800), ...u16(0), ...u16(dosTime), ...u16(dosDate), ...u32(crc), ...u32(f.data.length), ...u32(f.data.length), ...u16(name.length), ...u16(0), ...name]);
    parts.push(local, f.data);
    central.push(new Uint8Array([...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x800), ...u16(0), ...u16(dosTime), ...u16(dosDate), ...u32(crc), ...u32(f.data.length), ...u32(f.data.length), ...u16(name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...name]));
    offset += local.length + f.data.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(cdSize), ...u32(offset), ...u16(0)]);
  return new Blob([...parts, ...central, end], { type: "application/zip" });
}

function safeName(s) {
  return s.replace(/[\\/:*?"<>|]+/g, "_");
}

exportAllBtn.addEventListener("click", async () => {
  if (!state.project || !state.project.screens.length) {
    alert("No screens to export yet.");
    return;
  }
  exportAllBtn.disabled = true;
  const prevScreen = state.activeScreenId;
  const prevPage = state.pageNum;
  const files = [];
  try {
    const screens = [...state.project.screens].sort((a, b) => a.page - b.page || a.createdAt - b.createdAt);
    for (let i = 0; i < screens.length; i++) {
      const sc = screens[i];
      stageStatus.textContent = `Exporting ${i + 1} / ${screens.length}: ${sc.name}…`;
      await loadPage(sc.page, sc.id); // renders at export resolution before resolving
      const blob = await new Promise((r) => renderFrame(state.outputW, state.outputH).toBlob(r, "image/png"));
      files.push({ name: `${safeName(state.project.name)} - page ${sc.page} - ${safeName(sc.name)}.png`, data: new Uint8Array(await blob.arrayBuffer()) });
    }
    const url = URL.createObjectURL(makeZip(files));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${safeName(state.project.name)} - screens.zip`;
    a.click();
    URL.revokeObjectURL(url);
    stageStatus.textContent = `Exported ${files.length} screen${files.length === 1 ? "" : "s"}.`;
  } finally {
    exportAllBtn.disabled = false;
    if (prevScreen && screenById(prevScreen)) await loadPage(screenById(prevScreen).page, prevScreen);
    else await loadPage(prevPage);
  }
});

// ---------- responsive stage scaling ----------
function fitStage() {
  const wrapRect = stageWrap.getBoundingClientRect();
  const availW = wrapRect.width - 40;
  const availH = wrapRect.height - 80;
  // Fill the window with the page; never blow a small page up past 2x.
  const scale = Math.min(availW / state.pageW, availH / state.pageH, 2);
  state.uiScale = scale;
  stage.style.transform = `scale(${scale})`;
  stage.style.setProperty("--inv", String(1 / scale)); // keeps handles/outlines screen-sized
  stageOuter.style.width = `${state.pageW * scale}px`;
  stageOuter.style.height = `${state.pageH * scale}px`;
}
window.addEventListener("resize", fitStage);
fitStage();

// Debug handle (harmless in normal use): inspect state from the console.
window.pdfgs = { state, elementRect, hitTest };
