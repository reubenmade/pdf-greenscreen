# pdf-greenscreen

Local Flask + PyMuPDF editor that turns PDF pages into 1080×1920 greenscreen backgrounds
(README.md), plus side utilities for greenscreen backgrounds.

## Article shot (`/article`, `server/articleshot.py`, `recipes/`)

Clean phone-style screenshots of news articles. Per-site cleanup lives in `recipes/*.json`
(cookbook + format in `recipes/README.md`); files hot-reload, no restart needed.

When the user gives a URL and/or a screenshot and asks to change what's shown ("remove the
X", "the Y shouldn't be there", "use the second image"):

1. `python3 server/articleshot.py outline URL --top 1200` (add `--raw` to see hidden things)
   to find the element — match it by its `@y` position and text against the screenshot.
2. Edit the site's recipe: add the selector to the right rule, or add a rule. Prefer the
   item's wrapper so spacing goes too. Don't add per-page hacks; recipes are per site.
3. Verify with `python3 server/articleshot.py shot URL /tmp/check.png` and look at the PNG.
4. Update the site row in `recipes/README.md` if the recipe's scope changed.

New site: copy `recipes/stuff.co.nz.json`, set `match`, `body`, `image`, then rules.

## Adding a utility

Every page is a tab in the strip across the top (`public/nav.js`, `UTILITIES` list). A new
utility = a page in `public/` that includes `styles.css` and `<script src="nav.js">` first thing
in `<body>`, a Flask route in `server/app.py` serving it, and one entry in `UTILITIES`.
