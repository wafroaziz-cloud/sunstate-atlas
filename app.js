(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const CATS = window.ATLAS_CATEGORIES;
  const CAT = Object.fromEntries(CATS.map((c) => [c.id, c]));
  const T = window.ATLAS_TILES;                       // tile manifest (GTADB zoom 0..maxZ)
  const TILE_SET = Object.fromEntries(Object.entries(T.tiles).map(([z, l]) => [z, new Set(l)]));
  // world units = GTADB zoom-5 pixels; content bounds taken from the deepest tile level
  const BOUNDS = (() => {
    let r0 = 1e9, r1 = -1, c0 = 1e9, c1 = -1;
    for (const k of T.tiles[T.maxZ]) { const [r, c] = k.split(",").map(Number); r0 = Math.min(r0, r); r1 = Math.max(r1, r); c0 = Math.min(c0, c); c1 = Math.max(c1, c); }
    const u = T.size * 2 ** (5 - T.maxZ);
    return { x0: c0 * u, y0: r0 * u, x1: (c1 + 1) * u, y1: (r1 + 1) * u };
  })();
  const MAX_S = 4, NEAR_S = 0.09;

  // ---------- storage ----------
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem("atlas." + k)) ?? d; } catch { return d; } },
    set(k, v) { localStorage.setItem("atlas." + k, JSON.stringify(v)); }
  };
  let found = new Set(store.get("found", []));
  let custom = store.get("pins", []);
  let active = new Set(store.get("active2", CATS.filter((c) => !c.defaultOff).map((c) => c.id)));
  // switch on categories added in an app update (otherwise saved filters would hide them)
  const knownCats = new Set(store.get("knownCats", CATS.map((c) => c.id).filter((id) => id !== "rarecar" && id !== "moses")));
  CATS.forEach((c) => { if (!knownCats.has(c.id) && !c.defaultOff) active.add(c.id); });
  store.set("knownCats", CATS.map((c) => c.id)); store.set("active2", [...active]);
  let hideFound = store.get("hideFound", false);
  let channelOnly = store.get("channelOnly", false);
  let query = "";
  let selected = null;
  const saveFound = () => store.set("found", [...found]);

  // ---------- data ----------
  const norm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const base = [
    ...(window.GTADB_PLACES || []).map(([id, name, area, x, y, cat, tags]) => ({ id: "g" + id, name, region: area, x, y, cat, tags, src: "gtadb" })),
    ...(window.ATLAS_LOCATIONS || []).map((p) => ({ ...p, src: "channel" }))
  ];
  const withHay = (p) => (p._h = norm([p.name, p.desc, p.region, (p.tags || []).join(" "), CAT[p.cat]?.label].join(" ")), p);
  base.forEach(withHay); custom.forEach(withHay);
  let shared = null;                                    // a pin someone sent via link, not saved yet
  const all = () => (shared ? base.concat(custom, [shared]) : base.concat(custom));
  const featured = (p) => p.src === "channel" || p.custom || p === shared;

  // YouTube clip links: watch?v=, youtu.be/, /shorts/, /live/ (+ optional t=)
  const parseClip = (u) => {
    if (!u) return null;
    try {
      const url = new URL(String(u).trim()), h = url.hostname.replace(/^(www|m)\./, "");
      let id = null, short = false;
      if (h === "youtu.be") id = url.pathname.slice(1).split("/")[0];
      else if (h === "youtube.com" || h === "youtube-nocookie.com") {
        const m = url.pathname.match(/^\/(shorts|live|embed)\/([\w-]{11})/);
        if (m) { id = m[2]; short = m[1] === "shorts"; } else id = url.searchParams.get("v");
      }
      if (!id || !/^[\w-]{11}$/.test(id)) return null;
      const t = url.searchParams.get("t") || url.searchParams.get("start") || "";
      const hms = String(t).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/) || [];
      const start = (+hms[1] || 0) * 3600 + (+hms[2] || 0) * 60 + (+hms[3] || 0);
      return { id, short, start, href: `https://www.youtube.com/${short ? "shorts/" + id : "watch?v=" + id}${start ? (short ? "?t=" : "&t=") + start : ""}` };
    } catch { return null; }
  };
  const byId = (id) => all().find((p) => p.id === id);

  // ---------- map view ----------
  const mapEl = $("#map"), tilesEl = $("#world"), pinsEl = $("#pins");
  mapEl.style.background = T.bg;
  const view = { s: 0.03, tx: 0, ty: 0 };
  const fitScale = () => Math.min(mapEl.clientWidth / (BOUNDS.x1 - BOUNDS.x0), mapEl.clientHeight / (BOUNDS.y1 - BOUNDS.y0));
  const clampView = () => {
    view.s = Math.max(fitScale() * 0.7, Math.min(MAX_S, view.s));
    const w = mapEl.clientWidth, h = mapEl.clientHeight, pad = 80;
    view.tx = Math.min(w - pad - BOUNDS.x0 * view.s, Math.max(pad - BOUNDS.x1 * view.s, view.tx));
    view.ty = Math.min(h - pad - BOUNDS.y0 * view.s, Math.max(pad - BOUNDS.y1 * view.s, view.ty));
  };

  const tileImgs = new Map();
  const renderTiles = () => {
    const w = mapEl.clientWidth, h = mapEl.clientHeight, dpr = window.devicePixelRatio || 1;
    const zWant = Math.max(0, Math.min(T.maxZ, Math.ceil(5 + Math.log2(view.s * dpr) - 0.35)));
    const keep = new Set();
    for (const z of zWant > 0 ? [0, zWant] : [0]) {
      const u = T.size * 2 ** (5 - z), px = u * view.s;
      const c0 = Math.floor(-view.tx / view.s / u), c1 = Math.floor((w - view.tx) / view.s / u);
      const r0 = Math.floor(-view.ty / view.s / u), r1 = Math.floor((h - view.ty) / view.s / u);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
        const k = r + "," + c;
        if (!TILE_SET[z].has(k)) continue;
        const key = z + "/" + k;
        keep.add(key);
        let img = tileImgs.get(key);
        if (!img) {
          img = new Image(); img.className = "tile z" + (z === 0 ? "0" : "n"); img.draggable = false; img.alt = "";
          img.src = `tiles/${z}/${z},${k}.jpg`;
          tileImgs.set(key, img); tilesEl.appendChild(img);
        }
        const x = Math.floor(c * u * view.s + view.tx), y = Math.floor(r * u * view.s + view.ty);
        img.style.transform = `translate(${x}px,${y}px)`;
        img.style.width = img.style.height = Math.ceil(px) + 1 + "px";
      }
    }
    for (const [key, img] of tileImgs) if (!keep.has(key)) { img.remove(); tileImgs.delete(key); }
  };

  let raf = 0;
  const render = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      clampView();
      renderTiles();
      const w = mapEl.clientWidth, h = mapEl.clientHeight;
      pinsEl.classList.toggle("far", view.s < NEAR_S);
      for (const el of pinsEl.children) {
        const x = el._x * view.s + view.tx, y = el._y * view.s + view.ty;
        const on = x > -40 && y > -10 && x < w + 40 && y < h + 50;
        if (on) el.style.transform = `translate(${x}px,${y}px)`;
        if (on !== el._on) { el.style.display = on ? "" : "none"; el._on = on; }
      }
    });
  };
  const zoomAt = (factor, cx, cy) => {
    const ns = Math.max(fitScale() * 0.7, Math.min(MAX_S, view.s * factor)), k = ns / view.s;
    view.tx = cx - (cx - view.tx) * k; view.ty = cy - (cy - view.ty) * k; view.s = ns;
    render();
  };
  const fit = () => {
    view.s = fitScale() * 0.98;
    view.tx = (mapEl.clientWidth - (BOUNDS.x0 + BOUNDS.x1) * view.s) / 2;
    view.ty = (mapEl.clientHeight - (BOUNDS.y0 + BOUNDS.y1) * view.s) / 2;
    render();
  };
  let anim = 0;
  const flyTo = (x, y, s = Math.max(view.s, 0.35)) => {
    cancelAnimationFrame(anim);
    const sheetOpen = $("#sheet").classList.contains("open") && innerWidth < 900;
    const cx = innerWidth >= 900 ? (380 + innerWidth) / 2 : innerWidth / 2;
    const cy = sheetOpen ? innerHeight * 0.25 : innerHeight * 0.4;
    const from = { ...view }, to = { s, tx: cx - x * s, ty: cy - y * s }, t0 = performance.now();
    // animate in log-scale so big zoom jumps feel smooth
    const ls0 = Math.log(from.s), ls1 = Math.log(to.s);
    const step = (t) => {
      const p = Math.min(1, (t - t0) / 500), e = 1 - Math.pow(1 - p, 3);
      view.s = Math.exp(ls0 + (ls1 - ls0) * e);
      // keep the target point moving linearly on screen
      const sx = (x * from.s + from.tx) + (cx - (x * from.s + from.tx)) * e;
      const sy = (y * from.s + from.ty) + (cy - (y * from.s + from.ty)) * e;
      view.tx = sx - x * view.s; view.ty = sy - y * view.s;
      render();
      if (p < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  };
  const toWorld = (sx, sy) => ({ x: (sx - view.tx) / view.s, y: (sy - view.ty) / view.s });
  window.atlasCoords = () => {
    const p = toWorld(innerWidth / 2, innerHeight / 2);
    console.log(`world x: ${Math.round(p.x)}, y: ${Math.round(p.y)}  |  in-game x: ${Math.round(p.x - 16384)}, y: ${Math.round(16384 - p.y)}`);
    return p;
  };

  // pointer: pan, pinch, long-press
  const pts = new Map();
  let gesture = null, pressTimer = 0;
  mapEl.addEventListener("pointerdown", (e) => {
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    cancelAnimationFrame(anim);
    if (pts.size === 1) {
      gesture = { moved: false, sx: e.clientX, sy: e.clientY, tx: view.tx, ty: view.ty };
      clearTimeout(pressTimer);
      if (e.pointerType !== "mouse") {
        pressTimer = setTimeout(() => { if (gesture && !gesture.moved) { gesture.longPress = true; openAdd(e.clientX, e.clientY); } }, 550);
      }
    } else if (pts.size === 2) {
      clearTimeout(pressTimer);
      const [a, b] = [...pts.values()];
      gesture = { pinch: true, moved: true, d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
    }
  });
  mapEl.addEventListener("pointermove", (e) => {
    if (!pts.has(e.pointerId) || !gesture) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (gesture.pinch && pts.size >= 2) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      view.tx += mx - gesture.mx; view.ty += my - gesture.my;
      zoomAt(d / gesture.d, mx, my);
      gesture.d = d; gesture.mx = mx; gesture.my = my;
    } else if (!gesture.pinch) {
      const dx = e.clientX - gesture.sx, dy = e.clientY - gesture.sy;
      if (!gesture.moved && Math.hypot(dx, dy) > 6) {
        gesture.moved = true; clearTimeout(pressTimer);
        mapEl.setPointerCapture(e.pointerId); mapEl.classList.add("dragging");
      }
      if (gesture.moved) { view.tx = gesture.tx + dx; view.ty = gesture.ty + dy; render(); }
    }
  });
  const endPointer = (e) => {
    pts.delete(e.pointerId);
    clearTimeout(pressTimer);
    mapEl.classList.remove("dragging");
    if (pts.size === 1 && gesture?.pinch) {
      const [p] = [...pts.values()];
      gesture = { moved: true, sx: p.x, sy: p.y, tx: view.tx, ty: view.ty };
    } else if (pts.size === 0) {
      setTimeout(() => (gesture = null), 0);
    }
  };
  mapEl.addEventListener("pointerup", endPointer);
  mapEl.addEventListener("pointercancel", endPointer);
  mapEl.addEventListener("wheel", (e) => { e.preventDefault(); zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY); }, { passive: false });
  mapEl.addEventListener("contextmenu", (e) => { e.preventDefault(); if (!gesture?.longPress) openAdd(e.clientX, e.clientY); });
  mapEl.addEventListener("dblclick", (e) => zoomAt(2, e.clientX, e.clientY));
  mapEl.addEventListener("click", (e) => { if (!e.target.closest(".pin") && !gesture?.moved) select(null); });
  $("#zin").onclick = () => zoomAt(1.6, innerWidth / 2, innerHeight / 2);
  $("#zout").onclick = () => zoomAt(1 / 1.6, innerWidth / 2, innerHeight / 2);
  $("#zfit").onclick = fit;
  addEventListener("resize", render);

  // ---------- search + filter ----------
  const tokens = () => norm(query).split(/\s+/).filter(Boolean);
  const matches = (p, toks) => toks.every((t) => p._h.includes(t));
  const score = (p, toks) => toks.reduce((s, t) => s + (norm(p.name).includes(t) ? 2 : 1), 0);
  const MAX_LIST = 250;

  const visible = () => {
    const toks = tokens();
    return all()
      .filter((p) => p === shared || (active.has(p.cat) && (!channelOnly || p.src === "channel") && matches(p, toks) && !(hideFound && found.has(p.id))))
      .sort((a, b) => (toks.length ? score(b, toks) - score(a, toks) : 0) || featured(b) - featured(a) || CATS.indexOf(CAT[a.cat]) - CATS.indexOf(CAT[b.cat]) || a.name.localeCompare(b.name));
  };

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const highlight = (s) => {
    let out = esc(s);
    for (const t of tokens()) {
      const re = new RegExp("(" + esc(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")", "ig");
      out = out.replace(re, "<mark>$1</mark>");
    }
    return out;
  };

  const renderChips = () => {
    const toks = tokens(), counts = {}, totals = {};
    let chTotal = 0;
    for (const p of all()) {
      totals[p.cat] = (totals[p.cat] || 0) + 1;
      if (p.src === "channel") chTotal++;
      if ((!channelOnly || p.src === "channel") && matches(p, toks) && !(hideFound && found.has(p.id))) counts[p.cat] = (counts[p.cat] || 0) + 1;
    }
    if (!chTotal && channelOnly) channelOnly = false;
    const allOn = CATS.every((c) => active.has(c.id));
    $("#chips").innerHTML =
      (chTotal ? `<button class="chip channel ${channelOnly ? "" : "off"}" data-channel>▶ Channel finds <span class="n">${chTotal}</span></button>` : "") +
      `<button class="chip all ${allOn ? "" : "off"}" data-all>All</button>` +
      CATS.filter((c) => totals[c.id]).map((c) =>
        `<button class="chip ${active.has(c.id) ? "" : "off"}" data-cat="${c.id}" style="--c:${c.color}">
          <span class="sw"></span>${esc(c.label)} <span class="n">${counts[c.id] || 0}</span></button>`).join("");
  };
  $("#chips").addEventListener("click", (e) => {
    const b = e.target.closest(".chip"); if (!b) return;
    if (b.dataset.channel !== undefined) { channelOnly = !channelOnly; store.set("channelOnly", channelOnly); update(); return; }
    const defaults = CATS.filter((c) => !c.defaultOff).map((c) => c.id);
    const isDefault = active.size === defaults.length && defaults.every((id) => active.has(id));
    if (b.dataset.all !== undefined) {
      active = CATS.every((c) => active.has(c.id)) ? new Set(defaults) : new Set(CATS.map((c) => c.id));
    } else {
      const id = b.dataset.cat;
      // first tap from the default view = show only this category ("just gas stations")
      if (isDefault || CATS.every((c) => active.has(c.id))) active = new Set([id]);
      else active.has(id) ? active.delete(id) : active.add(id);
      if (active.size === 0) active = new Set(defaults);
    }
    store.set("active2", [...active]);
    update();
  });

  const renderPins = (list) => {
    pinsEl.innerHTML = "";
    const frag = document.createDocumentFragment();
    const ordered = list.filter((p) => !featured(p)).concat(list.filter(featured));
    for (const p of ordered) {
      const c = CAT[p.cat] || CAT.custom;
      const el = document.createElement("button");
      el.className = "pin" + (found.has(p.id) ? " found" : "") + (selected === p.id ? " sel" : "") + (p.cat === "building" ? " minor" : "")
        + (featured(p) ? " feat" : " base") + (p === shared ? " shared" : "");
      el.style.setProperty("--c", c.color);
      el.innerHTML = `<span class="dot"></span><span class="gl">${c.glyph}</span>${parseClip(p.clip) ? '<span class="play">▶</span>' : ""}`;
      el.title = p.name;
      el.dataset.id = p.id;
      el._x = p.x; el._y = p.y; el._on = true;
      frag.appendChild(el);
    }
    pinsEl.appendChild(frag);
    const sel = pinsEl.querySelector(".sel");
    if (sel) pinsEl.appendChild(sel);
    render();
  };
  pinsEl.addEventListener("click", (e) => {
    const el = e.target.closest(".pin");
    if (el && !gesture?.moved) { e.stopPropagation(); select(el.dataset.id, false); }
  });

  const renderList = (list) => {
    $("#resultCount").textContent = `${list.length.toLocaleString()} place${list.length === 1 ? "" : "s"}` + (query ? ` for “${query}”` : "");
    const shown = list.slice(0, MAX_LIST);
    $("#results").innerHTML = shown.length
      ? shown.map((p) => {
          const c = CAT[p.cat] || CAT.custom;
          return `<li tabindex="0" data-id="${esc(p.id)}"><span class="sw" style="--c:${c.color}">${c.glyph}</span>
            <span class="t"><b>${highlight(p.name)}</b><small>${p.src === "channel" ? "▶ Channel find · " : ""}${esc(c.label)}${p.region ? " · " + highlight(p.region) : ""}</small></span>
            ${parseClip(p.clip) ? '<span class="clipb">▶</span>' : ""}
            ${found.has(p.id) ? '<span class="chk">✓</span>' : ""}</li>`;
        }).join("") + (list.length > MAX_LIST ? `<li class="empty">Showing first ${MAX_LIST} — search or filter to narrow down.</li>` : "")
      : `<li class="empty">No matches. Try another word or turn on more filters.</li>`;
  };
  $("#results").addEventListener("click", (e) => { const li = e.target.closest("li[data-id]"); if (li) select(li.dataset.id, true); });
  $("#results").addEventListener("keydown", (e) => { if (e.key === "Enter") { const li = e.target.closest("li[data-id]"); if (li) select(li.dataset.id, true); } });

  const update = () => { const list = visible(); renderChips(); renderPins(list); renderList(list); };

  const q = $("#q");
  let qt = 0;
  q.addEventListener("input", () => {
    clearTimeout(qt);
    qt = setTimeout(() => {
      query = q.value.trim(); $("#clearQ").hidden = !query;
      if (query) $("#sheet").classList.add("open");
      update();
    }, 120);
  });
  q.addEventListener("keydown", (e) => { if (e.key === "Enter") { const first = visible()[0]; if (first) { q.blur(); select(first.id, true); } } });
  $("#clearQ").onclick = () => { q.value = ""; query = ""; $("#clearQ").hidden = true; update(); };
  $("#hideFound").checked = hideFound;
  $("#hideFound").onchange = (e) => { hideFound = e.target.checked; store.set("hideFound", hideFound); update(); };

  // bottom sheet
  const sheet = $("#sheet");
  $("#sheetHandle").onclick = () => sheet.classList.toggle("open");
  let sy = null;
  $("#sheetHandle").addEventListener("touchstart", (e) => (sy = e.touches[0].clientY), { passive: true });
  $("#sheetHandle").addEventListener("touchend", (e) => {
    if (sy == null) return;
    const dy = e.changedTouches[0].clientY - sy;
    if (dy < -30) sheet.classList.add("open"); else if (dy > 30) sheet.classList.remove("open");
    sy = null;
  });

  // ---------- detail ----------
  const select = (id, fly) => {
    selected = id;
    const p = id && byId(id);
    $("#dClip").innerHTML = "";                           // stops any playing video
    if (!p) { $("#detail").hidden = true; update(); return; }
    const c = CAT[p.cat] || CAT.custom;
    $("#dCat").textContent = c.label; $("#dCat").style.setProperty("--c", c.color);
    $("#dName").textContent = p.name;
    $("#dDesc").textContent = p.desc || "";
    $("#dMeta").textContent = [p.region, ...(p.tags || []).filter((t) => t !== "mine").map((t) => "#" + t), p.src === "gtadb" ? "Source: GTADB" : ""].filter(Boolean).join("  ·  ");
    $("#dFound").textContent = found.has(p.id) ? "✓ Found — undo" : "Mark found";
    $("#dDelete").hidden = !p.custom;
    $("#dSave").hidden = p !== shared;
    $("#dFound").hidden = p === shared;
    const cl = parseClip(p.clip);
    $("#dClip").hidden = !cl;
    if (cl) {
      $("#dClip").innerHTML = `<button class="clip ${cl.short ? "short" : ""}" id="dPlay" aria-label="Play clip">
          <img src="https://i.ytimg.com/vi/${cl.id}/hqdefault.jpg" alt="" loading="lazy"><span class="big">▶</span></button>
        <a class="watch" href="${cl.href}" target="_blank" rel="noopener">Watch on YouTube ↗</a>`;
      $("#dPlay").onclick = () => {
        $("#dPlay").outerHTML = `<div class="clip ${cl.short ? "short" : ""}"><iframe src="https://www.youtube-nocookie.com/embed/${cl.id}?autoplay=1&playsinline=1&rel=0${cl.start ? "&start=" + cl.start : ""}"
          title="Clip" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe></div>`;
      };
    }
    $("#detail").hidden = false;
    if (innerWidth < 900) sheet.classList.remove("open");
    update();
    if (fly) flyTo(p.x, p.y);
  };
  $("#detailClose").onclick = () => select(null);
  $("#detail").addEventListener("click", (e) => { if (e.target.id === "detail") select(null); });
  $("#dFound").onclick = () => { found.has(selected) ? found.delete(selected) : found.add(selected); saveFound(); select(selected, false); };
  $("#dDelete").onclick = () => {
    if (!confirm("Delete this pin?")) return;
    custom = custom.filter((p) => p.id !== selected); store.set("pins", custom); select(null);
  };

  // ---------- share links ----------
  // #p=<id> opens a built-in place; #pin=<data> carries a dropped pin (name, category, spot, clip) to someone else
  const b64e = (o) => btoa(unescape(encodeURIComponent(JSON.stringify(o)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const b64d = (t) => JSON.parse(decodeURIComponent(escape(atob(t.replace(/-/g, "+").replace(/_/g, "/")))));
  const pageBase = () => (/^https?:$/.test(location.protocol) && location.hostname !== "localhost" ? location.origin + location.pathname : (window.ATLAS_SITE || location.href.split("#")[0]));
  $("#dShare").onclick = async () => {
    const p = byId(selected); if (!p) return;
    const url = pageBase() + (p.custom || p === shared
      ? "#pin=" + b64e({ n: p.name, c: p.cat, x: Math.round(p.x), y: Math.round(p.y), d: p.desc || undefined, v: p.clip || undefined })
      : "#p=" + encodeURIComponent(p.id));
    if (navigator.share && innerWidth < 900) { try { await navigator.share({ title: p.name, url }); return; } catch {} }
    try { await navigator.clipboard.writeText(url); toast("Link copied: paste it anywhere"); } catch { prompt("Copy this link:", url); }
  };
  $("#dSave").onclick = () => {
    if (!shared) return;
    const { _h, src, ...rest } = shared;
    const pin = withHay({ ...rest, id: "my-" + Date.now().toString(36), custom: true, tags: ["mine"] });
    custom.push(pin); store.set("pins", custom.map(({ _h, ...q }) => q)); shared = null;
    active.add(pin.cat); store.set("active2", [...active]);
    toast("Saved to your pins"); select(pin.id, false);
  };
  const openHash = () => {
    const h = location.hash.slice(1); if (!h) return;
    const [k, v] = [h.slice(0, h.indexOf("=")), h.slice(h.indexOf("=") + 1)];
    try {
      if (k === "p") { const p = byId(decodeURIComponent(v)); if (p) select(p.id, true); }
      if (k === "pin") {
        const d = b64d(v), x = +d.x, y = +d.y;
        if (!CAT[d.c] || !isFinite(x) || !isFinite(y) || x < BOUNDS.x0 || y < BOUNDS.y0 || x > BOUNDS.x1 || y > BOUNDS.y1) throw 0;
        shared = withHay({ id: "shared", src: "shared", cat: d.c, x, y, name: String(d.n || "Shared spot").slice(0, 60),
          desc: String(d.d || "").slice(0, 400), clip: parseClip(d.v) ? String(d.v).slice(0, 200) : "", region: "", tags: [] });
        select("shared", true); toast("Someone shared this spot with you");
      }
    } catch { toast("That link couldn't be opened"); }
    history.replaceState(null, "", location.pathname + location.search);
  };
  addEventListener("hashchange", openHash);

  // ---------- add custom pin ----------
  let addAt = null;
  $("#addCat").innerHTML = CATS.map((c) => `<option value="${c.id}" ${c.id === "custom" ? "selected" : ""}>${esc(c.label)}</option>`).join("");
  const openAdd = (sx, sy) => {
    addAt = toWorld(sx, sy);
    if (addAt.x < BOUNDS.x0 || addAt.y < BOUNDS.y0 || addAt.x > BOUNDS.x1 || addAt.y > BOUNDS.y1) return;
    $("#addForm").reset(); $("#addCat").value = "custom";
    $("#addForm h2").textContent = "Drop a pin";
    $("#addCoords").textContent = `x ${Math.round(addAt.x)}, y ${Math.round(addAt.y)}  ·  in-game ${Math.round(addAt.x - 16384)}, ${Math.round(16384 - addAt.y)}`;
    $("#addPin").hidden = false;
    setTimeout(() => $("#addForm [name=name]").focus(), 50);
  };
  $("#addClose").onclick = () => ($("#addPin").hidden = true);
  $("#addForm").onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const clip = String(f.get("clip") || "").trim();
    if (clip && !parseClip(clip)) { toast("That doesn't look like a YouTube link"); return; }
    const pin = withHay({ id: "my-" + Date.now().toString(36), custom: true, cat: f.get("cat"), x: Math.round(addAt.x), y: Math.round(addAt.y),
      name: String(f.get("name")).trim(), desc: String(f.get("desc")).trim(), clip, region: "", tags: ["mine"] });
    custom.push(pin); store.set("pins", custom.map(({ _h, ...p }) => p));
    active.add(pin.cat); store.set("active2", [...active]);
    $("#addPin").hidden = true; toast("Pin saved"); select(pin.id, false);
  };

  // ---------- menu ----------
  $("#menuBtn").onclick = () => ($("#menu").hidden = false);
  $("#menuClose").onclick = () => ($("#menu").hidden = true);
  $("#menu").addEventListener("click", (e) => { if (e.target.id === "menu") $("#menu").hidden = true; });
  $("#gtadbRev").textContent = window.GTADB_REV ? `(revision ${window.GTADB_REV})` : "";
  $("#exportBtn").onclick = async () => {
    const data = JSON.stringify({ app: "sunstate-atlas", v: 2, custom: custom.map(({ _h, ...p }) => p), found: [...found] }, null, 2);
    const file = new File([data], "sunstate-atlas-pins.json", { type: "application/json" });
    if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: "My Sunstate Atlas pins" }); return; } catch {} }
    const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $("#importFile").onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      if (d.v !== 2) throw new Error("old format");
      const ids = new Set(custom.map((p) => p.id));
      const incoming = (d.custom || []).filter((p) => p && p.id && !ids.has(p.id) && CAT[p.cat] && isFinite(p.x) && isFinite(p.y))
        .map((p) => withHay({ id: String(p.id), cat: p.cat, x: +p.x, y: +p.y, custom: true, region: String(p.region || "").slice(0, 90),
          tags: ["mine"], name: String(p.name || "Pin").slice(0, 60), desc: String(p.desc || "").slice(0, 400),
          clip: parseClip(p.clip) ? String(p.clip).slice(0, 200) : "" }));
      custom.push(...incoming); store.set("pins", custom.map(({ _h, ...p }) => p));
      (d.found || []).forEach((id) => found.add(String(id))); saveFound();
      toast(`Imported ${incoming.length} pins`); $("#menu").hidden = true; update();
    } catch { toast("That file couldn't be read"); }
    e.target.value = "";
  };
  $("#resetBtn").onclick = () => { if (confirm("Clear all ‘found’ marks?")) { found.clear(); saveFound(); update(); toast("Progress reset"); } };

  let tt = 0;
  const toast = (m) => { const t = $("#toast"); t.textContent = m; t.hidden = false; clearTimeout(tt); tt = setTimeout(() => (t.hidden = true), 1800); };

  // back: close overlays first (Android hardware back via Capacitor)
  window.atlasBack = () => {
    for (const id of ["#addPin", "#menu", "#detail"]) if (!$(id).hidden) { id === "#detail" ? select(null) : ($(id).hidden = true); return true; }
    if (sheet.classList.contains("open")) { sheet.classList.remove("open"); return true; }
    return false;
  };
  const capApp = window.Capacitor?.Plugins?.App;
  if (capApp) capApp.addListener("backButton", () => { if (!window.atlasBack()) capApp.exitApp(); });

  fit();
  update();
  openHash();
})();
