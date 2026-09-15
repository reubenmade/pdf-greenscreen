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

PROJECTS_DIR = os.path.join(ROOT, "projects")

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


# ---------- projects: a PDF plus the screens (compositions) built from it ----------
import json
import time


def _project_dir(pid):
    return os.path.join(PROJECTS_DIR, pid)


def _read_project(pid):
    path = os.path.join(_project_dir(pid), "project.json")
    if not os.path.exists(path):
        abort(404, "unknown project")
    with open(path) as f:
        return json.load(f)


def _write_project(pid, project):
    project["updatedAt"] = time.time()
    with open(os.path.join(_project_dir(pid), "project.json"), "w") as f:
        json.dump(project, f)


def _open_project_doc(pid, project):
    """Make sure the project's PDF is open; the project id doubles as the doc id."""
    with _lock:
        if pid not in _docs:
            with open(os.path.join(_project_dir(pid), "source.pdf"), "rb") as f:
                _docs[pid] = Doc(f.read(), project["pdfName"])
        d = _docs[pid]
        return [dict(width=p.rect.width, height=p.rect.height) for p in d.doc]


@app.post("/api/projects")
def create_project():
    data = request.get_data()
    if not data:
        abort(400, "empty body")
    name = request.headers.get("X-Filename", "document.pdf")
    pid = time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:4]
    os.makedirs(_project_dir(pid), exist_ok=True)
    with open(os.path.join(_project_dir(pid), "source.pdf"), "wb") as f:
        f.write(data)
    project = dict(id=pid, name=os.path.splitext(name)[0], pdfName=name, createdAt=time.time(), screens=[], nextScreenNo=1)
    _write_project(pid, project)
    pages = _open_project_doc(pid, project)
    return jsonify(project=project, docId=pid, pages=pages)


@app.get("/api/projects")
def list_projects():
    out = []
    if os.path.isdir(PROJECTS_DIR):
        for pid in sorted(os.listdir(PROJECTS_DIR), reverse=True):
            path = os.path.join(_project_dir(pid), "project.json")
            if not os.path.exists(path):
                continue
            with open(path) as f:
                pr = json.load(f)
            out.append(dict(id=pr["id"], name=pr["name"], pdfName=pr["pdfName"], createdAt=pr.get("createdAt"), updatedAt=pr.get("updatedAt"), screenCount=len(pr.get("screens", []))))
    return jsonify(projects=out)


@app.get("/api/projects/<pid>")
def get_project(pid):
    project = _read_project(pid)
    pages = _open_project_doc(pid, project)
    return jsonify(project=project, docId=pid, pages=pages)


@app.put("/api/projects/<pid>")
def save_project(pid):
    _read_project(pid)  # 404 if missing
    project = request.get_json(force=True)
    if not isinstance(project, dict) or project.get("id") != pid:
        abort(400, "project id mismatch")
    _write_project(pid, project)
    return jsonify(ok=True, updatedAt=project["updatedAt"])


@app.delete("/api/projects/<pid>")
def delete_project(pid):
    import shutil

    _read_project(pid)
    with _lock:
        _docs.pop(pid, None)
    shutil.rmtree(_project_dir(pid))
    return jsonify(ok=True)


def _get(doc_id):
    d = _docs.get(doc_id)
    if d is None:
        abort(404, "unknown document (re-open the project)")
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


# ---------- article shots: clean phone-sized screenshots of news articles (server/articleshot.py) ----------
from articleshot import Shooter, slug  # noqa: E402

_shooter = Shooter()
SHOTS_DIR = os.path.join(PROJECTS_DIR, "article-shots")


@app.get("/article")
def article_page():
    return send_from_directory(PUBLIC, "article.html")


@app.post("/api/article/open")
def article_open():
    body = request.get_json(force=True)
    url = (body.get("url") or "").strip()
    if not url.startswith("http"):
        abort(400, "url required")
    try:
        info = _shooter.open(url, width=body.get("width", 432), height=body.get("height", 768),
                             dpr=body.get("dpr", 2.5), wait_ms=body.get("wait", 4000))
    except Exception as e:  # playwright errors are long; keep the first line
        abort(502, str(e).splitlines()[0])
    return jsonify(info)


@app.post("/api/article/<sid>/update")
def article_update(sid):
    body = request.get_json(force=True)
    try:
        info = _shooter.update(sid, enabled=body.get("enabled"), hero=body.get("hero"), offset=body.get("offset"))
    except KeyError as e:
        abort(410, str(e))
    return jsonify(info)


@app.get("/api/article/<sid>/shot.png")
def article_shot(sid):
    offset = request.args.get("offset")
    try:
        png = _shooter.shot(sid, offset=None if offset is None else int(float(offset)))
    except KeyError as e:
        abort(410, str(e))
    if request.args.get("save"):
        os.makedirs(SHOTS_DIR, exist_ok=True)
        name = f"{time.strftime('%Y%m%d-%H%M%S')}-{slug(request.args.get('title'))}.png"
        with open(os.path.join(SHOTS_DIR, name), "wb") as f:
            f.write(png)
    resp = Response(png, mimetype="image/png")
    resp.headers["Cache-Control"] = "no-store"
    return resp


@app.get("/api/article/<sid>/outline")
def article_outline(sid):
    try:
        text = _shooter.outline(sid, top=int(request.args.get("top", 2000)))
    except KeyError as e:
        abort(410, str(e))
    return Response(text, mimetype="text/plain")


@app.route("/api/article/<sid>", methods=["DELETE", "POST"])  # POST so sendBeacon can close on unload
def article_close(sid):
    _shooter.close(sid)
    return jsonify(ok=True)


if __name__ == "__main__":
    print(f"PDF Greenscreen editor running at http://localhost:{PORT}")
    app.run(host="127.0.0.1", port=PORT, threaded=True, debug=False)
