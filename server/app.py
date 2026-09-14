"""Local extraction service: opens PDFs, analyses pages into unit trees, renders unit subsets.

    python3 server/app.py          # serves the editor at http://localhost:5173
"""
import os
import sys
import threading
import uuid

import fitz
from flask import Flask, Response, abort, jsonify, request, send_from_directory

sys.path.insert(0, os.path.dirname(__file__))
from extract import analyse_page, iter_leaves, public_unit  # noqa: E402
from render import PageRenderer  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PUBLIC = os.path.join(ROOT, "public")
PORT = int(os.environ.get("PORT", "5173"))

app = Flask(__name__, static_folder=None)
_docs = {}
_lock = threading.RLock()  # PyMuPDF objects are not thread-safe


class Doc:
    def __init__(self, data, name):
        self.doc = fitz.open(stream=data, filetype="pdf")
        self.name = name
        self.pages = {}  # pno -> dict(units, tree, renderer)

    def page(self, pno):
        if pno not in self.pages:
            units, tree, streams = analyse_page(self.doc, pno)
            self.pages[pno] = dict(units=units, tree=tree, renderer=PageRenderer(self.doc, pno, units, streams))
        return self.pages[pno]


@app.get("/")
def index():
    return send_from_directory(PUBLIC, "index.html")


@app.get("/<path:path>")
def static_files(path):
    return send_from_directory(PUBLIC, path)


@app.post("/api/open")
def open_pdf():
    data = request.get_data()
    if not data:
        abort(400, "empty body")
    name = request.headers.get("X-Filename", "document.pdf")
    with _lock:
        d = Doc(data, name)
        doc_id = uuid.uuid4().hex[:10]
        _docs[doc_id] = d
        pages = [dict(width=p.rect.width, height=p.rect.height) for p in d.doc]
    return jsonify(docId=doc_id, name=name, pages=pages)


def _get(doc_id):
    d = _docs.get(doc_id)
    if d is None:
        abort(404, "unknown document (restart the server? re-open the PDF)")
    return d


@app.get("/api/doc/<doc_id>/page/<int:pno>/analysis")
def analysis(doc_id, pno):
    d = _get(doc_id)
    with _lock:
        pg = d.page(pno)
        page = d.doc[pno]
        return jsonify(
            page=dict(width=page.rect.width, height=page.rect.height),
            units=[public_unit(u) for u in pg["units"]],
            tree=pg["tree"],
        )


@app.get("/api/doc/<doc_id>/page/<int:pno>/thumb.png")
def thumb(doc_id, pno):
    d = _get(doc_id)
    scale = float(request.args.get("scale", "0.15"))
    with _lock:
        pix = d.doc[pno].get_pixmap(matrix=fitz.Matrix(scale, scale))
        png = pix.tobytes("png")
    return Response(png, mimetype="image/png")


@app.get("/api/doc/<doc_id>/page/<int:pno>/render.png")
def render(doc_id, pno):
    d = _get(doc_id)
    units_arg = request.args.get("units", "")
    scale = min(12.0, max(0.1, float(request.args.get("scale", "2"))))
    with _lock:
        pg = d.page(pno)
        if units_arg == "all":
            keep = [u["id"] for u in pg["units"] if not u["hidden"]]
        else:
            keep = [int(v) for v in units_arg.split(",") if v.strip() != ""]
        res = pg["renderer"].render(keep, scale=scale)
    if res is None:
        abort(404, "nothing to render")
    resp = Response(res["png"], mimetype="image/png")
    resp.headers["X-BBox"] = ",".join("%.3f" % v for v in res["bbox"])
    resp.headers["X-Alpha-BBox"] = "" if res["alpha_bbox"] is None else ",".join("%.3f" % v for v in res["alpha_bbox"])
    resp.headers["X-Scale"] = str(scale)
    resp.headers["Access-Control-Expose-Headers"] = "X-BBox, X-Alpha-BBox, X-Scale"
    return resp


if __name__ == "__main__":
    print(f"PDF Greenscreen editor running at http://localhost:{PORT}")
    app.run(host="127.0.0.1", port=PORT, threaded=True, debug=False)
