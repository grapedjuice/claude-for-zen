// Claude for Zen — background page.
// Connects to every running zen-claude-bridge (one per Claude Code session) over
// localhost WebSockets and executes the browser tools they forward.

const PORTS = Array.from({ length: 10 }, (_, i) => 47321 + i);
const MAX_SHOT_EDGE = 1456;
const MAX_SHOT_PIXELS = 1_150_000;
const MAX_PAGE_SHOTS = 8;
const LOG_LIMIT = 60;

const state = {
  paused: false,
  needsPairing: false,
  conns: new Map(), // port -> { ws, session, cwd, pid, since }
  log: [], // newest first
};
const connecting = new Set();
const shotScale = new Map(); // tabId -> CSS px per screenshot px
const network = new Map(); // tabId -> requests[]

// ---------- pairing ----------

let cachedKey;
async function pairingKey() {
  if (cachedKey === undefined) cachedKey = (await browser.storage.local.get("pairingKey")).pairingKey ?? null;
  return cachedKey;
}

const randomHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(keyHex, message) {
  const raw = new Uint8Array(keyHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function setPairingKey(key) {
  key = String(key ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("That doesn't look like a pairing key (64 hex characters).");
  await browser.storage.local.set({ pairingKey: key });
  cachedKey = key;
  state.needsPairing = false;
  // Drop sessions authenticated with the old key and reconnect with the new one.
  for (const c of state.conns.values()) c.ws.close();
  state.conns.clear();
  broadcast();
  scan();
}

// ---------- connections ----------

async function connect(port) {
  connecting.add(port);
  // Probe over HTTP first: failed WebSocket attempts make Firefox back off for up to a minute.
  try {
    const res = await fetch(`http://127.0.0.1:${port}/zen-bridge`, { cache: "no-store" });
    if ((await res.json()).bridge !== "zen-claude") throw new Error();
  } catch {
    connecting.delete(port);
    return;
  }
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
  } catch {
    connecting.delete(port);
    return;
  }
  // Mutual auth: we answer the bridge's challenge with HMAC(key), and only trust the
  // bridge once it answers ours. Commands from an unverified socket are ignored.
  let myNonce = null, verified = false;
  // Handle messages strictly in order: the bridge sends its first call right after its
  // hello, and that call must not be judged before the hello's proof is checked.
  let queue = Promise.resolve();
  ws.onmessage = (ev) => { queue = queue.then(() => handle(ev)).catch(() => {}); };
  const handle = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === "challenge" && !myNonce) {
      const key = await pairingKey();
      if (!key) {
        state.needsPairing = true;
        broadcast();
        ws.close();
        return;
      }
      myNonce = randomHex(16);
      ws.send(JSON.stringify({ type: "hello", proof: await hmac(key, `zen-ext:${msg.nonce}`), nonce: myNonce, browser: navigator.userAgent }));
    } else if (msg.type === "hello" && myNonce && !verified) {
      const key = await pairingKey();
      if (!key || msg.proof !== (await hmac(key, `zen-bridge:${myNonce}`))) {
        ws.close();
        return;
      }
      verified = true;
      connecting.delete(port);
      state.needsPairing = false;
      state.conns.set(port, { ws, session: msg.session, cwd: msg.cwd, pid: msg.pid, since: Date.now() });
      broadcast();
    } else if (msg.type === "call" && verified && TOOLS.hasOwnProperty(msg.tool)) {
      // Not awaited: calls run concurrently; only the handshake is ordered.
      const session = state.conns.get(port)?.session ?? "Claude";
      runTool(msg.tool, msg.args ?? {}, session).then((reply) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "result", id: msg.id, ...reply }));
      });
    }
  };
  ws.onclose = (ev) => {
    connecting.delete(port);
    // 4001 = the bridge didn't accept our key.
    if (ev.code === 4001 && !verified) {
      state.needsPairing = true;
      broadcast();
    }
    if (state.conns.get(port)?.ws === ws) {
      state.conns.delete(port);
      broadcast();
    }
  };
  ws.onerror = () => {};
}

function scan() {
  for (const p of PORTS) {
    if (!state.conns.has(p) && !connecting.has(p)) connect(p);
  }
}
setInterval(scan, 1500);
scan();

// ---------- popup / overlay state ----------

function snapshot() {
  return {
    paused: state.paused,
    needsPairing: state.needsPairing,
    sessions: [...state.conns.entries()].map(([port, c]) => ({ port, session: c.session, cwd: c.cwd, since: c.since })),
    log: state.log,
  };
}

// Console capture runs only while at least one Claude Code session is connected.
let consoleReg = null, consoleSync = Promise.resolve();
function syncConsoleCapture() {
  consoleSync = consoleSync.then(async () => {
    const want = state.conns.size > 0;
    if (want && !consoleReg) {
      consoleReg = await browser.contentScripts.register({ matches: ["<all_urls>"], js: [{ file: "console-hook.js" }], runAt: "document_start" });
    } else if (!want && consoleReg) {
      await consoleReg.unregister();
      consoleReg = null;
    }
  }).catch(() => {});
}

function broadcast() {
  syncConsoleCapture();
  const n = state.conns.size;
  browser.browserAction.setBadgeText({ text: state.paused ? "II" : n ? String(n) : "" });
  browser.browserAction.setBadgeBackgroundColor({ color: state.paused ? "#8a8580" : "#D97757" });
  browser.browserAction.setBadgeTextColor?.({ color: "#ffffff" });
  browser.runtime.sendMessage({ type: "state", state: snapshot() }).catch(() => {});
}
broadcast();

function record(entry) {
  state.log.unshift({ t: Date.now(), ...entry });
  state.log.length = Math.min(state.log.length, LOG_LIMIT);
  broadcast();
}

browser.runtime.onMessage.addListener((msg, sender) => {
  // Content scripts (which also run code from the javascript tool) may only press Stop;
  // pairing and state are for the popup alone.
  const fromPopup = sender.url === browser.runtime.getURL("popup/popup.html");
  if (msg?.type === "setPaused" && msg.paused && !fromPopup) {
    state.paused = true;
    broadcast();
    hideAllOverlays();
    return Promise.resolve(snapshot());
  }
  if (!fromPopup) return;
  if (msg?.type === "setPairingKey") return setPairingKey(msg.key).then(snapshot);
  if (msg?.type === "getState") return Promise.resolve(snapshot());
  if (msg?.type === "setPaused") {
    state.paused = !!msg.paused;
    broadcast();
    if (state.paused) hideAllOverlays();
    return Promise.resolve(snapshot());
  }
  if (msg?.type === "clearLog") {
    state.log = [];
    broadcast();
    return Promise.resolve(snapshot());
  }
});

async function hideAllOverlays() {
  for (const tab of await browser.tabs.query({})) {
    browser.tabs.sendMessage(tab.id, { zen: true, cmd: "overlay", mode: "off" }, { frameId: 0 }).catch(() => {});
  }
}

// ---------- network capture ----------

const pushRequest = (d, extra) => {
  if (d.tabId < 0) return;
  const list = network.get(d.tabId) ?? [];
  list.push({ method: d.method, url: d.url, type: d.type, t: d.timeStamp, ...extra });
  if (list.length > 400) list.splice(0, list.length - 400);
  network.set(d.tabId, list);
};
browser.webRequest.onBeforeRequest.addListener(
  (d) => { if (d.type === "main_frame" && d.tabId >= 0) network.set(d.tabId, []); },
  { urls: ["<all_urls>"] }
);
browser.webRequest.onCompleted.addListener((d) => pushRequest(d, { status: d.statusCode }), { urls: ["<all_urls>"] });
browser.webRequest.onErrorOccurred.addListener((d) => pushRequest(d, { error: d.error }), { urls: ["<all_urls>"] });
browser.tabs.onRemoved.addListener((id) => { network.delete(id); shotScale.delete(id); });

// ---------- helpers ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`Timed out: ${what}`); })]);
const text = (t) => ({ content: [{ type: "text", text: t }] });
const json = (v) => text(JSON.stringify(v, null, 2));

async function resolveTab(tabId) {
  if (tabId != null) {
    try { return await browser.tabs.get(tabId); } catch { throw new Error(`No tab with id ${tabId}. Call tabs_context for current ids.`); }
  }
  const win = await browser.windows.getLastFocused({ windowTypes: ["normal"] });
  const [tab] = await browser.tabs.query({ active: true, windowId: win.id });
  if (!tab) throw new Error("No active tab found.");
  return tab;
}

async function content(tab, msg) {
  const send = () => browser.tabs.sendMessage(tab.id, { zen: true, ...msg }, { frameId: 0 });
  try {
    return await send();
  } catch (err) {
    if (!/Receiving end does not exist|Could not establish connection/i.test(String(err?.message ?? err))) throw err;
    try {
      await browser.tabs.executeScript(tab.id, { file: "/content.js", runAt: "document_start" });
    } catch {
      throw new Error(`Can't access this page (${tab.url}). Browser-internal pages like about: and the add-ons store are off-limits to extensions.`);
    }
    return await send();
  }
}

async function contentOk(tab, msg) {
  const res = await content(tab, msg);
  if (res?.error) throw new Error(res.error);
  return res;
}

// Runs `start` (which triggers a navigation and returns the tab id) and waits for that
// tab to finish loading. The listener is attached first so no status event is missed.
async function navigateAndWait(start, timeout = 20000) {
  const progress = new Map(); // tabId -> "loading" | "complete"
  let tabId = null, finish;
  const finished = new Promise((r) => (finish = r));
  const onUpd = (id, info) => {
    if (info.status === "loading") progress.set(id, "loading");
    else if (info.status === "complete" && progress.get(id) === "loading") progress.set(id, "complete");
    if (id === tabId && progress.get(id) === "complete") finish(true);
  };
  browser.tabs.onUpdated.addListener(onUpd);
  const timer = setTimeout(() => finish(false), timeout);
  try {
    tabId = await start();
    if (progress.get(tabId) === "complete") finish(true);
    // Hash changes and same-document navigations never report "loading".
    setTimeout(async () => {
      if (progress.has(tabId)) return;
      const t = await browser.tabs.get(tabId).catch(() => null);
      if (!t || t.status === "complete") finish(true);
    }, 1500);
    return { tabId, loaded: await finished };
  } finally {
    clearTimeout(timer);
    browser.tabs.onUpdated.removeListener(onUpd);
  }
}

function normalizeUrl(url) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url)) return `http://${url}`;
  return `https://${url}`;
}

function describeTab(t) {
  return { tabId: t.id, title: t.title, url: t.url, active: t.active, ...(t.hidden ? { hidden: "other workspace" } : {}), ...(t.pinned ? { pinned: true } : {}) };
}

// ---------- screenshots ----------

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode screenshot"));
    img.src = dataUrl;
  });
}

// Runs fn(viewport) while the overlay is hidden. The viewport is null if the page can't be reached.
async function withoutOverlay(tab, fn) {
  let vp = null;
  try { vp = await withTimeout(content(tab, { cmd: "overlay", mode: "hide" }), 3000, "overlay"); } catch {}
  await sleep(60);
  try {
    return await fn(vp);
  } finally {
    if (vp) content(tab, { cmd: "overlay", mode: "show" }).catch(() => {});
  }
}

async function capture(tab) {
  if (!tab.active) {
    await browser.tabs.update(tab.id, { active: true });
    await sleep(250);
  }
  const grab = () => withTimeout(browser.tabs.captureVisibleTab(tab.windowId, { format: "png" }), 10000,
    "Zen didn't paint the tab in time — is the window minimized?");
  return withoutOverlay(tab, async (vp) => {
    let dataUrl;
    try {
      dataUrl = await grab();
    } catch (err) {
      // Windows stops painting occluded/minimized windows; bring Zen forward and retry.
      const win = await browser.windows.get(tab.windowId);
      await browser.windows.update(tab.windowId, { focused: true, ...(win.state === "minimized" ? { state: "normal" } : {}) });
      await sleep(400);
      dataUrl = await grab();
    }
    const img = await loadImage(dataUrl);
    const cssW = vp?.w ?? img.naturalWidth / (vp?.dpr ?? 1);
    return { img, cssW };
  });
}

// The whole page in slices, because a single image would be scaled down until it's unreadable.
async function fullPage(tab) {
  const { w, h } = await contentOk(tab, { cmd: "page_size" });
  const zoomed = await browser.tabs.getZoom(tab.id); // captureTab multiplies its scale by this
  const covered = Math.min(h, MAX_PAGE_SHOTS * MAX_SHOT_EDGE);
  const images = await withoutOverlay(tab, async () => {
    const shots = [];
    for (let y = 0; y < covered; y += MAX_SHOT_EDGE) {
      const height = Math.min(MAX_SHOT_EDGE, covered - y);
      const scale = fit(w, MAX_SHOT_EDGE)[0] / w / zoomed;
      const url = await withTimeout(browser.tabs.captureTab(tab.id, { format: "jpeg", quality: 85, rect: { x: 0, y, width: w, height }, scale }), 6000,
        "Zen didn't paint the page in time — is the window minimized?");
      shots.push({ type: "image", data: url.split(",")[1], mimeType: "image/jpeg" });
    }
    return shots;
  });
  const cut = covered < h ? ` Only the first ${covered} of ${h}px are shown; use get_page_text or scroll for the rest.` : "";
  return { content: [...images, { type: "text", text: `Full page of tab ${tab.id} in ${images.length} image(s) from top to bottom, for reading only: their coordinates can't be clicked.${cut} "${tab.title}" — ${tab.url}` }] };
}

function toJpeg(img, sx, sy, sw, sh, w, h) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
}

function fit(w, h, maxW = Infinity) {
  const s = Math.min(1, maxW / w, MAX_SHOT_EDGE / Math.max(w, h), Math.sqrt(MAX_SHOT_PIXELS / (w * h)));
  return [Math.round(w * s), Math.round(h * s)];
}

async function screenshot(tab) {
  const { img, cssW } = await capture(tab);
  const [w, h] = fit(img.naturalWidth, img.naturalHeight, cssW);
  shotScale.set(tab.id, cssW / w);
  return {
    content: [
      { type: "image", data: toJpeg(img, 0, 0, img.naturalWidth, img.naturalHeight, w, h), mimeType: "image/jpeg" },
      { type: "text", text: `Screenshot of tab ${tab.id} (${w}x${h}). "${tab.title}" — ${tab.url}` },
    ],
  };
}

async function zoom(tab, region) {
  if (!region) throw new Error("zoom needs region: [x0, y0, x1, y1]");
  const { img, cssW } = await capture(tab);
  const k = shotScale.get(tab.id) ?? 1; // CSS px per screenshot px
  const devPerCss = img.naturalWidth / cssW;
  const [x0, y0, x1, y1] = region.map((v) => v * k * devPerCss);
  const sw = Math.max(1, x1 - x0), sh = Math.max(1, y1 - y0);
  const [w, h] = fit(sw, sh);
  return {
    content: [
      { type: "image", data: toJpeg(img, x0, y0, sw, sh, w, h), mimeType: "image/jpeg" },
      { type: "text", text: `Zoomed region [${region.join(", ")}] of tab ${tab.id}.` },
    ],
  };
}

// ---------- JavaScript ----------

// Ways to run the user's code, most faithful first. Plain code returns its last
// expression natively; top-level await needs an async wrapper, where we guess that the
// last line is the value to return and fall back to no return if that doesn't parse.
function codeVariants(code) {
  if (!/\bawait\b/.test(code)) return [code];
  const lines = code.trimEnd().split("\n");
  const last = lines.pop().trim().replace(/;$/, "");
  // Runtime errors are caught inside the wrapper, so a rejected executeScript can only
  // mean the variant failed to parse; that makes retrying safe (the code never ran).
  const wrap = (body) => `(async () => { try {\n${body}\n} catch (e) { return { __zenError: String((e && e.stack) || e) }; } })()`;
  return [wrap([...lines, `return (${last});`].join("\n")), wrap(code)];
}

async function runUserCode(tabId, code) {
  const variants = codeVariants(code);
  let lastErr;
  for (const variant of variants) {
    let result;
    try {
      [result] = await browser.tabs.executeScript(tabId, { code: variant });
    } catch (err) {
      lastErr = err;
      if (variants.length > 1) continue;
      throw err;
    }
    if (result && typeof result === "object" && "__zenError" in result) throw new Error(result.__zenError);
    return result;
  }
  throw lastErr;
}

function formatValue(v) {
  if (v === undefined) return "undefined";
  if (typeof v === "string") return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

// ---------- tools ----------

const SUMMARY = {
  navigate: (a) => a.url,
  tabs_create: (a) => a.url ?? "new tab",
  computer: (a) => [a.action.replace(/_/g, " "), a.ref ?? (a.coordinate ? `(${a.coordinate.join(", ")})` : ""), a.text ? `“${a.text.slice(0, 40)}”` : ""].filter(Boolean).join(" "),
  find: (a) => `“${a.query}”`,
  form_input: (a) => `${a.ref} = ${String(a.value).slice(0, 40)}`,
  javascript: (a) => a.code.slice(0, 60),
  tabs_close: (a) => `tab ${a.tabId}`,
  tabs_select: (a) => `tab ${a.tabId}`,
  resize_window: (a) => `${a.width}×${a.height}`,
  read_page: (a) => a.filter === "interactive" ? "interactive elements" : "full page",
  screenshot: (a) => a.full_page ? "full page" : "visible area",
  tabs_context: (a) => a.all_windows ? "all windows" : "current window",
  get_page_text: () => "page text",
  read_console_messages: (a) => a.onlyErrors ? "errors only" : "all messages",
  read_network_requests: (a) => a.urlPattern ? `matching “${a.urlPattern}”` : "all requests",
};

async function runTool(name, args, session) {
  if (state.paused) {
    return { error: "The user paused Claude in Zen. Ask them to resume it from the Claude for Zen toolbar button." };
  }
  const entry = { session, tool: name, summary: SUMMARY[name]?.(args) ?? "" };
  try {
    const res = await TOOLS[name](args);
    record({ ...entry, ok: true });
    return res;
  } catch (err) {
    const message = String(err?.message ?? err);
    record({ ...entry, ok: false, error: message });
    return { error: message };
  }
}

const TOOLS = {
  async tabs_context({ all_windows }) {
    const win = await browser.windows.getLastFocused({ windowTypes: ["normal"] });
    const tabs = await browser.tabs.query(all_windows ? {} : { windowId: win.id });
    return json({ windowId: win.id, tabs: tabs.map(describeTab) });
  },

  async tabs_create({ url }) {
    const create = async () => (await browser.tabs.create({ url: url ? normalizeUrl(url) : undefined, active: true })).id;
    const tabId = url ? (await navigateAndWait(create)).tabId : await create();
    return json(describeTab(await browser.tabs.get(tabId)));
  },

  async tabs_close({ tabId }) {
    await resolveTab(tabId);
    await browser.tabs.remove(tabId);
    return text(`Closed tab ${tabId}.`);
  },

  async tabs_select({ tabId }) {
    const tab = await resolveTab(tabId);
    await browser.tabs.update(tab.id, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
    return json(describeTab(await browser.tabs.get(tab.id)));
  },

  async navigate({ url, tabId }) {
    const tab = await resolveTab(tabId);
    const { loaded } = await navigateAndWait(async () => {
      if (url === "back") await browser.tabs.goBack(tab.id);
      else if (url === "forward") await browser.tabs.goForward(tab.id);
      else await browser.tabs.update(tab.id, { url: normalizeUrl(url) });
      return tab.id;
    });
    const t = await browser.tabs.get(tab.id);
    content(t, { cmd: "overlay", mode: "pulse" }).catch(() => {});
    return text(`${loaded ? "Loaded" : "Still loading (timed out waiting)"}: "${t.title}" — ${t.url}`);
  },

  async screenshot({ tabId, full_page }) {
    const tab = await resolveTab(tabId);
    return full_page ? fullPage(tab) : screenshot(tab);
  },

  async computer(args) {
    const tab = await resolveTab(args.tabId);
    const { action } = args;
    if (action === "screenshot") return screenshot(tab);
    if (action === "zoom") return zoom(tab, args.region);
    if (action === "wait") {
      await sleep(Math.min(args.duration ?? 1, 10) * 1000);
      return text(`Waited ${args.duration ?? 1}s.`);
    }
    const k = shotScale.get(tab.id) ?? 1;
    const point = args.coordinate ? args.coordinate.map((v) => v * k) : null;
    const res = await contentOk(tab, { cmd: "computer", action, point, ref: args.ref, text: args.text, direction: args.scroll_direction, amount: args.scroll_amount });
    // Give the page a moment to react (navigation, re-render) before the next step.
    await sleep(action === "hover" || action === "scroll" ? 150 : 350);
    return text(res.text);
  },

  async read_page({ tabId, filter, ref_id, max_chars }) {
    const tab = await resolveTab(tabId);
    const res = await contentOk(tab, { cmd: "read_page", filter, ref_id, max_chars });
    return text(res.text);
  },

  async find({ query, tabId }) {
    const res = await contentOk(await resolveTab(tabId), { cmd: "find", query });
    return text(res.text);
  },

  async form_input({ ref, value, tabId }) {
    const res = await contentOk(await resolveTab(tabId), { cmd: "form_input", ref, value });
    return text(res.text);
  },

  async get_page_text({ tabId, max_chars }) {
    const res = await contentOk(await resolveTab(tabId), { cmd: "page_text", max_chars });
    return text(res.text);
  },

  async javascript({ code, tabId }) {
    const tab = await resolveTab(tabId);
    content(tab, { cmd: "overlay", mode: "pulse" }).catch(() => {});
    let result;
    try {
      result = await runUserCode(tab.id, code);
    } catch (err) {
      throw new Error(`JavaScript error: ${err?.message ?? err}`);
    }
    const out = formatValue(result);
    return text(out.length > 30000 ? out.slice(0, 30000) + "\n…(truncated)" : out);
  },

  async read_console_messages({ tabId, onlyErrors, pattern, limit, clear }) {
    const tab = await resolveTab(tabId);
    const res = await contentOk(tab, { cmd: "console", onlyErrors, pattern, limit, clear });
    if (res.notHooked) {
      // The page loaded before any session connected; start capturing now.
      await browser.tabs.executeScript(tab.id, { file: "/console-hook.js" });
      return text("Console capture just started for this tab (it loaded before Claude connected). Reload the page or repeat the action, then read again.");
    }
    return text(res.text);
  },

  async read_network_requests({ tabId, urlPattern, limit = 50 }) {
    const tab = await resolveTab(tabId);
    let list = network.get(tab.id) ?? [];
    if (urlPattern) list = list.filter((r) => r.url.includes(urlPattern));
    list = list.slice(-limit);
    if (!list.length) return text("No requests recorded for this tab (requests are captured from page load once the extension is running).");
    return text(list.map((r) => `${r.method} ${r.status ?? r.error} ${r.type} ${r.url}`).join("\n"));
  },

  async resize_window({ width, height, tabId }) {
    const tab = await resolveTab(tabId);
    const win = await browser.windows.update(tab.windowId, { width, height, state: "normal" });
    return text(`Window ${win.id} is now ${win.width}x${win.height}.`);
  },
};
