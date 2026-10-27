// Claude for Zen — console capture. Registered as a content script only while a Claude Code
// session is connected (wrapping console.* changes the source location devtools shows for
// every log, so it shouldn't run on every site all the time). content.js reads the buffer;
// both share the extension's content-script global for this frame.
(() => {
  if (window.__zenConsole) return;
  const buf = [];
  window.__zenConsole = { buf };

  const push = (level, args) => {
    const parts = [];
    for (const a of args) {
      if (a === null || typeof a !== "object") { parts.push(String(a)); continue; }
      try { parts.push(a instanceof Error || a?.stack ? `${a.name}: ${a.message}` : JSON.stringify(a)); }
      catch { parts.push(String(a)); }
    }
    buf.push({ level, text: parts.join(" ").slice(0, 2000), t: Date.now() });
    if (buf.length > 500) buf.shift();
  };

  try {
    const pageConsole = window.wrappedJSObject.console;
    for (const level of ["log", "info", "warn", "error", "debug"]) {
      const orig = pageConsole[level];
      exportFunction(function (...args) {
        try { push(level, args); } catch {}
        // Spread, not apply: the page can't read a content-script array through Xrays.
        return orig.call(pageConsole, ...args);
      }, pageConsole, { defineAs: level });
    }
  } catch {}
  window.addEventListener("error", (e) => push("error", [`Uncaught ${e.message} (${e.filename}:${e.lineno})`]));
  window.addEventListener("unhandledrejection", (e) => push("error", [`Unhandled rejection: ${e.reason?.message ?? e.reason}`]));
})();
