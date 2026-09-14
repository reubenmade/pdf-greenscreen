"""Render any subset of a page's paint units with alpha, by splicing content streams.

Non-selected painting operators are neutralised in place:
  path paints  -> `n`            (ends the path; a pending clip still applies)
  image/form   -> removed
  text shows   -> wrapped in `3 Tr ... <prev> Tr` (invisible, still advances)
Everything else in the stream is untouched, so transforms, clips and state
land exactly where the original renderer put them.
"""
import io
import threading
from collections import OrderedDict

import fitz

from extract import PATH_PAINT_OPS, TEXT_SHOW_OPS

_lock = threading.RLock()


def _spliced(raw, edits):
    """Apply (start, end, replacement) edits to raw bytes."""
    edits.sort()
    parts = []
    pos = 0
    for s, e, rep in edits:
        parts.append(raw[pos:s])
        parts.append(rep)
        pos = e
    parts.append(raw[pos:])
    return b"".join(parts)


def _edits_for(units, keep):
    per_stream = {}
    for u in units:
        if u["id"] in keep:
            continue
        s, e = u["span"]
        if u["kind"] == "path":
            rep = b"n"
        elif u["kind"] in ("image", "form", "shading"):
            s = u["ostart"]
            rep = b""
        elif u["kind"] == "text":
            s = u["ostart"]
            prev = u.get("tr", 0)
            rep = b"3 Tr " + units_raw(u) + (" %d Tr" % prev).encode()
        else:
            continue
        per_stream.setdefault(u["stream"], []).append((s, e, rep))
    return per_stream


def _alpha_bbox(pix, scale):
    """Page-space box of the non-transparent pixels, or None if fully transparent."""
    import numpy as np

    a = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)[:, :, -1]
    rows = np.where(a.max(axis=1) > 4)[0]
    cols = np.where(a.max(axis=0) > 4)[0]
    if not len(rows) or not len(cols):
        return None
    return ((pix.x + cols[0]) / scale, (pix.y + rows[0]) / scale, (pix.x + cols[-1] + 1) / scale, (pix.y + rows[-1] + 1) / scale)


def units_raw(u):
    return u["_raw"]


class PageRenderer:
    def __init__(self, doc, pno, units, streams):
        self.doc = doc
        self.pno = pno
        self.units = units
        self.streams = streams  # xref -> original bytes
        for u in units:
            if u["kind"] == "text":
                u["_raw"] = streams[u["stream"]][u["ostart"] : u["span"][1]]
        self.cache = OrderedDict()

    def render(self, keep, scale=2.0, pad=1.0):
        keep = frozenset(keep)
        key = (keep, round(scale, 3))
        with _lock:
            if key in self.cache:
                self.cache.move_to_end(key)
                return self.cache[key]
            kept = [u for u in self.units if u["id"] in keep]
            if not kept:
                return None
            x0 = min(u["bbox"][0] for u in kept) - pad
            y0 = min(u["bbox"][1] for u in kept) - pad
            x1 = max(u["bbox"][2] for u in kept) + pad
            y1 = max(u["bbox"][3] for u in kept) + pad
            page = self.doc[self.pno]
            clip = fitz.Rect(x0, y0, x1, y1) & page.rect
            if clip.is_empty:
                return None

            edits = _edits_for(self.units, keep)
            touched = []
            try:
                for xref, ed in edits.items():
                    self.doc.update_stream(xref, _spliced(self.streams[xref], ed))
                    touched.append(xref)
                pix = page.get_pixmap(matrix=fitz.Matrix(scale, scale), clip=clip, alpha=True)
            finally:
                for xref in touched:
                    self.doc.update_stream(xref, self.streams[xref])
            png = pix.tobytes("png")
            # The pixmap's integer rect, back in page points, is where the PNG sits.
            bbox = (pix.x / scale, pix.y / scale, (pix.x + pix.width) / scale, (pix.y + pix.height) / scale)
            result = dict(png=png, bbox=bbox, width=pix.width, height=pix.height, alpha_bbox=_alpha_bbox(pix, scale))
            self.cache[key] = result
            if len(self.cache) > 200:
                self.cache.popitem(last=False)
            return result
