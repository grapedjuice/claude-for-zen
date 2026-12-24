const $ = (id) => document.getElementById(id);
const SVG_NS = "http://www.w3.org/2000/svg";

const ICON_FOR = {
  navigate: "navigate", computer: "computer", screenshot: "screenshot", read_page: "read", get_page_text: "read",
  find: "find", tabs_context: "tabs", tabs_create: "tabs", tabs_close: "tabs", tabs_select: "tabs", resize_window: "tabs",
  javascript: "code", read_console_messages: "code", read_network_requests: "code", form_input: "form", file_upload: "form",
};
const LABEL = {
  navigate: "Navigate", computer: "Interact", screenshot: "Screenshot", read_page: "Read page", get_page_text: "Read text",
  find: "Find", tabs_context: "List tabs", tabs_create: "New tab", tabs_close: "Close tab", tabs_select: "Switch tab",
  resize_window: "Resize window", javascript: "Run script", read_console_messages: "Console", read_network_requests: "Network",
  form_input: "Fill field", file_upload: "Attach file",
};

function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 5) return "now";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h`;
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

let current = null;

function render(state) {
  current = state;
  const n = state.sessions.length;
  // Pairing only matters when nothing is connected; a rejected extra bridge shouldn't nag.
  const pairing = state.needsPairing && !n;
  const status = $("status");
  status.className = "status " + (state.paused ? "paused" : n ? "live" : pairing ? "pairing" : "searching");
  $("status-text").textContent = state.paused
    ? "Paused — Claude can't control Zen"
    : n ? `Connected to ${n} Claude Code session${n > 1 ? "s" : ""}`
    : pairing ? "Needs pairing with Claude Code" : "Waiting for Claude Code…";
  $("allow").checked = !state.paused;

  $("sessions").replaceChildren(...state.sessions.map((s) => {
    const row = el("div", "session");
    row.title = s.cwd ?? "";
    const icon = el("div", "icon");
    icon.append(svgIcon("terminal"));
    const meta = el("div", "meta");
    meta.append(el("div", "name ellipsis", s.session), el("div", "path ellipsis", shortPath(s.cwd)));
    row.append(icon, meta, el("div", "live-pill", "Live"));
    return row;
  }));

  const log = $("log");
  log.replaceChildren(...state.log.map((e) => {
    const li = el("li", e.ok ? "" : "failed");
    li.title = e.error ?? e.summary ?? "";
    const icon = el("div", "tool-icon");
    icon.append(svgIcon(ICON_FOR[e.tool] ?? "computer"));
    const what = el("div", "what");
    what.append(el("div", "tool ellipsis", LABEL[e.tool] ?? e.tool), el("div", "detail ellipsis", e.ok ? (e.summary || "") : e.error));
    li.append(icon, what, el("div", "when", ago(e.t)));
    return li;
  }));
  $("empty").hidden = state.log.length > 0;
  $("clear").hidden = state.log.length === 0;
  if (!manualPair) $("pair").hidden = !pairing;
  // Only choose the initial state; after that the user controls it.
  if (first) $("setup").open = n === 0 && state.log.length === 0 && !pairing;
  first = false;
}
let first = true, manualPair = false;

function svgIcon(name) {
  const svg = document.createElementNS(SVG_NS, "svg");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

// "C:\Users\me\code\project" -> "…\code\project"; full path stays in the tooltip.
function shortPath(p) {
  if (!p || p.length <= 34) return p ?? "";
  const sep = p.includes("\\") ? "\\" : "/";
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length <= 3 ? p : `…${sep}${parts.slice(-2).join(sep)}`;
}

$("pair-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const err = $("pair-error");
  err.textContent = "";
  try {
    render(await browser.runtime.sendMessage({ type: "setPairingKey", key: $("pair-key").value }));
    $("pair-key").value = "";
    manualPair = false;
    $("pair").hidden = true;
  } catch (ex) {
    err.textContent = String(ex?.message ?? ex).replace(/^Error: /, "");
  }
});
$("show-pair").addEventListener("click", () => {
  manualPair = true;
  $("pair").hidden = false;
  $("pair-key").focus();
});

$("allow").addEventListener("change", async (e) => {
  render(await browser.runtime.sendMessage({ type: "setPaused", paused: !e.target.checked }));
});
$("clear").addEventListener("click", async () => {
  render(await browser.runtime.sendMessage({ type: "clearLog" }));
});
browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "state") render(msg.state);
});
setInterval(() => current && render(current), 15000);

browser.runtime.sendMessage({ type: "getState" }).then(render);
