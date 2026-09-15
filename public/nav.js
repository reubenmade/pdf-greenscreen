// Utility tabs across the top of every page. Add a utility here and it appears everywhere.
(() => {
  const UTILITIES = [
    { path: "/", label: "PDF pages", title: "Slice PDF pages into vector objects and arrange a 1080×1920 background" },
    { path: "/article", label: "Article shot", title: "Clean phone-sized screenshots of news articles" },
  ];
  const here = location.pathname.replace(/\/$/, "") || "/";
  const nav = document.createElement("nav");
  nav.id = "utilityTabs";
  nav.setAttribute("aria-label", "Utilities");
  nav.innerHTML = `<span class="brand">Greenscreen</span>` + UTILITIES.map((u) => {
    const active = (u.path.replace(/\/$/, "") || "/") === here;
    return `<a href="${u.path}" class="tab${active ? " active" : ""}" title="${u.title}"${active ? ' aria-current="page"' : ""}>${u.label}</a>`;
  }).join("");
  document.body.prepend(nav);
})();
