"""Slice a PDF page into paint units and organise them into a visual-object tree.

A *unit* is one painting operator in the page's content (a filled/stroked path,
an image, a text run). Units are the atoms; the tree groups them into the
objects a designer would grab (a tag with its text, a table with its rows).
Every unit remembers which stream it lives in and its byte span, so any subset
can be rendered by splicing the streams (see render.py).

Coordinates: all bboxes/polygons are in page space, points, y-down (matching
PyMuPDF's page coordinate system).
"""
import math
from collections import Counter

import fitz

from contentstream import instructions

PATH_PAINT_OPS = {"f", "F", "f*", "B", "B*", "b", "b*", "S", "s"}
TEXT_SHOW_OPS = {"Tj", "TJ", "'", '"'}
FULL_BLEED_FRACTION = 0.5  # an image/panel covering this much of the page never adopts children
PAGE_BG_FRACTION = 0.9


# ---------- matrix helpers (PDF row-vector convention: p' = p * M) ----------
def mmul(a, b):
    return (
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    )


def mapply(m, x, y):
    return (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])


def bbox_of(points):
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    return (min(xs), min(ys), max(xs), max(ys))


def bbox_inter(a, b):
    if a is None:
        return b
    if b is None:
        return a
    return (max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3]))


def bbox_area(b):
    return max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])


def bbox_contains(outer, inner, frac=0.9):
    ai = bbox_area(inner)
    if ai <= 0:
        return False
    return bbox_area(bbox_inter(outer, inner)) / ai >= frac


def bbox_touch(a, b, gap=2.0):
    return a[0] <= b[2] + gap and b[0] <= a[2] + gap and a[1] <= b[3] + gap and b[1] <= a[3] + gap


def poly_area(poly):
    s = 0.0
    for i in range(len(poly)):
        x0, y0 = poly[i]
        x1, y1 = poly[(i + 1) % len(poly)]
        s += x0 * y1 - x1 * y0
    return abs(s) / 2


def flatten_bezier(p0, p1, p2, p3, steps=6):
    pts = []
    for i in range(1, steps + 1):
        t = i / steps
        mt = 1 - t
        x = mt**3 * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t**3 * p3[0]
        y = mt**3 * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t**3 * p3[1]
        pts.append((x, y))
    return pts


def color_to_hex(comps):
    if not comps:
        return "#000000"
    if len(comps) == 1:
        g = comps[0]
        r, g, b = g, g, g
    elif len(comps) == 4:
        c, m, y, k = comps
        r, g, b = (1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)
    else:
        r, g, b = comps[:3]
    clamp = lambda v: max(0, min(255, int(round(v * 255))))
    return "#%02x%02x%02x" % (clamp(r), clamp(g), clamp(b))


# ---------- image opacity ----------
def image_opaque_extent(doc, xref, cache):
    """(fx0, fy0, fx1, fy1, has_alpha): opaque sub-rectangle of the image in unit-square
    coordinates (PDF convention: y=0 is the bottom row). None means fully opaque."""
    if xref in cache:
        return cache[xref]
    result = None
    try:
        kind, val = doc.xref_get_key(xref, "SMask")
        if kind == "xref":
            sm = int(val.split()[0])
            pix = fitz.Pixmap(doc, sm)
            import numpy as np

            a = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)[:, :, 0]
            rows = np.where(a.max(axis=1) > 8)[0]
            cols = np.where(a.max(axis=0) > 8)[0]
            if len(rows) and len(cols):
                h, w = a.shape
                # image row 0 is the top edge, i.e. unit-square y = 1
                result = (cols[0] / w, 1 - (rows[-1] + 1) / h, (cols[-1] + 1) / w, 1 - rows[0] / h, True)
            else:
                result = (0, 0, 0, 0, True)
    except Exception:
        result = None
    cache[xref] = result
    return result


# ---------- font visibility ----------
def _is_blank_type3(doc, font_xref):
    """Canva-style invisible text layer: a Type3 font whose glyph procs draw nothing."""
    try:
        if doc.xref_get_key(font_xref, "Subtype")[1] != "/Type3":
            return False
        procs = doc.xref_get_key(font_xref, "CharProcs")
        if procs[0] != "dict":
            return False
        # Parse "<</a 12 0 R /b 13 0 R>>" -> xrefs
        import re

        refs = [int(m) for m in re.findall(r"(\d+) 0 R", procs[1])]
        for xr in refs[:12]:
            content = doc.xref_stream(xr) or b""
            ops = [t.value for _, t, _ in instructions(content)]
            if any(op not in ("d0", "d1") for op in ops):
                return False
        return True
    except Exception:
        return False


# ---------- the parser ----------
class _State:
    __slots__ = ("ctm", "clip", "fill", "stroke", "font", "size", "tr")

    def __init__(self, ctm, clip):
        self.ctm = ctm
        self.clip = clip
        self.fill = [0.0]
        self.stroke = [0.0]
        self.font = None
        self.size = 0.0
        self.tr = 0

    def copy(self):
        s = _State(self.ctm, self.clip)
        s.fill, s.stroke, s.font, s.size, s.tr = self.fill, self.stroke, self.font, self.size, self.tr
        return s


class PageParser:
    def __init__(self, doc, page):
        self.doc = doc
        self.page = page
        self.units = []
        self.font_visible = {}
        self.form_uses = Counter()
        self.streams = {}  # xref -> raw bytes
        self.image_cache = {}

    def _resources_of(self, xref):
        """Resolve the /Resources dict of a stream (or the page) to a dict of name -> xref."""
        return xref

    def _lookup(self, res_xref, category, name):
        """Return the xref of /Resources/<category>/<name>, resolving indirect refs."""
        kind, val = self.doc.xref_get_key(res_xref, f"Resources/{category}/{name}")
        if kind == "xref":
            return int(val.split()[0])
        return None

    def run(self):
        page = self.page
        base = tuple(page.transformation_matrix)  # PDF user space -> page space (y-down)
        page_rect = page.rect
        clip0 = (page_rect.x0, page_rect.y0, page_rect.x1, page_rect.y1)

        # A page's content can be split across several streams that form one
        # logical stream; concatenate them (with a newline) for parsing but
        # remember the boundaries so splices go to the right xref.
        content_xrefs = page.get_contents()
        self._precount_forms(page.xref, content_xrefs)
        st = _State(base, clip0)
        for xref in content_xrefs:
            data = self.doc.xref_stream(xref) or b""
            self.streams[xref] = data
            st = self._parse_stream(data, xref, page.xref, st, depth=0)
        self._finalise()
        return self.units

    def _precount_forms(self, res_xref, xrefs, seen=None):
        seen = seen if seen is not None else set()
        for xref in xrefs:
            data = self.doc.xref_stream(xref) or b""
            for operands, tok, _ in instructions(data):
                if tok.value == "Do" and operands and operands[0].kind == "name":
                    fx = self._lookup(res_xref, "XObject", operands[0].value)
                    if fx is None:
                        continue
                    if self.doc.xref_get_key(fx, "Subtype")[1] == "/Form":
                        self.form_uses[fx] += 1
                        if fx not in seen:
                            seen.add(fx)
                            self._precount_forms(fx, [fx], seen)

    def _parse_stream(self, data, xref, res_xref, st, depth):
        stack = []
        path = []  # list of subpaths (lists of points in page space)
        cur = []
        start_pt = None
        pending_clip = False
        text_matrix = None
        line_matrix = None
        fill_cs_n = None

        def end_path(painted_bbox=None):
            nonlocal pending_clip, path, cur
            if cur:
                path.append(cur)
            if pending_clip:
                pts = [p for sp in path for p in sp]
                if pts:
                    st.clip = bbox_inter(st.clip, bbox_of(pts))
                pending_clip = False
            path = []
            cur = []

        for operands, tok, ostart in instructions(data):
            op = tok.value
            nums = [o.value for o in operands if o.kind == "num"]
            if op == "q":
                stack.append(st.copy())
            elif op == "Q":
                if stack:
                    st = stack.pop()
            elif op == "cm" and len(nums) == 6:
                st.ctm = mmul(tuple(nums), st.ctm)
            elif op == "m" and len(nums) == 2:
                if cur:
                    path.append(cur)
                start_pt = mapply(st.ctm, nums[0], nums[1])
                cur = [start_pt]
            elif op == "l" and len(nums) == 2:
                cur.append(mapply(st.ctm, nums[0], nums[1]))
            elif op in ("c", "v", "y"):
                if not cur:
                    cur = [mapply(st.ctm, nums[0], nums[1])]
                p0 = cur[-1]
                if op == "c" and len(nums) == 6:
                    p1, p2, p3 = (mapply(st.ctm, nums[0], nums[1]), mapply(st.ctm, nums[2], nums[3]), mapply(st.ctm, nums[4], nums[5]))
                elif op == "v" and len(nums) == 4:
                    p1 = p0
                    p2, p3 = mapply(st.ctm, nums[0], nums[1]), mapply(st.ctm, nums[2], nums[3])
                elif op == "y" and len(nums) == 4:
                    p1, p3 = mapply(st.ctm, nums[0], nums[1]), mapply(st.ctm, nums[2], nums[3])
                    p2 = p3
                else:
                    continue
                cur.extend(flatten_bezier(p0, p1, p2, p3))
            elif op == "h":
                if cur:
                    path.append(cur)
                    cur = []
            elif op == "re" and len(nums) == 4:
                x, y, w, h = nums
                if cur:
                    path.append(cur)
                cur = [mapply(st.ctm, x, y), mapply(st.ctm, x + w, y), mapply(st.ctm, x + w, y + h), mapply(st.ctm, x, y + h)]
                path.append(cur)
                cur = []
            elif op in ("W", "W*"):
                pending_clip = True
            elif op == "n":
                end_path()
            elif op in PATH_PAINT_OPS:
                if cur:
                    path.append(cur)
                    cur = []
                subpaths = [sp for sp in path if len(sp) >= 2]
                pts = [p for sp in subpaths for p in sp]
                if pts:
                    raw_bbox = bbox_of(pts)
                    bbox = bbox_inter(raw_bbox, st.clip)
                    if bbox_area(bbox) > 0 or op in ("S", "s"):
                        is_stroke = op in ("S", "s")
                        color = st.stroke if is_stroke else st.fill
                        self.units.append(
                            dict(
                                kind="path",
                                op=op,
                                stream=xref,
                                span=(tok.start, tok.end),
                                ostart=ostart,
                                bbox=bbox,
                                raw_bbox=raw_bbox,
                                subpaths=subpaths,
                                color=color_to_hex(color),
                                npts=len(pts),
                                stroke=is_stroke,
                            )
                        )
                end_path()
            elif op in ("g", "rg", "k", "sc", "scn"):
                if nums:
                    st.fill = nums
            elif op in ("G", "RG", "K", "SC", "SCN"):
                if nums:
                    st.stroke = nums
            elif op == "cs":
                pass
            elif op == "Do" and operands and operands[0].kind == "name":
                name = operands[0].value
                fx = self._lookup(res_xref, "XObject", name)
                if fx is None:
                    continue
                subtype = self.doc.xref_get_key(fx, "Subtype")[1]
                if subtype == "/Image":
                    # A PNG cutout with transparent padding is placed by its full
                    # rectangle; use the opaque part of its soft mask as the box.
                    ext = image_opaque_extent(self.doc, fx, self.image_cache)
                    ux0, uy0, ux1, uy1 = (0, 0, 1, 1) if ext is None else ext[:4]
                    corners = [mapply(st.ctm, x, y) for x, y in ((ux0, uy0), (ux1, uy0), (ux1, uy1), (ux0, uy1))]
                    raw_bbox = bbox_of(corners)
                    bbox = bbox_inter(raw_bbox, st.clip)
                    if bbox_area(bbox) > 1:
                        w = self.doc.xref_get_key(fx, "Width")[1]
                        h = self.doc.xref_get_key(fx, "Height")[1]
                        self.units.append(
                            dict(kind="image", op=name, stream=xref, span=(ostart, tok.end), ostart=ostart, bbox=bbox, raw_bbox=raw_bbox, subpaths=[corners], color=None, npts=4, image_size=(int(w), int(h)), xref=fx, has_alpha=ext is not None)
                        )
                elif subtype == "/Form":
                    if self.form_uses[fx] > 1 or depth > 8:
                        # Drawn more than once: byte-splicing inside it would be ambiguous, keep it atomic.
                        bb = self._form_bbox(fx, st)
                        if bb is not None and bbox_area(bb) > 1:
                            self.units.append(dict(kind="form", op=name, stream=xref, span=(ostart, tok.end), ostart=ostart, bbox=bb, raw_bbox=bb, subpaths=[], color=None, npts=4, xref=fx))
                    else:
                        inner = st.copy()
                        mkind, mval = self.doc.xref_get_key(fx, "Matrix")
                        if mkind == "array":
                            m = tuple(float(v) for v in mval.strip("[]").split())
                            if len(m) == 6:
                                inner.ctm = mmul(m, inner.ctm)
                        bb = self._form_bbox(fx, inner, apply_matrix=False)
                        if bb is not None:
                            inner.clip = bbox_inter(inner.clip, bb)
                        fdata = self.doc.xref_stream(fx) or b""
                        self.streams[fx] = fdata
                        self._parse_stream(fdata, fx, fx, inner, depth + 1)
            elif op == "BI":
                # inline image: treat as an image unit covering the unit square
                corners = [mapply(st.ctm, x, y) for x, y in ((0, 0), (1, 0), (1, 1), (0, 1))]
                raw_bbox = bbox_of(corners)
                bbox = bbox_inter(raw_bbox, st.clip)
                if bbox_area(bbox) > 1:
                    self.units.append(dict(kind="image", op="BI", stream=xref, span=(tok.start, tok.end), ostart=tok.start, bbox=bbox, raw_bbox=raw_bbox, subpaths=[corners], color=None, npts=4))
            elif op == "sh":
                bb = st.clip
                if bb and bbox_area(bb) > 1:
                    self.units.append(dict(kind="shading", op="sh", stream=xref, span=(ostart, tok.end), ostart=ostart, bbox=bb, raw_bbox=bb, subpaths=[], color=None, npts=4))
            # ----- text -----
            elif op == "BT":
                text_matrix = line_matrix = (1, 0, 0, 1, 0, 0)
            elif op == "ET":
                text_matrix = line_matrix = None
            elif op == "Tf" and operands:
                if operands[0].kind == "name":
                    st.font = self._lookup(res_xref, "Font", operands[0].value)
                    if st.font is not None and st.font not in self.font_visible:
                        self.font_visible[st.font] = not _is_blank_type3(self.doc, st.font)
                st.size = nums[-1] if nums else st.size
            elif op == "Tr" and nums:
                st.tr = int(nums[0])
            elif op == "Tm" and len(nums) == 6:
                text_matrix = line_matrix = tuple(nums)
            elif op == "Td" and len(nums) == 2:
                if line_matrix is not None:
                    line_matrix = mmul((1, 0, 0, 1, nums[0], nums[1]), line_matrix)
                    text_matrix = line_matrix
            elif op == "TD" and len(nums) == 2:
                if line_matrix is not None:
                    line_matrix = mmul((1, 0, 0, 1, nums[0], nums[1]), line_matrix)
                    text_matrix = line_matrix
            elif op == "T*":
                pass
            elif op in TEXT_SHOW_OPS:
                if st.font is None or not self.font_visible.get(st.font, True) or text_matrix is None or st.tr in (3, 7):
                    continue
                # Rough extent: advance = 0.5em per byte. Good enough to place/select; the
                # renderer draws the real glyphs.
                nbytes = 0
                for o in operands:
                    if o.kind == "str":
                        nbytes += len(o.value)
                    elif o.kind == "arr":
                        nbytes += sum(len(t.value) for t in o.value if t.kind == "str")
                trm = mmul(text_matrix, st.ctm)
                adv = 0.5 * st.size * nbytes
                corners = [mapply(trm, x, y) for x, y in ((0, -0.25 * st.size), (adv, -0.25 * st.size), (adv, 0.8 * st.size), (0, 0.8 * st.size))]
                raw_bbox = bbox_of(corners)
                bbox = bbox_inter(raw_bbox, st.clip)
                if bbox_area(bbox) > 0:
                    self.units.append(dict(kind="text", op=op, stream=xref, span=(ostart, tok.end), ostart=ostart, bbox=bbox, raw_bbox=raw_bbox, subpaths=[], color=color_to_hex(st.fill), npts=0, tr=st.tr))
                text_matrix = mmul((1, 0, 0, 1, adv, 0), text_matrix)
        return st

    def _form_bbox(self, fx, st, apply_matrix=True):
        kind, val = self.doc.xref_get_key(fx, "BBox")
        if kind != "array":
            return None
        b = [float(v) for v in val.strip("[]").split()]
        if len(b) != 4:
            return None
        ctm = st.ctm
        if apply_matrix:
            mkind, mval = self.doc.xref_get_key(fx, "Matrix")
            if mkind == "array":
                m = tuple(float(v) for v in mval.strip("[]").split())
                if len(m) == 6:
                    ctm = mmul(m, ctm)
        corners = [mapply(ctm, x, y) for x, y in ((b[0], b[1]), (b[2], b[1]), (b[2], b[3]), (b[0], b[3]))]
        return bbox_inter(bbox_of(corners), st.clip)

    def _finalise(self):
        for i, u in enumerate(self.units):
            u["id"] = i


# ---------- classification, text matching, hierarchy ----------
def analyse_page(doc, pno):
    page = doc[pno]
    parser = PageParser(doc, page)
    units = parser.run()
    page_area = page.rect.width * page.rect.height

    # Images: a placement box (even the opaque part of it) overshoots when the
    # image is rotated or clipped by a non-rectangular path. Measure the truth
    # instead: render each image alone at low resolution and take its alpha box.
    from render import PageRenderer

    probe = PageRenderer(doc, pno, units, parser.streams)
    for u in units:
        if u["kind"] != "image":
            continue
        res = probe.render([u["id"]], scale=0.25, pad=0)
        if res is None:
            continue
        ab = res.get("alpha_bbox")
        if ab is None:
            u["hidden_empty"] = True
            u["bbox"] = (u["bbox"][0], u["bbox"][1], u["bbox"][0], u["bbox"][1])
        else:
            u["bbox"] = bbox_inter(u["bbox"], ab)
            u["subpaths"] = [[(ab[0], ab[1]), (ab[2], ab[1]), (ab[2], ab[3]), (ab[0], ab[3])]]
    units = [u for u in units if not u.get("hidden_empty")]
    for i, u in enumerate(units):
        u["id"] = i
    parser.units = units

    # Text spans from MuPDF (covers real text AND the invisible Canva overlay).
    spans = []
    for b in page.get_text("dict")["blocks"]:
        if b.get("type") != 0:
            continue
        for line in b["lines"]:
            for s in line["spans"]:
                t = s["text"].strip()
                if t:
                    spans.append((tuple(s["bbox"]), t, float(s["size"])))

    for u in units:
        bb = u["bbox"]
        w, h = bb[2] - bb[0], bb[3] - bb[1]
        u["area"] = bbox_area(bb)
        u["text"] = None
        u["size"] = None
        if u["kind"] == "image" or u["kind"] == "form":
            u["cls"] = "photo"
        elif u["kind"] == "shading":
            u["cls"] = "panel"
        elif u["kind"] == "text":
            u["cls"] = "text"
        else:
            # Which text runs sit on this path? (Outlined text matches the invisible overlay.)
            hits = []
            for sb, t, sz in spans:
                ia = bbox_area(bbox_inter(sb, u["raw_bbox"]))
                if ia > 0 and ia / bbox_area(sb) > 0.5:
                    hits.append((sb, t, sz))
            # Outlined text is a many-point path whose box is mostly covered by
            # text runs; a panel with a caption on it is covered only a little.
            coverage = sum(bbox_area(bbox_inter(h[0], u["raw_bbox"])) for h in hits) / u["area"] if u["area"] > 0 else 0
            density = sum(poly_area(sp) for sp in u["subpaths"]) / u["area"] if u["area"] > 0 else 0
            u["density"] = round(density, 3)
            if u["area"] >= PAGE_BG_FRACTION * page_area and density > 0.9:
                u["cls"] = "page-bg"
            elif hits and u["npts"] > 60 and coverage >= 0.3 and density < 0.85:
                u["cls"] = "text"
                hits.sort(key=lambda h: (round(h[0][1] / 4), h[0][0]))
                u["text"] = " ".join(h[1] for h in hits)
                u["size"] = max(h[2] for h in hits)
            elif min(w, h) < 3 and max(w, h) > 20:
                u["cls"] = "rule"
            elif u["npts"] <= 120 and density > 0.45 and u["area"] > 200:
                u["cls"] = "panel"
            else:
                u["cls"] = "icon"
        u["full_bleed"] = u["area"] >= FULL_BLEED_FRACTION * page_area

    # Text runs that MuPDF knows but no path claimed (real, visible text handled as its own unit
    # already has cls text; nothing to do). Attach strings to text-kind units by overlap.
    for u in units:
        if u["kind"] == "text" and u["text"] is None:
            hits = [t for sb, t, sz in spans if bbox_area(bbox_inter(sb, u["bbox"])) / max(1e-6, bbox_area(sb)) > 0.5]
            u["text"] = " ".join(hits) if hits else None

    # Hidden: fully covered by a later opaque, rectangular unit.
    for i, u in enumerate(units):
        u["hidden"] = False
        for v in units[i + 1 :]:
            opaque_image = v["kind"] == "image" and not v.get("has_alpha")
            if opaque_image or (v["kind"] == "path" and v.get("density", 0) > 0.95 and v["cls"] in ("panel", "page-bg")):
                if bbox_contains(v["bbox"], u["bbox"], 0.98):
                    u["hidden"] = True
                    break

    tree = build_tree(units)
    return units, tree, parser.streams


def unit_label(u):
    if u.get("text"):
        t = u["text"]
        return t if len(t) <= 48 else t[:46] + "…"
    return {"photo": "Photo", "panel": "Shape", "page-bg": "Page background", "rule": "Rule", "icon": "Graphic", "text": "Text"}.get(u["cls"], u["kind"])


def build_tree(units):
    live = [u for u in units if not u["hidden"]]
    containers = [u for u in live if u["cls"] in ("panel", "photo") and not u["full_bleed"]]

    parent = {}
    for v in live:
        if v["cls"] == "page-bg":
            continue
        best = None
        for c in containers:
            if c["id"] >= v["id"]:
                continue
            if bbox_contains(c["bbox"], v["bbox"], 0.9):
                if best is None or c["area"] < best["area"]:
                    best = c
        if best is not None:
            parent[v["id"]] = best["id"]

    # Top-level containers that touch each other form one object (table panel + header bar + tab).
    top_containers = [c for c in containers if c["id"] not in parent]
    merged_group = {}
    groups = []
    for c in top_containers:
        gid = None
        for g in groups:
            if any(bbox_touch(c["bbox"], units[m]["bbox"]) for m in g):
                gid = g
                break
        if gid is None:
            groups.append([c["id"]])
        else:
            gid.append(c["id"])
    for g in groups:
        if len(g) > 1:
            for m in g:
                merged_group[m] = tuple(g)

    children = {}
    for cid, pid in parent.items():
        children.setdefault(pid, []).append(cid)

    def leaf(u):
        return dict(id=f"u{u['id']}", unit=u["id"], label=unit_label(u), cls=u["cls"], children=[])

    def node_for(u):
        kids = children.get(u["id"], [])
        if not kids:
            return leaf(u)
        node = dict(id=f"g{u['id']}", unit=None, label=None, cls="group", children=[leaf(u)] + [node_for(units[k]) for k in sorted(kids)])
        node["label"] = group_label(node, units)
        return node

    roots = []
    done_groups = set()
    for u in live:
        if u["id"] in parent:
            continue
        if u["id"] in merged_group:
            g = merged_group[u["id"]]
            if g in done_groups:
                continue
            done_groups.add(g)
            node = dict(id="m" + "-".join(str(m) for m in g), unit=None, label=None, cls="group", children=[node_for(units[m]) for m in g])
            node["label"] = group_label(node, units)
            roots.append(node)
        else:
            roots.append(node_for(u))
    return roots


def group_label(node, units):
    best = None
    for leaf_id in iter_leaves(node):
        u = units[leaf_id]
        if u.get("text") and (best is None or (u["size"] or 0) > (best["size"] or 0)):
            best = u
    if best is not None:
        return unit_label(best)
    kinds = Counter(units[l]["cls"] for l in iter_leaves(node))
    if kinds.get("photo"):
        return "Photo group"
    return "Shape group"


def iter_leaves(node):
    if node["unit"] is not None:
        yield node["unit"]
    for c in node["children"]:
        yield from iter_leaves(c)


def public_unit(u):
    """JSON-safe view of a unit for the client (no stream/byte details)."""
    poly = None
    if u["cls"] in ("panel", "photo", "page-bg", "rule") and u["subpaths"] and u["npts"] <= 400:
        poly = [[(round(float(x), 1), round(float(y), 1)) for x, y in sp] for sp in u["subpaths"]]
    return dict(
        id=u["id"],
        kind=u["kind"],
        cls=u["cls"],
        bbox=[round(float(v), 2) for v in u["bbox"]],
        poly=poly,
        color=u["color"],
        text=u["text"],
        size=u["size"],
        label=unit_label(u),
        hidden=bool(u["hidden"]),
        fullBleed=bool(u["full_bleed"]),
    )
