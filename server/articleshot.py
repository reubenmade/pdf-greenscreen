"""Clean article screenshots: load a news URL in a phone-sized headless Chromium, strip the
cruft with a per-site recipe, optionally promote a body image to the hero slot, and shoot
the viewport at exactly the output size (default 1080x1920).

Recipes are JSON files in recipes/ (see recipes/README.md), one per site, matched by hostname
suffix, with generic.json as the fallback. They are re-read on every apply, so editing a file
takes effect on the next tweak in the UI without restarting. A recipe is a list of named rules
so the UI can toggle each one; a rule hides elements by CSS selector (`hide`), by exact text
(`hideText`, e.g. a "BREAKING" tag whose selector we don't know) or injects raw CSS (`css`).

CLI, for finding selectors when adding or fixing a recipe:

    python3 server/articleshot.py outline URL [--raw] [--top 2000]   # element outline, phone width
    python3 server/articleshot.py shot URL out.png [--hero N] [--offset Y]

Playwright's sync API must be driven from the thread that started it, so every browser call
is funnelled through a single worker thread. Pages stay open in a session for a while so the
UI can re-shoot after changing the hero or scroll offset without reloading.
"""
import glob
import json
import os
import re
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlparse

# ---------------------------------------------------------------- recipes

BLOCK_COMMON = [
    "doubleclick.net", "googlesyndication.com", "googletagmanager.com", "google-analytics.com",
    "googleadservices.com", "adservice.google", "fundingchoicesmessages.google.com",
    "taboola.com", "outbrain.com", "btloader.com", "piano.io", "tinypass.com", "cxense.com",
    "criteo", "adnxs.com", "rubiconproject.com", "casalemedia.com", "imrworldwide.com",
    "pbxai.com", "parsely.com", "coralproject.net", "npttech.com", "privacymanager.io",
    "prebid", "chartbeat.com", "scorecardresearch.com", "permutive", "amazon-adsystem.com",
    "openx.net", "pubmatic.com", "teads.tv", "gumgum.com", "kargo.com", "indexww.com",
    "brightcove.net", "brightcove.com", "players.brightcove", "imasdk.googleapis.com",
    "facebook.net", "connect.facebook", "twitter.com/widgets", "platform.twitter.com",
    "onesignal.com", "pushly", "hotjar.com", "fullstory.com", "newrelic.com", "nr-data.net",
    "sentry.io", "bugsnag", "optimizely.com", "cookielaw.org", "onetrust.com", "quantserve.com",
]

RECIPES_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "recipes")
_recipe_cache = {}  # path -> (mtime, recipe)


def load_recipes():
    """All recipes/*.json, keyed by file stem, re-read when their mtime changes."""
    out = {}
    for path in sorted(glob.glob(os.path.join(RECIPES_DIR, "*.json"))):
        name = os.path.splitext(os.path.basename(path))[0]
        mtime = os.path.getmtime(path)
        cached = _recipe_cache.get(path)
        if cached is None or cached[0] != mtime:
            with open(path) as f:
                r = json.load(f)
            r.setdefault("match", []); r.setdefault("block", []); r.setdefault("rules", [])
            r.setdefault("body", "article, main"); r.setdefault("image", "figure, img"); r.setdefault("heroFirst", False)
            for rule in r["rules"]:
                rule.setdefault("default", True); rule.setdefault("label", rule["id"])
            _recipe_cache[path] = (mtime, r)
        out[name] = _recipe_cache[path][1]
    return out


def recipe_for(url):
    host = urlparse(url).hostname or ""
    recipes = load_recipes()
    for name, r in recipes.items():
        if any(host == m or host.endswith("." + m) for m in r["match"]):
            return name, r
    return "generic", recipes["generic"]


def _rule_css(rules, enabled):
    sels, extra = [], []
    for r in rules:
        if r["id"] in enabled:
            sels += r.get("hide", [])
            if r.get("css"):
                extra.append(r["css"])
    css = ("%s{display:none !important}" % ",".join(sels)) if sels else ""
    return css + "\n" + "\n".join(extra)


# JS run in the page: applies text-based hides and hero promotion. `hero` is the index into the
# recipe's candidate images (or null); the chosen image's figure is moved to the top of the body.
APPLY_JS = r"""
({textRules, bodySel, imageSel, hero, heroFirst}) => {
  document.documentElement.style.scrollBehavior = 'auto';
  for (const rule of textRules) {
    const scope = rule.within ? document.querySelector(rule.within) : document.body;
    if (!scope) continue;
    const wanted = new Set(rule.texts);
    for (const el of scope.querySelectorAll('*')) {
      if (el.childElementCount > 1) continue;
      const t = (el.textContent || '').trim().toLowerCase();
      if (t && wanted.has(t) && el.getBoundingClientRect().height < 80) {
        // hide the outermost element with the same text so wrappers go too
        let top = el;
        while (top.parentElement && (top.parentElement.textContent || '').trim().toLowerCase() === t
               && top.parentElement.getBoundingClientRect().height < 80) top = top.parentElement;
        top.style.setProperty('display', 'none', 'important');
      }
    }
  }
  // restore any previous promotion so re-applies are idempotent
  const prev = document.querySelector('[data-shot-hero]');
  if (prev && prev.__shotHome) { prev.__shotHome.parent.insertBefore(prev, prev.__shotHome.next); prev.removeAttribute('data-shot-hero'); }
  const body = document.querySelector(bodySel);
  // candidate hero blocks: figures (or bare imgs) with a real, reasonably sized image; an img inside a
  // matched figure is not listed a second time
  const figs = [];
  if (body) for (const f of body.querySelectorAll(imageSel)) {
    const img = f.tagName === 'IMG' ? f : f.querySelector('img');
    if (!img || (f.tagName === 'IMG' && figs.includes(img.closest('figure')))) continue;
    const src = img.currentSrc || img.src || img.dataset.src || '';
    const w = img.naturalWidth || img.getBoundingClientRect().width;
    if (!src || src.startsWith('data:') || w < 200) continue;
    figs.push(f);
  }
  const images = figs.map((f, i) => {
    const img = f.tagName === 'IMG' ? f : f.querySelector('img');
    const cap = f.querySelector('figcaption');
    return {i, src: img.currentSrc || img.src || img.dataset.src, alt: img.alt || '', caption: cap ? cap.textContent.trim() : '', w: img.naturalWidth, h: img.naturalHeight};
  });
  let promoted = null;
  if (body && figs.length) {
    let idx = hero;
    if (idx === null && heroFirst) {
      // promote only when the first visible body item isn't already an image
      const first = [...body.children].find(c => c.getBoundingClientRect().height > 0);
      if (first && !first.contains(figs[0])) idx = 0;
    }
    if (idx !== null && figs[idx]) {
      const fig = figs[idx];
      const block = fig.closest('.free-body') && fig.closest('.free-body').parentElement === body ? fig.closest('.free-body') : fig;
      block.__shotHome = {parent: block.parentElement, next: block.nextSibling};
      block.setAttribute('data-shot-hero', '1');
      const firstVisible = [...body.children].find(c => c !== block && c.getBoundingClientRect().height > 0);
      body.insertBefore(block, firstVisible || body.firstChild);
      const img = fig.tagName === 'IMG' ? fig : fig.querySelector('img');
      img.loading = 'eager'; img.fetchPriority = 'high';
      promoted = idx;
    }
  }
  return {images, promoted, height: document.documentElement.scrollHeight, title: document.title};
}
"""

WAIT_IMAGES_JS = r"""
async () => {
  await document.fonts.ready;
  const imgs = [...document.images].filter(i => { const r = i.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight * 1.5 && r.width > 0; });
  await Promise.all(imgs.map(i => i.complete ? null : new Promise(res => { i.onload = i.onerror = res; setTimeout(res, 4000); })));
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
}
"""

# Element outline for finding selectors: one line per visible element down to `top` px.
OUTLINE_JS = r"""
(top) => {
  const rows = [];
  const walk = (el, depth) => {
    const r = el.getBoundingClientRect(); const y = Math.round(r.top + scrollY);
    if (y > top || r.height === 0 || r.width === 0) return;
    const id = el.id ? '#' + el.id.slice(0, 40) : '';
    const cls = typeof el.className === 'string' ? el.className.split(/\s+/).filter(c => c && !/[:\[\]]/.test(c)).slice(0, 4).join('.') : '';
    const tid = el.getAttribute('data-testid'); const aria = el.getAttribute('aria-label');
    const txt = el.childElementCount === 0 ? (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 70) : '';
    const extra = el.tagName === 'IMG' ? ' IMG alt=' + JSON.stringify((el.alt || '').slice(0, 50)) : el.tagName === 'IFRAME' ? ' IFRAME ' + (el.src || '').slice(0, 60) : '';
    rows.push(`${' '.repeat(depth)}${el.tagName.toLowerCase()}${id}${cls ? '.' + cls : ''}${tid ? ' [' + tid + ']' : ''}${aria ? ' aria=' + JSON.stringify(aria.slice(0, 40)) : ''}  @${y}+${Math.round(r.height)}${txt ? '  "' + txt + '"' : ''}${extra}`);
    if (el.tagName !== 'svg') for (const c of el.children) walk(c, depth + 1);
  };
  walk(document.body, 0);
  return rows.join('\n');
}
"""

UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
      "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")

SESSION_TTL = 15 * 60


class Shooter:
    """Owns the browser. Every public method runs on the single Playwright thread."""

    def __init__(self):
        self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="playwright")
        self._pw = None
        self._browser = None
        self._sessions = {}
        self._lock = threading.Lock()

    def _run(self, fn, *a):
        return self._pool.submit(fn, *a).result()

    def _ensure_browser(self):
        if self._browser is None:
            from playwright.sync_api import sync_playwright
            self._pw = sync_playwright().start()
            self._browser = self._pw.chromium.launch()
        return self._browser

    # ---- sessions
    def open(self, url, width=432, height=768, dpr=2.5, wait_ms=4000):
        return self._run(self._open, url, int(width), int(height), float(dpr), int(wait_ms))

    def _open(self, url, width, height, dpr, wait_ms):
        self._expire()
        browser = self._ensure_browser()
        name, recipe = recipe_for(url)
        ctx = browser.new_context(viewport=dict(width=width, height=height), device_scale_factor=dpr,
                                  is_mobile=True, has_touch=True, user_agent=UA, locale="en-NZ")
        block = BLOCK_COMMON + recipe["block"]

        def route(r):
            u = r.request.url
            if any(b in u for b in block):
                return r.abort()
            r.continue_()

        ctx.route("**/*", route)
        page = ctx.new_page()
        page.goto(url, wait_until="domcontentloaded", timeout=60000)
        page.wait_for_timeout(wait_ms)
        sid = uuid.uuid4().hex[:10]
        enabled = {r["id"] for r in recipe["rules"] if r["default"]}
        sess = dict(id=sid, url=url, ctx=ctx, page=page, recipe_name=name,
                    width=width, height=height, dpr=dpr, enabled=enabled, hero=None, offset=0, touched=time.time())
        with self._lock:
            self._sessions[sid] = sess
        info = self._apply(sess)
        return dict(session=sid, width=width, height=height, dpr=dpr, **info)

    def _apply(self, sess):
        page = sess["page"]
        _, recipe = recipe_for(sess["url"])  # re-read so edits to recipes/*.json apply immediately
        known = {r["id"] for r in recipe["rules"]}
        for r in recipe["rules"]:  # a rule added since open() starts at its default
            if r["id"] not in sess.get("seen", set()) and r["default"]:
                sess["enabled"].add(r["id"])
        sess["seen"] = known
        css = _rule_css(recipe["rules"], sess["enabled"])
        page.evaluate("(css) => { let s = document.getElementById('__shot_css'); if (!s) { s = document.createElement('style'); s.id='__shot_css'; document.head.appendChild(s);} s.textContent = css; }", css)
        text_rules = [dict(texts=r["hideText"], within=r.get("hideTextWithin"))
                      for r in recipe["rules"] if r["id"] in sess["enabled"] and r.get("hideText")]
        info = page.evaluate(APPLY_JS, dict(textRules=text_rules, bodySel=recipe["body"], imageSel=recipe["image"],
                                            hero=sess["hero"], heroFirst=recipe["heroFirst"]))
        sess["hero"] = info["promoted"]
        return dict(images=info["images"], hero=info["promoted"], pageHeight=info["height"], title=info["title"],
                    recipe=sess["recipe_name"],
                    rules=[dict(id=r["id"], label=r["label"], enabled=r["id"] in sess["enabled"]) for r in recipe["rules"]])

    def update(self, sid, enabled=None, hero=None, offset=None):
        return self._run(self._update, sid, enabled, hero, offset)

    def _update(self, sid, enabled, hero, offset):
        sess = self._get(sid)
        if enabled is not None:
            sess["enabled"] = set(enabled)
        if hero is not None:
            sess["hero"] = None if hero < 0 else int(hero)
        if offset is not None:
            sess["offset"] = max(0, int(offset))
        return self._apply(sess)

    def shot(self, sid, offset=None):
        return self._run(self._shot, sid, offset)

    def _shot(self, sid, offset):
        sess = self._get(sid)
        page = sess["page"]
        if offset is not None:
            sess["offset"] = max(0, int(offset))
        page.evaluate("(y) => window.scrollTo(0, y)", sess["offset"])
        page.wait_for_timeout(150)
        page.evaluate(WAIT_IMAGES_JS)
        return page.screenshot(type="png")

    def outline(self, sid, top=2000):
        """Element outline of the (recipe-applied) page: tag#id.classes [data-testid] y+height text."""
        return self._run(lambda: self._get(sid)["page"].evaluate(OUTLINE_JS, int(top)))

    def close(self, sid):
        return self._run(self._close, sid)

    def _close(self, sid):
        with self._lock:
            sess = self._sessions.pop(sid, None)
        if sess:
            try:
                sess["ctx"].close()
            except Exception:
                pass

    def _get(self, sid):
        with self._lock:
            sess = self._sessions.get(sid)
        if not sess:
            raise KeyError("unknown or expired session")
        sess["touched"] = time.time()
        return sess

    def _expire(self):
        now = time.time()
        with self._lock:
            dead = [k for k, s in self._sessions.items() if now - s["touched"] > SESSION_TTL]
        for k in dead:
            self._close(k)


def slug(title):
    s = re.sub(r"[^a-z0-9]+", "-", (title or "article").lower()).strip("-")
    return s[:60] or "article"


def _cli(argv):
    import argparse
    ap = argparse.ArgumentParser(description="Article shot CLI (see module docstring)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    o = sub.add_parser("outline"); o.add_argument("url"); o.add_argument("--raw", action="store_true", help="no recipe applied")
    o.add_argument("--top", type=int, default=2000, help="only elements starting above this page y (CSS px)")
    o.add_argument("--width", type=int, default=432)
    sh = sub.add_parser("shot"); sh.add_argument("url"); sh.add_argument("out"); sh.add_argument("--hero", type=int)
    sh.add_argument("--offset", type=int, default=0); sh.add_argument("--width", type=int, default=432)
    a = ap.parse_args(argv)
    shooter = Shooter()
    dpr = 1080 / a.width
    info = shooter.open(a.url, width=a.width, height=round(1920 / dpr), dpr=dpr)
    sid = info["session"]
    if a.cmd == "outline":
        if a.raw:
            shooter.update(sid, enabled=[], hero=-1)
        print(f"# recipe={info['recipe']} title={info['title']!r} pageHeight={info['pageHeight']} hero={info['hero']}")
        print("# rules: " + ", ".join(f"{r['id']}{'' if r['enabled'] else '(off)'}" for r in info["rules"]))
        print("# images: " + "; ".join(f"{i['i']}={i['alt'][:40]!r}" for i in info["images"]))
        print(shooter.outline(sid, top=a.top))
    else:
        if a.hero is not None:
            shooter.update(sid, hero=a.hero)
        with open(a.out, "wb") as f:
            f.write(shooter.shot(sid, offset=a.offset))
        print(f"wrote {a.out}  recipe={info['recipe']} hero={info['hero']}")
    shooter.close(sid)


if __name__ == "__main__":
    _cli(sys.argv[1:])
