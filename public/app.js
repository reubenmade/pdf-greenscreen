import * as pdfjsLib from "./vendor/pdfjs/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "./vendor/pdfjs/pdf.worker.min.mjs";

const RENDER_SCALE = 2.5; // oversample the PDF page for crisp crops when elements are enlarged

// The editing surface is bigger than the export frame: a "pasteboard" margin around
// the export window so elements can be parked/staged outside it and only what's
// inside the window (draggable) is included in the exported PNG.
const PASTEBOARD_MARGIN = 480;

const FRAME_PRESETS = {
  "1080x1920": { w: 1080, h: 1920, label: "1080 × 1920 (Vertical 9:16)" },
  "1920x1080": { w: 1920, h: 1080, label: "1920 × 1080 (Horizontal 16:9)" },
};

// ---------- tiny affine-matrix helpers (PDF matrices are [a,b,c,d,e,f]) ----------
// composeThenApply(A, B): the matrix equivalent to "apply A to a point, then apply B"
function composeThenApply(A, B) {
  return [
    A[0] * B[0] + A[1] * B[2],
    A[0] * B[1] + A[1] * B[3],
    A[2] * B[0] + A[3] * B[2],
    A[2] * B[1] + A[3] * B[3],
    A[4] * B[0] + A[5] * B[2] + B[4],
    A[4] * B[1] + A[5] * B[3] + B[5],
  ];
}
function applyPoint([x, y], M) {
  return [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]];
}

// ---------- app state ----------
const state = {
  pdfDoc: null,
  pageNum: 1,
  numPages: 1,
  elements: [], // {id,type,canvas,x,y,w,h,origX,origY,origW,origH,visible,z,label,dom}
  selectedIds: new Set(),
  uiScale: 1,
  nextZ: 1,
  fullPageEl: null,
  outputW: FRAME_PRESETS["1080x1920"].w,
  outputH: FRAME_PRESETS["1080x1920"].h,
  // Natural size (in stage px, 1px = 1 PDF point) of the loaded page. The export
  // frame no longer forces the page to shrink to fit inside it -- the page lays
  // out at this size and the frame is just a smaller, movable window over it.
  pageW: FRAME_PRESETS["1080x1920"].w,
  pageH: FRAME_PRESETS["1080x1920"].h,
  windowX: PASTEBOARD_MARGIN,
  windowY: PASTEBOARD_MARGIN,
};

function workspaceW() {
  return Math.max(state.pageW, state.outputW) + PASTEBOARD_MARGIN * 2;
}
function workspaceH() {
  return Math.max(state.pageH, state.outputH) + PASTEBOARD_MARGIN * 2;
}

// ---------- DOM refs ----------
const pdfInput = document.getElementById("pdfInput");
const pdfNameEl = document.getElementById("pdfName");
const pageNav = document.getElementById("pageNav");
const pageIndicator = document.getElementById("pageIndicator");
const prevPageBtn = document.getElementById("prevPage");
const nextPageBtn = document.getElementById("nextPage");
const includeFullPageChk = document.getElementById("includeFullPage");
const bgColorInput = document.getElementById("bgColor");
const resetLayoutBtn = document.getElementById("resetLayout");
const saveLayoutBtn = document.getElementById("saveLayout");
const layoutInput = document.getElementById("layoutInput");
const exportPngBtn = document.getElementById("exportPng");
const stage = document.getElementById("stage");
const stageOuter = document.getElementById("stageOuter");
const stageWrap = document.getElementById("stageWrap");
const stageStatus = document.getElementById("stageStatus");
const selectionBox = document.getElementById("selectionBox");
const layerListEl = document.getElementById("layerList");
const cropWindow = document.getElementById("cropWindow");
const cropWindowHandle = document.getElementById("cropWindowHandle");
const frameSizeSelect = document.getElementById("frameSize");
const groupBox = document.getElementById("groupBox");
const groupResizeHandle = document.getElementById("groupResizeHandle");
const btnGroup = document.getElementById("btnGroup");
const btnUngroup = document.getElementById("btnUngroup");
const btnFront = document.getElementById("btnFront");
const btnForward = document.getElementById("btnForward");
const btnBackward = document.getElementById("btnBackward");
const btnBack = document.getElementById("btnBack");

for (const [value, preset] of Object.entries(FRAME_PRESETS)) {
  const opt = document.createElement("option");
  opt.value = value;
  opt.textContent = preset.label;
  frameSizeSelect.appendChild(opt);
}
frameSizeSelect.value = `${state.outputW}x${state.outputH}`;

function updateFrameLabels() {
  const label = `${state.outputW}×${state.outputH}`;
  cropWindowHandle.textContent = `Export frame (${label}) — drag to reposition`;
  exportPngBtn.title = `Export the ${label} frame as a PNG`;
}

function applyFrameSize() {
  cropWindow.style.width = `${state.outputW}px`;
  cropWindow.style.height = `${state.outputH}px`;
  stage.style.width = `${workspaceW()}px`;
  stage.style.height = `${workspaceH()}px`;
  state.windowX = Math.min(state.windowX, workspaceW() - state.outputW);
  state.windowY = Math.min(state.windowY, workspaceH() - state.outputH);
  applyCropWindowStyle();
  updateFrameLabels();
  fitStage();
}

frameSizeSelect.addEventListener("change", () => {
  const preset = FRAME_PRESETS[frameSizeSelect.value];
  state.outputW = preset.w;
  state.outputH = preset.h;
  applyFrameSize();
});

cropWindow.style.background = bgColorInput.value;
applyFrameSize();

// ---------- PDF loading ----------
pdfInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  pdfNameEl.textContent = file.name;
  const buf = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({
    data: buf,
    // Without these, pdf.js falls back to generic substitute fonts, skips
    // proper ICC-based color conversion, and can't decode JBIG2/JPEG2000
    // images -- all of which make the render look noticeably off from the
    // original PDF (wrong-looking fonts, shifted colors, broken images).
    cMapUrl: "./vendor/pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "./vendor/pdfjs/standard_fonts/",
    iccUrl: "./vendor/pdfjs/iccs/",
    wasmUrl: "./vendor/pdfjs/wasm/",
  });
  stageStatus.textContent = "Loading PDF...";
  const pdfDoc = await loadingTask.promise;
  state.pdfDoc = pdfDoc;
  state.numPages = pdfDoc.numPages;
  state.pageNum = 1;
  pageNav.hidden = false;
  await loadPage(1);
});

prevPageBtn.addEventListener("click", () => {
  if (state.pageNum > 1) confirmSwitchPage(state.pageNum - 1);
});
nextPageBtn.addEventListener("click", () => {
  if (state.pageNum < state.numPages) confirmSwitchPage(state.pageNum + 1);
});

function confirmSwitchPage(newPageNum) {
  const dirty = state.elements.some(
    (el) => el.x !== el.origX || el.y !== el.origY || el.w !== el.origW || el.h !== el.origH || !el.visible
  );
  if (dirty && !confirm("Switching pages will discard the current arrangement unless you saved it. Continue?")) {
    return;
  }
  loadPage(newPageNum);
}

includeFullPageChk.addEventListener("change", () => {
  if (!state.pdfDoc) return;
  if (includeFullPageChk.checked) addFullPageLayer();
  else removeFullPageLayer();
  renderLayerList();
});

bgColorInput.addEventListener("input", () => {
  cropWindow.style.background = bgColorInput.value;
});

function applyCropWindowStyle() {
  cropWindow.style.left = `${state.windowX}px`;
  cropWindow.style.top = `${state.windowY}px`;
}

cropWindowHandle.addEventListener("pointerdown", (evt) => {
  evt.stopPropagation();
  const start = stagePoint(evt);
  const startX = state.windowX;
  const startY = state.windowY;
  cropWindowHandle.setPointerCapture(evt.pointerId);

  function onMove(mv) {
    const p = stagePoint(mv);
    state.windowX = Math.min(Math.max(0, startX + (p.x - start.x)), workspaceW() - state.outputW);
    state.windowY = Math.min(Math.max(0, startY + (p.y - start.y)), workspaceH() - state.outputH);
    applyCropWindowStyle();
  }
  function onUp() {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  }
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
});

async function loadPage(pageNum) {
  state.pageNum = pageNum;
  pageIndicator.textContent = `Page ${pageNum} / ${state.numPages}`;
  prevPageBtn.disabled = pageNum <= 1;
  nextPageBtn.disabled = pageNum >= state.numPages;
  stageStatus.textContent = "Rendering page and detecting elements...";

  clearElements();

  const page = await state.pdfDoc.getPage(pageNum);
  const viewport = page.getViewport({ scale: RENDER_SCALE });

  const sourceCanvas = document.createElement("canvas");
  sourceCanvas.width = Math.ceil(viewport.width);
  sourceCanvas.height = Math.ceil(viewport.height);
  const ctx = sourceCanvas.getContext("2d");
  await page.render({ canvasContext: ctx, viewport }).promise;

  const [textBoxes, imageBoxes] = await Promise.all([
    extractTextBlocks(page, viewport),
    extractImageBoxes(page, viewport),
  ]);
  const shapeResults = extractBackgroundShapes(sourceCanvas, imageBoxes);

  // Lay the page out at its natural size (1 stage px = 1 PDF point) on the
  // pasteboard. The export frame is just a smaller, independently positioned
  // window into this larger surface -- rearranging elements (e.g. landscape ->
  // portrait) happens at full page scale, not shrunk down to fit the frame.
  const layoutScale = 1 / RENDER_SCALE;
  state.pageW = sourceCanvas.width * layoutScale;
  state.pageH = sourceCanvas.height * layoutScale;
  const offsetX = PASTEBOARD_MARGIN;
  const offsetY = PASTEBOARD_MARGIN;
  state.pageFit = { fitScale: layoutScale, offsetX, offsetY, sourceCanvas };
  applyFrameSize();

  // Build the full stacking order up front, bottom to top: base background
  // panels, then each image with any decorative shape detected on top of it
  // (e.g. a colored tag/badge over a photo), then text always on top. Knowing
  // the whole stack before cropping anything lets each element's crop punch a
  // transparent hole wherever something painted later covers it, instead of
  // baking in whatever the composited raster happens to show there.
  const layers = [];
  let z = 0;
  shapeResults.forEach((s, i) => {
    if (s.overlayImage === null) layers.push({ type: "shape", label: `Background ${i + 1}`, box: s.box, z: z++ });
  });
  imageBoxes.forEach((box, i) => {
    layers.push({ type: "image", label: `Image ${i + 1}`, box, z: z++ });
    shapeResults.forEach((s, si) => {
      if (s.overlayImage === i) layers.push({ type: "shape", label: `Background ${si + 1}`, box: s.box, z: z++ });
    });
  });
  textBoxes.forEach((box, i) => {
    layers.push({ type: "text", label: box.text ? box.text.slice(0, 40) : `Text ${i + 1}`, box, z: z++ });
  });

  function intersects(a, b) {
    return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
  }

  state.nextZ = 1;
  layers.forEach((layer) => {
    const holes = layers.filter((other) => other.z > layer.z && intersects(other.box, layer.box)).map((o) => o.box);
    addElement({
      type: layer.type,
      label: layer.label,
      sourceCanvas,
      box: layer.box,
      holes,
      fitScale: layoutScale,
      offsetX,
      offsetY,
      z: state.nextZ++,
    });
  });

  if (includeFullPageChk.checked) addFullPageLayer();

  renderLayerList();
  stageStatus.textContent = `Page ${pageNum}: ${state.elements.length} elements detected. Drag to rearrange.`;
}

// ---------- text extraction ----------
async function extractTextBlocks(page, viewport) {
  const textContent = await page.getTextContent();
  const items = [];

  for (const item of textContent.items) {
    if (!item.str || !item.str.trim()) continue;
    const tx = composeThenApply(item.transform, viewport.transform);
    const height = Math.hypot(tx[2], tx[3]);
    // item.width is already expressed in the SAME (unscaled) user-space units as
    // item.transform's translation (e,f) -- it must not be re-multiplied by the
    // transform's own font-size scale (tx[0]/tx[1]), only by the viewport's scale.
    // (Multiplying by the full composed scale double-counts font size and blows up
    // large headings quadratically relative to body text.)
    const localScale = Math.hypot(item.transform[0], item.transform[1]) || 1;
    const dirX = item.transform[0] / localScale;
    const dirY = item.transform[1] / localScale;
    const endDevice = applyPoint(
      [item.transform[4] + dirX * item.width, item.transform[5] + dirY * item.width],
      viewport.transform
    );
    const width = Math.hypot(endDevice[0] - tx[4], endDevice[1] - tx[5]);
    if (height <= 0 || width <= 0) continue;
    const x0 = tx[4];
    const y1 = tx[5]; // baseline y in device space
    const y0 = y1 - height;
    items.push({
      str: item.str,
      x0,
      y0,
      x1: x0 + width,
      y1: y0 + height,
      height,
      hasEOL: !!item.hasEOL,
    });
  }

  // group into lines using hasEOL, falling back to a y-jump if needed
  const lines = [];
  let cur = null;
  for (const it of items) {
    if (!cur) {
      cur = { items: [it], x0: it.x0, y0: it.y0, x1: it.x1, y1: it.y1 };
    } else {
      const sameLine = Math.abs(it.y0 - cur.y0) < cur.items[0].height * 0.5;
      if (sameLine) {
        cur.items.push(it);
        cur.x0 = Math.min(cur.x0, it.x0);
        cur.y0 = Math.min(cur.y0, it.y0);
        cur.x1 = Math.max(cur.x1, it.x1);
        cur.y1 = Math.max(cur.y1, it.y1);
      } else {
        lines.push(cur);
        cur = { items: [it], x0: it.x0, y0: it.y0, x1: it.x1, y1: it.y1 };
      }
    }
    if (it.hasEOL && cur) {
      lines.push(cur);
      cur = null;
    }
  }
  if (cur) lines.push(cur);

  for (const line of lines) {
    line.items.sort((a, b) => a.x0 - b.x0);
    line.text = line.items.map((i) => i.str).join(" ");
    line.height = line.y1 - line.y0;
  }

  // group consecutive lines into paragraph-ish blocks
  const blocks = [];
  let block = null;
  for (const line of lines) {
    if (!block) {
      block = { x0: line.x0, y0: line.y0, x1: line.x1, y1: line.y1, lines: [line] };
      continue;
    }
    const prev = block.lines[block.lines.length - 1];
    const gap = line.y0 - prev.y1;
    const avgHeight = (line.height + prev.height) / 2;
    const overlapX = Math.min(line.x1, prev.x1) - Math.max(line.x0, prev.x0);
    const sizeRatio = line.height / prev.height;
    const sameBlock =
      gap < Math.max(6, avgHeight * 0.6) &&
      overlapX > -avgHeight * 2 &&
      sizeRatio > 0.7 &&
      sizeRatio < 1.4;

    if (sameBlock) {
      block.lines.push(line);
      block.x0 = Math.min(block.x0, line.x0);
      block.y0 = Math.min(block.y0, line.y0);
      block.x1 = Math.max(block.x1, line.x1);
      block.y1 = Math.max(block.y1, line.y1);
    } else {
      blocks.push(block);
      block = { x0: line.x0, y0: line.y0, x1: line.x1, y1: line.y1, lines: [line] };
    }
  }
  if (block) blocks.push(block);

  return blocks
    .filter((b) => b.x1 - b.x0 > 6 && b.y1 - b.y0 > 6)
    .map((b) => ({
      x: b.x0 - 3,
      y: b.y0 - 2,
      width: b.x1 - b.x0 + 6,
      height: b.y1 - b.y0 + 4,
      text: b.lines.map((l) => l.text).join(" "),
    }));
}

// ---------- image extraction ----------
async function extractImageBoxes(page, viewport) {
  const opList = await page.getOperatorList();
  const OPS = pdfjsLib.OPS;
  const { fnArray, argsArray } = opList;
  const stack = [];
  let matrix = [1, 0, 0, 1, 0, 0];
  const boxes = [];

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    if (fn === OPS.save) {
      stack.push(matrix.slice());
    } else if (fn === OPS.restore) {
      matrix = stack.pop() || matrix;
    } else if (fn === OPS.transform) {
      matrix = composeThenApply(argsArray[i], matrix);
    } else if (
      fn === OPS.paintImageXObject ||
      fn === OPS.paintImageXObjectRepeat ||
      fn === OPS.paintInlineImageXObject ||
      fn === OPS.paintJpegXObject
    ) {
      const combined = composeThenApply(matrix, viewport.transform);
      const corners = [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ].map((p) => applyPoint(p, combined));
      const xs = corners.map((c) => c[0]);
      const ys = corners.map((c) => c[1]);
      const x0 = Math.min(...xs);
      const x1 = Math.max(...xs);
      const y0 = Math.min(...ys);
      const y1 = Math.max(...ys);
      if (x1 - x0 > 4 && y1 - y0 > 4) {
        boxes.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
      }
    }
  }
  return boxes;
}

// ---------- background shape extraction ----------
// Panels, color washes, and decorative shapes (a full-bleed color, a rounded
// stat-table background, etc.) aren't reliably exposed as distinct fill/stroke
// operators in these PDFs -- some are painted via image XObjects, some via
// annotations, some via mechanisms getOperatorList() doesn't surface at all. So
// instead of parsing the content stream, this looks directly at the final
// composited pixels: it downsamples the rendered page, clusters similar colors,
// and treats any large, solid, non-white color block as its own draggable
// background layer -- correct regardless of how the PDF actually paints it.
const BG_CELL = 16; // device px per sample cell
const BG_MIN_AREA_FRACTION = 0.03; // ignore colors covering less than 3% of the page
const BG_MIN_FILL_DENSITY = 0.5; // ignore scattered/irregular blobs -- require a solid-ish block
const BG_MAX_SHAPES = 6;

function extractBackgroundShapes(sourceCanvas, imageBoxes) {
  const cols = Math.max(1, Math.ceil(sourceCanvas.width / BG_CELL));
  const rows = Math.max(1, Math.ceil(sourceCanvas.height / BG_CELL));
  const cellCount = cols * rows;

  // Downscaling through drawImage acts as a cheap box-blur, smoothing text
  // glyphs and fine detail into the surrounding background color.
  const small = document.createElement("canvas");
  small.width = cols;
  small.height = rows;
  const sctx = small.getContext("2d", { willReadFrequently: true });
  sctx.drawImage(sourceCanvas, 0, 0, cols, rows);
  const data = sctx.getImageData(0, 0, cols, rows).data;

  // Quantize each cell's color so near-identical shades merge into one region.
  const keys = new Int32Array(cellCount);
  for (let i = 0; i < cellCount; i++) {
    const r = data[i * 4] >> 4,
      g = data[i * 4 + 1] >> 4,
      b = data[i * 4 + 2] >> 4;
    keys[i] = (r << 8) | (g << 4) | b;
  }

  // Flood-fill into 4-connected components of matching color, so a background
  // panel is only compared against its own contiguous shape -- not diluted by a
  // few similarly-toned pixels elsewhere on the page (e.g. a photo highlight).
  const visited = new Uint8Array(cellCount);
  const candidates = [];
  const stack = [];
  for (let start = 0; start < cellCount; start++) {
    if (visited[start]) continue;
    const key = keys[start];
    visited[start] = 1;
    stack.push(start);
    let count = 0,
      minX = cols,
      maxX = 0,
      minY = rows,
      maxY = 0,
      rSum = 0,
      gSum = 0,
      bSum = 0;
    while (stack.length) {
      const idx = stack.pop();
      const gx = idx % cols;
      const gy = (idx / cols) | 0;
      count++;
      rSum += data[idx * 4];
      gSum += data[idx * 4 + 1];
      bSum += data[idx * 4 + 2];
      if (gx < minX) minX = gx;
      if (gx > maxX) maxX = gx;
      if (gy < minY) minY = gy;
      if (gy > maxY) maxY = gy;
      if (gx > 0 && !visited[idx - 1] && keys[idx - 1] === key) {
        visited[idx - 1] = 1;
        stack.push(idx - 1);
      }
      if (gx < cols - 1 && !visited[idx + 1] && keys[idx + 1] === key) {
        visited[idx + 1] = 1;
        stack.push(idx + 1);
      }
      if (gy > 0 && !visited[idx - cols] && keys[idx - cols] === key) {
        visited[idx - cols] = 1;
        stack.push(idx - cols);
      }
      if (gy < rows - 1 && !visited[idx + cols] && keys[idx + cols] === key) {
        visited[idx + cols] = 1;
        stack.push(idx + cols);
      }
    }

    const areaFraction = count / cellCount;
    const bboxW = maxX - minX + 1;
    const bboxH = maxY - minY + 1;
    const fillDensity = count / (bboxW * bboxH);
    const r = Math.round(rSum / count);
    const g = Math.round(gSum / count);
    const b = Math.round(bSum / count);
    if (r > 250 && g > 250 && b > 250) continue; // plain white page background, nothing to extract

    if (areaFraction < BG_MIN_AREA_FRACTION || fillDensity < BG_MIN_FILL_DENSITY) continue;

    const box = { x: minX * BG_CELL, y: minY * BG_CELL, width: bboxW * BG_CELL, height: bboxH * BG_CELL };
    const boxArea = box.width * box.height;

    // Skip a candidate that's mostly just the inside of a photo (e.g. a patch of
    // similarly-toned pixels within it) rather than a genuine page background
    // panel. Distinguishing a deliberate flat graphic layered on a photo (like a
    // tag or badge) from ordinary photo texture isn't reliable from pixels alone,
    // so this only extracts backgrounds that live outside any detected photo.
    const containedByImage = imageBoxes.some((img) => {
      const ix0 = Math.max(box.x, img.x);
      const iy0 = Math.max(box.y, img.y);
      const ix1 = Math.min(box.x + box.width, img.x + img.width);
      const iy1 = Math.min(box.y + box.height, img.y + img.height);
      const overlapArea = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
      return overlapArea / boxArea > 0.5;
    });
    if (containedByImage) continue;

    candidates.push({ box, areaFraction });
  }

  candidates.sort((a, b) => b.areaFraction - a.areaFraction);
  return candidates.slice(0, BG_MAX_SHAPES).map((c) => ({ box: c.box, overlayImage: null }));
}

// ---------- element management ----------
function addElement({ type, label, sourceCanvas, box, holes, fitScale, offsetX, offsetY, z, id }) {
  const sx = Math.max(0, box.x);
  const sy = Math.max(0, box.y);
  const sw = Math.min(sourceCanvas.width - sx, box.width);
  const sh = Math.min(sourceCanvas.height - sy, box.height);
  if (sw <= 0 || sh <= 0) return null;

  const crop = document.createElement("canvas");
  crop.width = Math.max(1, Math.round(sw));
  crop.height = Math.max(1, Math.round(sh));
  const cropCtx = crop.getContext("2d");
  cropCtx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, crop.width, crop.height);

  // Punch out anything painted later that overlaps this element's box -- that
  // content already gets its own correctly-cropped element, so leaving it in
  // here too would just duplicate it (e.g. a paragraph baked into the page
  // background panel behind it, or a title baked into the photo behind it).
  (holes || []).forEach((hole) => {
    const hx0 = Math.max(sx, hole.x);
    const hy0 = Math.max(sy, hole.y);
    const hx1 = Math.min(sx + sw, hole.x + hole.width);
    const hy1 = Math.min(sy + sh, hole.y + hole.height);
    if (hx1 > hx0 && hy1 > hy0) {
      cropCtx.clearRect(hx0 - sx, hy0 - sy, hx1 - hx0, hy1 - hy0);
    }
  });

  const x = offsetX + sx * fitScale;
  const y = offsetY + sy * fitScale;
  const w = sw * fitScale;
  const h = sh * fitScale;

  const el = {
    id: id || `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    type,
    label,
    canvas: crop,
    x,
    y,
    w,
    h,
    origX: x,
    origY: y,
    origW: w,
    origH: h,
    visible: true,
    groupId: null,
    z,
  };

  const dom = document.createElement("div");
  dom.className = "element";
  dom.appendChild(crop);
  const handle = document.createElement("div");
  handle.className = "resize-handle";
  handle.hidden = true;
  dom.appendChild(handle);
  stage.appendChild(dom);
  el.dom = dom;
  el.handle = handle;

  applyElementStyle(el);
  attachDragHandlers(el);
  attachResizeHandlers(el);

  state.elements.push(el);
  return el;
}

function applyElementStyle(el) {
  el.dom.style.left = `${el.x}px`;
  el.dom.style.top = `${el.y}px`;
  el.dom.style.width = `${el.w}px`;
  el.dom.style.height = `${el.h}px`;
  el.dom.style.zIndex = String(el.z);
  el.dom.hidden = !el.visible;
}

function addFullPageLayer() {
  if (state.fullPageEl) return;
  const { sourceCanvas } = state.pageFit;
  const el = addElement({
    id: "full-page",
    type: "page",
    label: "Full page (background)",
    sourceCanvas,
    box: { x: 0, y: 0, width: sourceCanvas.width, height: sourceCanvas.height },
    fitScale: state.pageFit.fitScale,
    offsetX: state.pageFit.offsetX,
    offsetY: state.pageFit.offsetY,
    z: 0,
  });
  state.fullPageEl = el;
}

function removeFullPageLayer() {
  if (!state.fullPageEl) return;
  state.fullPageEl.dom.remove();
  state.elements = state.elements.filter((e) => e !== state.fullPageEl);
  state.selectedIds.delete(state.fullPageEl.id);
  state.fullPageEl = null;
}

function clearElements() {
  state.elements.forEach((el) => el.dom.remove());
  state.elements = [];
  state.selectedIds.clear();
  state.fullPageEl = null;
}

function getSelected() {
  return state.elements.filter((el) => state.selectedIds.has(el.id));
}

function groupMembers(id) {
  const el = state.elements.find((e) => e.id === id);
  if (!el || !el.groupId) return [id];
  return state.elements.filter((e) => e.groupId === el.groupId).map((e) => e.id);
}

function selectOnly(id) {
  state.selectedIds.clear();
  if (id) groupMembers(id).forEach((mid) => state.selectedIds.add(mid));
  refreshSelectionUI();
}

function toggleSelect(id) {
  const members = groupMembers(id);
  const allSelected = members.every((mid) => state.selectedIds.has(mid));
  members.forEach((mid) => (allSelected ? state.selectedIds.delete(mid) : state.selectedIds.add(mid)));
  refreshSelectionUI();
}

function refreshSelectionUI() {
  state.elements.forEach((el) => {
    el.dom.classList.toggle("selected", state.selectedIds.has(el.id));
    el.handle.hidden = !(state.selectedIds.size === 1 && state.selectedIds.has(el.id));
  });
  const selCount = state.selectedIds.size;
  btnGroup.disabled = selCount < 2;
  btnUngroup.disabled = !getSelected().some((el) => el.groupId);
  btnFront.disabled = selCount === 0;
  btnBack.disabled = selCount === 0;
  btnForward.disabled = selCount !== 1;
  btnBackward.disabled = selCount !== 1;
  updateGroupOverlay();
  renderLayerList();
}

function hashColor(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  return `hsl(${hash % 360}, 65%, 50%)`;
}

// ---------- grouping ----------
btnGroup.addEventListener("click", () => {
  if (state.selectedIds.size < 2) return;
  const gid = `grp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  state.elements.forEach((el) => {
    if (state.selectedIds.has(el.id)) el.groupId = gid;
  });
  refreshSelectionUI();
});

btnUngroup.addEventListener("click", () => {
  const gids = new Set(getSelected().map((el) => el.groupId).filter(Boolean));
  if (!gids.size) return;
  state.elements.forEach((el) => {
    if (gids.has(el.groupId)) el.groupId = null;
  });
  refreshSelectionUI();
});

// ---------- group bounding-box overlay + resize ----------
function selectionBounds(sel) {
  return {
    minX: Math.min(...sel.map((e) => e.x)),
    minY: Math.min(...sel.map((e) => e.y)),
    maxX: Math.max(...sel.map((e) => e.x + e.w)),
    maxY: Math.max(...sel.map((e) => e.y + e.h)),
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
  const startStates = sel.map((e) => ({ el: e, x: e.x, y: e.y, w: e.w, h: e.h }));
  groupResizeHandle.setPointerCapture(evt.pointerId);

  function onMove(mv) {
    const p = stagePoint(mv);
    let newW = Math.max(8, startW + (p.x - start.x));
    let newH = Math.max(8, startH + (p.y - start.y));
    if (mv.shiftKey) {
      const s = Math.max(newW / startW, newH / startH);
      newW = startW * s;
      newH = startH * s;
    }
    const scaleX = newW / startW;
    const scaleY = newH / startH;
    startStates.forEach(({ el, x, y, w, h }) => {
      el.x = minX + (x - minX) * scaleX;
      el.y = minY + (y - minY) * scaleY;
      el.w = w * scaleX;
      el.h = h * scaleY;
      applyElementStyle(el);
    });
    updateGroupOverlay();
  }
  function onUp() {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  }
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
});

// ---------- z-order ----------
function bringSelectionToFront() {
  const sel = getSelected().sort((a, b) => a.z - b.z);
  if (!sel.length) return;
  sel.forEach(bringToFront);
  renderLayerList();
}
function sendSelectionToBack() {
  const sel = getSelected().sort((a, b) => b.z - a.z);
  if (!sel.length) return;
  const minZ = Math.min(...state.elements.map((e) => e.z));
  sel.forEach((el, i) => {
    el.z = minZ - 1 - i;
    applyElementStyle(el);
  });
  renderLayerList();
}
function bringSelectionForward() {
  if (state.selectedIds.size !== 1) return;
  const el = getSelected()[0];
  const higher = state.elements.filter((e) => e.z > el.z).sort((a, b) => a.z - b.z)[0];
  if (!higher) return;
  [el.z, higher.z] = [higher.z, el.z];
  applyElementStyle(el);
  applyElementStyle(higher);
  renderLayerList();
}
function sendSelectionBackward() {
  if (state.selectedIds.size !== 1) return;
  const el = getSelected()[0];
  const lower = state.elements.filter((e) => e.z < el.z).sort((a, b) => b.z - a.z)[0];
  if (!lower) return;
  [el.z, lower.z] = [lower.z, el.z];
  applyElementStyle(el);
  applyElementStyle(lower);
  renderLayerList();
}
btnFront.addEventListener("click", bringSelectionToFront);
btnBack.addEventListener("click", sendSelectionToBack);
btnForward.addEventListener("click", bringSelectionForward);
btnBackward.addEventListener("click", sendSelectionBackward);

function bringToFront(el) {
  el.z = state.nextZ++;
  el.dom.style.zIndex = String(el.z);
}

// ---------- drag & rubber-band select ----------
function stagePoint(evt) {
  const rect = stage.getBoundingClientRect();
  return {
    x: (evt.clientX - rect.left) / state.uiScale,
    y: (evt.clientY - rect.top) / state.uiScale,
  };
}

function attachDragHandlers(el) {
  el.dom.addEventListener("pointerdown", (evt) => {
    if (evt.target === el.handle) return;
    evt.stopPropagation();
    const shift = evt.shiftKey;
    if (!state.selectedIds.has(el.id)) {
      if (shift) toggleSelect(el.id);
      else selectOnly(el.id);
    }
    if (!state.selectedIds.has(el.id)) return;

    const moving = getSelected();
    moving.forEach(bringToFront);
    const start = stagePoint(evt);
    const startPositions = moving.map((m) => ({ el: m, x: m.x, y: m.y }));
    el.dom.classList.add("dragging");
    el.dom.setPointerCapture(evt.pointerId);

    function onMove(mv) {
      const p = stagePoint(mv);
      const dx = p.x - start.x;
      const dy = p.y - start.y;
      startPositions.forEach(({ el: m, x, y }) => {
        m.x = x + dx;
        m.y = y + dy;
        applyElementStyle(m);
      });
      updateGroupOverlay();
    }
    function onUp() {
      el.dom.classList.remove("dragging");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
}

function attachResizeHandlers(el) {
  el.handle.addEventListener("pointerdown", (evt) => {
    evt.stopPropagation();
    const start = stagePoint(evt);
    const startW = el.w;
    const startH = el.h;
    const aspect = startW / startH;
    el.handle.setPointerCapture(evt.pointerId);

    function onMove(mv) {
      const p = stagePoint(mv);
      let newW = Math.max(8, startW + (p.x - start.x));
      let newH = Math.max(8, startH + (p.y - start.y));
      if (mv.shiftKey) {
        newH = newW / aspect;
      }
      el.w = newW;
      el.h = newH;
      applyElementStyle(el);
    }
    function onUp() {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
}

// rubber-band selection on empty stage area
let bandStart = null;
stage.addEventListener("pointerdown", (evt) => {
  if (evt.target !== stage) return;
  bandStart = stagePoint(evt);
  selectionBox.hidden = false;
  selectionBox.style.left = `${bandStart.x}px`;
  selectionBox.style.top = `${bandStart.y}px`;
  selectionBox.style.width = "0px";
  selectionBox.style.height = "0px";
  if (!evt.shiftKey) selectOnly(null);

  function onMove(mv) {
    const p = stagePoint(mv);
    const x0 = Math.min(bandStart.x, p.x);
    const y0 = Math.min(bandStart.y, p.y);
    const x1 = Math.max(bandStart.x, p.x);
    const y1 = Math.max(bandStart.y, p.y);
    selectionBox.style.left = `${x0}px`;
    selectionBox.style.top = `${y0}px`;
    selectionBox.style.width = `${x1 - x0}px`;
    selectionBox.style.height = `${y1 - y0}px`;
  }
  function onUp(up) {
    const p = stagePoint(up);
    const x0 = Math.min(bandStart.x, p.x);
    const y0 = Math.min(bandStart.y, p.y);
    const x1 = Math.max(bandStart.x, p.x);
    const y1 = Math.max(bandStart.y, p.y);
    if (x1 - x0 > 3 || y1 - y0 > 3) {
      state.elements.forEach((el) => {
        if (!el.visible) return;
        const intersects = el.x < x1 && el.x + el.w > x0 && el.y < y1 && el.y + el.h > y0;
        if (intersects) state.selectedIds.add(el.id);
      });
      refreshSelectionUI();
    }
    selectionBox.hidden = true;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  }
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
});

// keyboard: delete/hide + nudge
window.addEventListener("keydown", (evt) => {
  if (document.activeElement && ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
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
    return;
  }

  const step = evt.shiftKey ? 10 : 1;
  let dx = 0,
    dy = 0;
  if (evt.key === "ArrowLeft") dx = -step;
  else if (evt.key === "ArrowRight") dx = step;
  else if (evt.key === "ArrowUp") dy = -step;
  else if (evt.key === "ArrowDown") dy = step;
  else return;
  evt.preventDefault();
  selected.forEach((el) => {
    el.x += dx;
    el.y += dy;
    applyElementStyle(el);
  });
  updateGroupOverlay();
});

// ---------- layer panel ----------
function renderLayerList() {
  layerListEl.innerHTML = "";
  const sorted = [...state.elements].sort((a, b) => b.z - a.z);
  for (const el of sorted) {
    const row = document.createElement("div");
    row.className = "layer-row";
    if (state.selectedIds.has(el.id)) row.classList.add("selected");
    if (!el.visible) row.classList.add("hidden-layer");
    row.style.borderLeftColor = el.groupId ? hashColor(el.groupId) : "transparent";

    const thumb = document.createElement("img");
    thumb.className = "thumb";
    thumb.src = el.canvas.toDataURL("image/png");
    row.appendChild(thumb);

    const label = document.createElement("span");
    label.className = "label";
    const typeLabel =
      el.type === "text" ? "Text" : el.type === "image" ? "Image" : el.type === "shape" ? "Shape" : "Page";
    label.textContent = `${typeLabel}: ${el.label}`;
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
    });
    row.appendChild(eye);

    row.addEventListener("click", (e) => {
      if (e.shiftKey) toggleSelect(el.id);
      else selectOnly(el.id);
      bringToFront(el);
    });

    layerListEl.appendChild(row);
  }
}

// ---------- reset / save / load ----------
resetLayoutBtn.addEventListener("click", () => {
  if (!state.elements.length) return;
  if (!confirm("Reset all elements back to their original page positions?")) return;
  state.elements.forEach((el) => {
    el.x = el.origX;
    el.y = el.origY;
    el.w = el.origW;
    el.h = el.origH;
    el.visible = true;
    applyElementStyle(el);
  });
  state.selectedIds.clear();
  refreshSelectionUI();
});

saveLayoutBtn.addEventListener("click", () => {
  if (!state.elements.length) return;
  const data = {
    version: 1,
    page: state.pageNum,
    bgColor: bgColorInput.value,
    outputW: state.outputW,
    outputH: state.outputH,
    windowX: state.windowX,
    windowY: state.windowY,
    elements: state.elements.map((el) => ({
      id: el.id,
      type: el.type,
      label: el.label,
      x: el.x,
      y: el.y,
      w: el.w,
      h: el.h,
      z: el.z,
      visible: el.visible,
      groupId: el.groupId || null,
      image: el.canvas.toDataURL("image/png"),
    })),
  };
  const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `layout-page${state.pageNum}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

layoutInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const text = await file.text();
  const data = JSON.parse(text);
  clearElements();
  bgColorInput.value = data.bgColor || "#ffffff";
  cropWindow.style.background = bgColorInput.value;
  if (data.outputW && data.outputH) {
    state.outputW = data.outputW;
    state.outputH = data.outputH;
    const match = Object.entries(FRAME_PRESETS).find(([, p]) => p.w === data.outputW && p.h === data.outputH);
    if (match) frameSizeSelect.value = match[0];
  }
  state.windowX = typeof data.windowX === "number" ? data.windowX : PASTEBOARD_MARGIN;
  state.windowY = typeof data.windowY === "number" ? data.windowY : PASTEBOARD_MARGIN;
  applyFrameSize();

  for (const spec of data.elements) {
    const img = await loadImage(spec.image);
    const crop = document.createElement("canvas");
    crop.width = img.naturalWidth;
    crop.height = img.naturalHeight;
    crop.getContext("2d").drawImage(img, 0, 0);

    const dom = document.createElement("div");
    dom.className = "element";
    dom.appendChild(crop);
    const handle = document.createElement("div");
    handle.className = "resize-handle";
    handle.hidden = true;
    dom.appendChild(handle);
    stage.appendChild(dom);

    const el = {
      id: spec.id,
      type: spec.type,
      label: spec.label,
      canvas: crop,
      x: spec.x,
      y: spec.y,
      w: spec.w,
      h: spec.h,
      origX: spec.x,
      origY: spec.y,
      origW: spec.w,
      origH: spec.h,
      visible: spec.visible,
      z: spec.z,
      groupId: spec.groupId || null,
      dom,
      handle,
    };
    applyElementStyle(el);
    attachDragHandlers(el);
    attachResizeHandlers(el);
    state.elements.push(el);
    if (spec.id === "full-page") state.fullPageEl = el;
    state.nextZ = Math.max(state.nextZ, el.z + 1);
  }
  renderLayerList();
  stageStatus.textContent = `Loaded saved layout (${state.elements.length} elements).`;
  layoutInput.value = "";
});

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

// ---------- export ----------
exportPngBtn.addEventListener("click", () => {
  if (!state.elements.length) {
    alert("Load a PDF first.");
    return;
  }
  const out = document.createElement("canvas");
  out.width = state.outputW;
  out.height = state.outputH;
  const ctx = out.getContext("2d");
  ctx.fillStyle = bgColorInput.value;
  ctx.fillRect(0, 0, state.outputW, state.outputH);

  const visible = state.elements.filter((el) => el.visible).sort((a, b) => a.z - b.z);
  for (const el of visible) {
    ctx.drawImage(el.canvas, el.x - state.windowX, el.y - state.windowY, el.w, el.h);
  }

  out.toBlob((blob) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `background-page${state.pageNum}.png`;
    a.click();
    URL.revokeObjectURL(url);
  }, "image/png");
});

// ---------- responsive stage scaling ----------
function fitStage() {
  const wrapRect = stageWrap.getBoundingClientRect();
  const availW = wrapRect.width - 40;
  const availH = wrapRect.height - 80;
  const scale = Math.min(availW / workspaceW(), availH / workspaceH(), 1);
  state.uiScale = scale;
  stage.style.transform = `scale(${scale})`;
  stageOuter.style.width = `${workspaceW() * scale}px`;
  stageOuter.style.height = `${workspaceH() * scale}px`;
}
window.addEventListener("resize", fitStage);
fitStage();

// click empty area clears selection handled by rubber-band handler above (zero-size band = clear)
