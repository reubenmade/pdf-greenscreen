# PDF Greenscreen

Turns pages of vendor-supplied report PDFs into 1080×1920 (or 1920×1080) background images for greenscreen video.

## Run

```
pip3 install pymupdf flask numpy playwright && python3 -m playwright install chromium   # once
npm start                            # python3 server/app.py -> http://localhost:5173
```

Open a PDF, click anything on the page, drag it into the export frame, export.

## How it works

The Python service (`server/`) slices each page's content stream into **units** — one per fill,
image or text run — and groups them into a tree of visual objects (a tag with its text, a table
with its rows and cells). Every unit remembers its byte span, so any subset can be rendered by
splicing the stream (non-selected paints become no-ops) and handing the result to MuPDF with
an alpha channel. Nothing is cropped from a composite, so there is no hole-punching and no
pixel guessing: a cut-out has the exact outline the PDF draws.

- `server/contentstream.py` — tokenizer with byte offsets
- `server/extract.py` — unit parser (transforms, clips, nested forms, invisible-text detection), classification, text matching, auto-grouping
- `server/render.py` — subset rendering with an LRU cache
- `server/app.py` — Flask: `/api/open`, `/api/doc/<id>/page/<n>/analysis`, `/api/doc/<id>/page/<n>/render.png?units=1,2,3&scale=2`

The browser (`public/app.js`) keeps **elements** — editable sets of units. Clicking hit-tests
the real unit geometry (reverse paint order) and selects the element that unit belongs to. The
selection panel lists the element's members as a checklist; untick a part to split it off, tick a
nearby part to pull it in. Merge/Split do the same for whole elements. Elements re-render at
the scale they're displayed at, so enlarged objects stay sharp.

The stage is the page itself. The export frame (always drawn on top, outside dimmed) starts at
full page height and can be moved by its label or scaled from its corner; export maps the frame
region to 1080×1920 and elements re-render at the resolution that needs.

Dragging snaps to the frame/page edges and centres, other elements' edges and centres, and
Canva-style equal spacing (gap labels shown). Hold Cmd/Ctrl to drag without snapping. Rubber-band
selection has Touch and Enclose modes (Alt inverts while dragging). Moving never changes z-order;
use Front/Forward/Backward/Back.

**Projects.** Opening a PDF creates a project (`projects/<id>/` holds the PDF and `project.json`).
Every tweak commits a step (a full layout snapshot) to the current **screen**; a page can have
any number of screens, listed in the right sidebar with thumbnails. New screen starts another
composition from the page's original layout; Duplicate copies the current one. Undo/redo
(⌘Z / ⇧⌘Z) or click a step to jump there. Saves happen automatically; reopen projects from the
list when nothing is loaded.

Utilities are tabs across the top of every page (`public/nav.js` lists them).

## Article shot (`/article`)

Clean, phone-style screenshots of news articles for greenscreen backgrounds — the article's own
hierarchy (masthead, section, headline, byline, hero image) with the cruft stripped. Paste a URL;
the page loads in headless Chromium at 432 CSS px wide with a 2.5× device scale (so the viewport
is exactly 1080×1920), ad/tracker/paywall requests are blocked, a per-site **recipe** hides the
rest, and the viewport is shot as PNG. Save PNG writes to `projects/article-shots/` and downloads.

- Recipes are JSON files in `recipes/` (one per site, `generic.json` as fallback; format and
  editing workflow in `recipes/README.md`). Each is a list of named rules — hide-by-selector,
  hide-by-text or raw CSS — that the panel exposes as checkboxes, plus the article-body and
  body-image selectors. They hot-reload: edit, then tweak anything or hit ↻ Re-apply.
  `python3 server/articleshot.py outline URL` prints the page's element outline for finding selectors.
- **Hero image**: click any body image to move it into the hero slot; on Stuff the first body
  image is promoted automatically when the article opens with a pinned video.
- **Scroll** offsets the viewport (sticky headers behave as on a phone); **Width** changes the
  phone's CSS width (narrower = bigger type) and reloads.
- The page stays open in a session for 15 minutes so tweaks re-shoot in ~0.3 s.
