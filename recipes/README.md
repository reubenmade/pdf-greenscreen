# Article-shot recipe cookbook

One JSON file per news site. `generic.json` is the fallback. Files are re-read on every
apply, so an edit shows up on the next tweak (or **↻ Re-apply recipe**) in the `/article` page —
no server restart.

## Format

```jsonc
{
  "match": ["stuff.co.nz"],          // hostname suffixes this recipe owns ("" file stem is the name)
  "notes": "how the site is built",  // free text for whoever edits this next
  "block": ["ads-api.stuff.co.nz"],  // extra URL substrings to abort at the network layer
                                     // (common ad/tracker/paywall/video hosts are always blocked)
  "body": "[data-testid=body-section-group-data-wrapper]",  // the article body container
  "image": "figure[data-testid=body-image]",                // body images that can become the hero
  "heroFirst": true,                 // promote the first body image when the body doesn't open with one
  "rules": [                         // each becomes a checkbox in the panel
    {
      "id": "video", "label": "Pinned video", "default": true,
      "hide": [".free-body:has(.global-video-player)"],   // display:none !important
      "hideText": ["breaking", "live"],                   // hide small elements whose text is exactly this
      "hideTextWithin": "[data-testid=article-header]",   // ...only inside this container
      "css": ".some-block { margin-top: 0 !important }"   // raw CSS, for spacing fixes etc.
    }
  ]
}
```

`hide` selectors run in Chromium, so `:has()`, `:is()` and attribute substring matches all work.
Prefer hiding the whole item wrapper (`.free-body:has(...)` on Stuff) over the inner element so
its spacing goes too.

## Workflow for changing a recipe

1. Load the page in `/article`, look at the shot, decide what should go / move.
2. Find the selector:
   ```
   python3 server/articleshot.py outline URL --top 1200         # recipe applied: what's left
   python3 server/articleshot.py outline URL --top 1200 --raw   # nothing hidden: find over-hides
   ```
   One line per visible element: `tag#id.classes [data-testid] aria="…"  @y+height  "text"`.
   `@y` is the page y in CSS px (×2.5 for pixels in the 1080-wide output), which lines up with
   where you see the thing in the screenshot.
3. Add the selector to an existing rule, or add a new rule (new rules start enabled if
   `default` is true). Re-apply in the UI, or
   ```
   python3 server/articleshot.py shot URL /tmp/check.png [--hero 1] [--offset 300]
   ```
4. For a new site, copy `stuff.co.nz.json`, set `match`, and start with `body`/`image`; the
   generic rules stay as inspiration but are not inherited.

## Sites

| file | status |
|------|--------|
| `stuff.co.nz.json` | Ads, Piano read-more/paywall/newsletter, pinned Brightcove video, "Prefer us on Google" badge, Summary/Comments buttons, breaking/live tag (by text). Hero auto-promoted when the body opens with a video. |
| `thespinoff.co.nz.json` | Support/sign-in banner, header ad, Share button. Off by default: 'Made possible by' sponsor, reading-progress bar, section nav. Hero image is already first; body images promotable. |
| `generic.json` | Substring matches for ads / consent / share / video. Worked unchanged on rnz.co.nz. |
