// Claude for Zen — content script: page reading, synthetic input, console capture, overlay.
(() => {
  if (window.__claudeForZen) return;
  window.__claudeForZen = true;

  // ---------- element refs ----------

  let refSeq = 0;
  const refOf = new WeakMap();
  const byRef = new Map();
  function refFor(el) {
    let r = refOf.get(el);
    if (!r) {
      r = `ref_${++refSeq}`;
      refOf.set(el, r);
      byRef.set(r, new WeakRef(el));
    }
    return r;
  }
  function elFor(ref) {
    const el = byRef.get(ref)?.deref();
    if (!el || !el.isConnected) throw new Error(`${ref} is no longer on the page. Call read_page or find again for fresh refs.`);
    return el;
  }

  // ---------- roles & names ----------

  const INPUT_ROLES = { checkbox: "checkbox", radio: "radio", range: "slider", button: "button", submit: "button", reset: "button", image: "button", search: "searchbox", number: "spinbutton" };
  const TAG_ROLES = { A: "link", BUTTON: "button", SELECT: "combobox", TEXTAREA: "textbox", NAV: "navigation", MAIN: "main", HEADER: "banner", FOOTER: "contentinfo", ASIDE: "complementary", FORM: "form", DIALOG: "dialog", IMG: "img", UL: "list", OL: "list", LI: "listitem", TABLE: "table", TR: "row", TH: "columnheader", TD: "cell", SUMMARY: "button", OPTION: "option", LABEL: "label", IFRAME: "iframe", VIDEO: "video", AUDIO: "audio", SECTION: "region", ARTICLE: "article" };
  const INTERACTIVE_ROLES = new Set(["link", "button", "textbox", "searchbox", "combobox", "checkbox", "radio", "slider", "spinbutton", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem", "listbox"]);
  const STRUCTURAL_ROLES = new Set(["navigation", "main", "banner", "contentinfo", "complementary", "form", "dialog", "alertdialog", "list", "table", "row", "region", "article", "heading", "img", "tablist", "menu", "menubar", "toolbar", "listitem", "cell", "columnheader", "iframe", "video", "audio", "alert", "status", "label"]);

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(" ")[0];
    const tag = el.tagName;
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "INPUT") return INPUT_ROLES[(el.type || "text").toLowerCase()] ?? (el.type === "hidden" ? null : "textbox");
    if (tag === "A") return el.hasAttribute("href") ? "link" : null;
    if (tag === "SECTION" && !el.hasAttribute("aria-label") && !el.hasAttribute("aria-labelledby")) return null;
    if (TAG_ROLES[tag]) return TAG_ROLES[tag];
    if (el.isContentEditable && el.parentElement && !el.parentElement.isContentEditable) return "textbox";
    return null;
  }

  const clean = (s, n = 120) => {
    s = (s ?? "").replace(/\s+/g, " ").trim();
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  };

  function nameOf(el, role) {
    const aria = el.getAttribute("aria-label");
    if (aria) return clean(aria);
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      if (t.trim()) return clean(t);
    }
    if (el.labels?.length) return clean(el.labels[0].textContent);
    if (el.tagName === "IMG") return clean(el.alt || el.title);
    if (el.tagName === "INPUT" && /^(submit|button|reset)$/.test(el.type)) return clean(el.value);
    if (role === "textbox" || role === "searchbox" || role === "combobox" || role === "spinbutton") {
      return clean(el.placeholder || el.title || el.getAttribute("aria-placeholder") || el.name);
    }
    if (INTERACTIVE_ROLES.has(role) || role === "heading" || role === "text" || role === "label" || role === "listitem" || role === "cell" || role === "columnheader") {
      const t = clean(el.innerText ?? el.textContent);
      if (t) return t;
      const img = el.querySelector("img[alt], svg[aria-label], [aria-label]");
      if (img) return clean(img.getAttribute("alt") || img.getAttribute("aria-label"));
    }
    return clean(el.title);
  }

  function stateOf(el, role) {
    const bits = [];
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      if (el.type === "checkbox" || el.type === "radio") bits.push(el.checked ? "checked" : "unchecked");
      else if (el.type === "password") { if (el.value) bits.push(`value="••••"`); }
      else if (el.value) bits.push(`value="${clean(el.value, 80)}"`);
    } else if (el.tagName === "SELECT") {
      bits.push(`value="${clean(el.selectedOptions[0]?.textContent ?? "", 60)}"`);
    } else if (role === "textbox" && el.isContentEditable && el.innerText.trim()) {
      bits.push(`value="${clean(el.innerText, 80)}"`);
    }
    for (const a of ["aria-checked", "aria-selected", "aria-expanded", "aria-pressed"]) {
      const v = el.getAttribute(a);
      if (v) bits.push(`${a.slice(5)}=${v}`);
    }
    if (el.disabled || el.getAttribute("aria-disabled") === "true") bits.push("disabled");
    if (role === "heading") bits.push(`level=${el.getAttribute("aria-level") ?? el.tagName.slice(1)}`);
    if (role === "link" && el.href && !el.href.startsWith("javascript:")) bits.push(`href="${clean(el.getAttribute("href"), 80)}"`);
    return bits.join(" ");
  }

  function isInteractive(el, role) {
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute("onclick") || (el.tabIndex >= 0 && el.hasAttribute("tabindex"))) return true;
    return false;
  }

  function visible(el) {
    if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true, opacityProperty: false })) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    return true;
  }

  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD", "SVG", "PATH", "BR", "HR"]);

  function line(el, role, depth) {
    const name = nameOf(el, role);
    const st = stateOf(el, role);
    const r = refFor(el);
    return `${"  ".repeat(depth)}- ${role ?? "generic"}${name ? ` "${name.replace(/"/g, "'")}"` : ""}${st ? " " + st : ""} [${r}]`;
  }

  function buildTree(root, interactiveOnly, maxChars) {
    const out = [];
    let size = 0;
    let truncated = false;
    const emit = (s) => {
      if (size + s.length > maxChars) { truncated = true; return false; }
      out.push(s);
      size += s.length + 1;
      return true;
    };
    const walk = (node, depth) => {
      if (truncated) return;
      if (node.nodeType === Node.TEXT_NODE) {
        if (interactiveOnly) return;
        const t = clean(node.textContent, 200);
        if (t) emit(`${"  ".repeat(depth)}- text "${t.replace(/"/g, "'")}"`);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIP.has(node.tagName.toUpperCase()) || node.id === "claude-for-zen-overlay") return;
      if (!visible(node)) return;
      const role = roleOf(node);
      const interactive = isInteractive(node, role);
      let childDepth = depth;
      if (interactive || (!interactiveOnly && role && STRUCTURAL_ROLES.has(role))) {
        if (!emit(line(node, role ?? "button", interactiveOnly ? 0 : depth))) return;
        childDepth = depth + 1;
        // A control's or heading's text is already its name; only descend into containers.
        if ((interactive || role === "heading") && role !== "listbox" && node.tagName !== "SELECT" && !node.querySelector("a[href],button,input,select,textarea,[role=button],[role=link]")) return;
        if (node.tagName === "SELECT") return;
      }
      if (node.shadowRoot) for (const c of node.shadowRoot.childNodes) walk(c, childDepth);
      for (const c of node.childNodes) walk(c, childDepth);
    };
    walk(root, 0);
    return { text: out.join("\n"), truncated };
  }

  // ---------- geometry & synthetic input ----------

  function centerOf(el) {
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    const b = el.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }

  function elementAt(x, y) {
    overlayHost && (overlayHost.style.display = "none");
    let el = document.elementFromPoint(x, y);
    overlayHost && (overlayHost.style.display = "");
    // Descend into open shadow roots and same-origin iframes are not followed.
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function describe(el) {
    const role = roleOf(el) ?? el.tagName.toLowerCase();
    const name = nameOf(el, role) || clean(el.innerText ?? el.textContent, 60);
    return `${role}${name ? ` "${name}"` : ""}`;
  }

  // document.activeElement stops at shadow hosts; follow focus into open shadow roots.
  function activeEl() {
    let a = document.activeElement;
    while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  function focusable(el) {
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (n.matches?.("a[href],button,input,select,textarea,[tabindex],[contenteditable=''],[contenteditable=true]") || n.isContentEditable) return n;
    }
    return null;
  }

  function mouse(el, type, x, y, extra = {}) {
    const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
    return el.dispatchEvent(new Ctor(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, screenX: x + screenX, screenY: y + screenY,
      pointerId: 1, pointerType: "mouse", isPrimary: true, ...extra,
    }));
  }

  function hover(el, x, y) {
    mouse(el, "pointerover", x, y);
    mouse(el, "pointerenter", x, y, { bubbles: false });
    mouse(el, "mouseover", x, y);
    mouse(el, "mouseenter", x, y, { bubbles: false });
    mouse(el, "pointermove", x, y);
    mouse(el, "mousemove", x, y);
  }

  function click(el, x, y, count = 1, button = 0) {
    hover(el, x, y);
    for (let i = 1; i <= count; i++) {
      const btn = { button, buttons: button === 2 ? 2 : 1, detail: i };
      mouse(el, "pointerdown", x, y, btn);
      mouse(el, "mousedown", x, y, btn);
      if (i === 1) {
        // Like a real click: focus the clicked control, or blur the current one.
        const f = focusable(el);
        if (f) { if (activeEl() !== f) f.focus({ preventScroll: true }); }
        else activeEl()?.blur?.();
      }
      mouse(el, "pointerup", x, y, { ...btn, buttons: 0 });
      mouse(el, "mouseup", x, y, { ...btn, buttons: 0 });
      if (button === 0) {
        // dispatchEvent("click") runs activation behavior (links, checkboxes, submit buttons).
        mouse(el, "click", x, y, { ...btn, buttons: 0 });
      }
    }
    if (button === 2) mouse(el, "contextmenu", x, y, { button: 2, buttons: 0 });
    if (count === 2) mouse(el, "dblclick", x, y, { detail: 2 });
    if (count === 3) {
      const block = el.closest("p,li,td,div,span,h1,h2,h3,h4,h5,h6") ?? el;
      if (el.select) el.select();
      else getSelection().selectAllChildren(block);
    }
  }

  // ---------- drag and drop ----------

  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const DRAG_STEPS = 8; // few, because timers in background tabs only fire once a second

  function draggableAt(el) {
    for (let n = el; n; n = n.parentElement ?? n.getRootNode().host) if (n.draggable) return n;
    return null;
  }

  // toEl stands in for points outside the viewport.
  async function drag(el, x, y, toX, toY, toEl) {
    if (el.tagName === "INPUT" && el.type === "range") return dragRange(el, toX, toY);
    const target = (px, py) => elementAt(px, py) ?? toEl ?? el;
    const path = Array.from({ length: DRAG_STEPS }, (_, i) => [x + ((toX - x) * (i + 1)) / DRAG_STEPS, y + ((toY - y) * (i + 1)) / DRAG_STEPS]);
    const held = { button: 0, buttons: 1, detail: 1 };
    hover(el, x, y);
    mouse(el, "pointerdown", x, y, held);
    if (mouse(el, "mousedown", x, y, held)) focusable(el)?.focus({ preventScroll: true });
    const source = draggableAt(el);
    if (source) {
      const dropped = await dragNative(source, x, y, path, target);
      if (dropped !== null) return dropped;
    }
    let over = el;
    for (const [px, py] of path) {
      await pause(20);
      const next = target(px, py);
      if (next !== over) {
        mouse(over, "pointerout", px, py, held);
        mouse(over, "mouseout", px, py, held);
        mouse(next, "pointerover", px, py, held);
        mouse(next, "mouseover", px, py, held);
        over = next;
      }
      mouse(over, "pointermove", px, py, { ...held, button: -1 });
      mouse(over, "mousemove", px, py, held);
      showCursor(px, py);
    }
    await pause(80); // let the page catch up with the last move
    mouse(over, "pointerup", toX, toY, { ...held, buttons: 0 });
    mouse(over, "mouseup", toX, toY, { ...held, buttons: 0 });
    return `Dragged ${describe(el)} to ${describe(over)}. Check the page: some sites ignore simulated dragging. If a slider didn't move, focus it and press arrow keys.`;
  }

  // HTML drag and drop (draggable="true"). Returns null if the page cancels it, which means
  // that it follows the pointer itself.
  async function dragNative(source, x, y, path, target) {
    // window.* builds the objects in the page's realm; otherwise the page can't read them.
    const dataTransfer = new window.DataTransfer();
    dataTransfer.effectAllowed = "all";
    const fire = (el, type, px, py, cancelable = true) => el.dispatchEvent(new window.DragEvent(type, {
      bubbles: true, cancelable, composed: true, view: window, clientX: px, clientY: py, screenX: px + screenX, screenY: py + screenY, buttons: 1, dataTransfer,
    }));
    if (!fire(source, "dragstart", x, y)) return null;
    mouse(source, "pointercancel", x, y);
    let over = null, accepted = false;
    for (const [px, py] of path) {
      await pause(20);
      fire(source, "drag", px, py);
      const next = target(px, py);
      if (next !== over) {
        fire(next, "dragenter", px, py);
        if (over) fire(over, "dragleave", px, py, false);
        over = next;
      }
      accepted = !fire(over, "dragover", px, py); // canceling it is how a page accepts a drop
      showCursor(px, py);
    }
    const [toX, toY] = path.at(-1);
    if (accepted) fire(over, "drop", toX, toY);
    else fire(over, "dragleave", toX, toY, false);
    fire(source, "dragend", toX, toY, false);
    return accepted ? `Dragged ${describe(source)} onto ${describe(over)}.` : `Dragged ${describe(source)} to ${describe(over)}, but the page doesn't accept a drop there.`;
  }

  // The browser only moves a slider's thumb for real input, so set the value it would get.
  function dragRange(el, toX, toY) {
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    const min = Number(el.min || 0), max = Number(el.max || 100);
    let part = r.height > r.width ? (r.bottom - toY) / r.height : (toX - r.left) / r.width;
    if (r.height <= r.width && cs.direction === "rtl") part = 1 - part;
    // The browser rounds it to the step.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, min + Math.min(1, Math.max(0, part)) * (max - min));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return `Moved ${describe(el)} to ${el.value}.`;
  }

  const KEY_ALIASES = { return: "Enter", enter: "Enter", esc: "Escape", escape: "Escape", tab: "Tab", backspace: "Backspace", delete: "Delete", del: "Delete", space: " ", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft", arrowright: "ArrowRight", home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown", page_up: "PageUp", page_down: "PageDown" };

  function parseCombo(combo) {
    const parts = combo.split("+");
    const keyRaw = parts.pop();
    const mods = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    for (const m of parts.map((p) => p.toLowerCase())) {
      if (m === "ctrl" || m === "control") mods.ctrlKey = true;
      else if (m === "shift") mods.shiftKey = true;
      else if (m === "alt" || m === "option") mods.altKey = true;
      else if (m === "meta" || m === "cmd" || m === "command" || m === "win" || m === "super") mods.metaKey = true;
    }
    const key = KEY_ALIASES[keyRaw.toLowerCase()] ?? (keyRaw.length === 1 ? keyRaw : keyRaw[0].toUpperCase() + keyRaw.slice(1));
    const code = key.length === 1 ? (/[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /\d/.test(key) ? `Digit${key}` : key === " " ? "Space" : "") : key;
    return { key, code, ...mods };
  }

  const isTextField = (el) => el && ((el.tagName === "INPUT" && !/^(checkbox|radio|button|submit|reset|file|image|range|color)$/.test(el.type)) || el.tagName === "TEXTAREA" || el.isContentEditable);
  const FOCUSABLE = "a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1']),[contenteditable=true]";

  function moveFocus(back) {
    const list = [...document.querySelectorAll(FOCUSABLE)].filter((e) => visible(e));
    const i = list.indexOf(activeEl());
    const next = list[(i + (back ? -1 : 1) + list.length) % list.length];
    next?.focus();
  }

  function pressKey(combo) {
    const k = parseCombo(combo);
    const target = activeEl() ?? document.body;
    const opts = { ...k, bubbles: true, cancelable: true, composed: true, view: window };
    const proceed = target.dispatchEvent(new KeyboardEvent("keydown", opts));
    if (k.key.length === 1 && !k.ctrlKey && !k.metaKey) target.dispatchEvent(new KeyboardEvent("keypress", opts));
    if (proceed) {
      const mod = k.ctrlKey || k.metaKey;
      const field = isTextField(target);
      if (mod && k.key.toLowerCase() === "a") field && target.select ? target.select() : document.execCommand("selectAll");
      else if (mod && ["c", "x", "v", "z", "y"].includes(k.key.toLowerCase())) {
        document.execCommand({ c: "copy", x: "cut", v: "paste", z: "undo", y: "redo" }[k.key.toLowerCase()]);
      } else if (k.key === "Enter") {
        if (target.tagName === "TEXTAREA" || target.isContentEditable) document.execCommand("insertLineBreak");
        else if (target.tagName === "INPUT" && target.form) {
          const submitter = target.form.querySelector("button:not([type]),button[type=submit],input[type=submit]");
          submitter ? submitter.click() : target.form.requestSubmit();
        } else if (target.matches?.("a[href],button,summary,[role=button],[role=link]")) target.click();
      } else if (k.key === "Backspace" && field) document.execCommand("delete");
      else if (k.key === "Delete" && field) document.execCommand("forwardDelete");
      else if (k.key === "Tab") moveFocus(k.shiftKey);
      else if (k.key === " " && !field && target.matches?.("button,[role=button],input[type=checkbox],input[type=radio]")) target.click();
      else if (k.key.length === 1 && field && !mod) document.execCommand("insertText", false, k.key);
      else if (!field && /^(PageDown|PageUp|Home|End|ArrowDown|ArrowUp| )$/.test(k.key)) {
        const se = document.scrollingElement;
        const dy = { PageDown: innerHeight * 0.9, " ": innerHeight * 0.9, PageUp: -innerHeight * 0.9, ArrowDown: 40, ArrowUp: -40, Home: -se.scrollHeight, End: se.scrollHeight }[k.key];
        se.scrollBy({ top: dy, behavior: "instant" });
      }
    }
    target.dispatchEvent(new KeyboardEvent("keyup", opts));
  }

  function typeText(str) {
    const el = activeEl();
    if (el?.tagName === "IFRAME" || el?.tagName === "FRAME") {
      throw new Error("The focused field is inside an iframe, which this extension can't type into yet. Try form_input or javascript on the frame's document if it's same-origin.");
    }
    if (!el || el === document.body || !isTextField(el)) {
      throw new Error("No text field is focused. Click the input first (or use form_input with a ref).");
    }
    if (!document.execCommand("insertText", false, str)) {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, el.value + str);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: str, inputType: "insertText" }));
    }
    return el;
  }

  function scrollableAt(el, vertical) {
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      const ov = vertical ? cs.overflowY : cs.overflowX;
      const can = vertical ? n.scrollHeight > n.clientHeight + 1 : n.scrollWidth > n.clientWidth + 1;
      if (can && /(auto|scroll|overlay)/.test(ov)) return n;
    }
    return document.scrollingElement;
  }

  async function computer({ action, point, ref, to, toRef, text, direction, amount }) {
    let el = null, x, y, toEl = null;
    if (toRef) {
      toEl = elFor(toRef);
      centerOf(toEl); // scrolls it into view, before the start is measured
    }
    if (ref) {
      el = elFor(ref);
      ({ x, y } = centerOf(el));
    } else if (point) {
      [x, y] = point;
      el = elementAt(x, y);
    }
    const needsTarget = ["left_click", "right_click", "double_click", "triple_click", "hover", "scroll_to", "left_click_drag"].includes(action);
    if (needsTarget && !el) throw new Error(ref ? `Could not find ${ref}.` : point ? `Nothing at (${Math.round(x)}, ${Math.round(y)}) — it may be outside the viewport.` : `${action} needs a coordinate or ref.`);
    if (x != null) showCursor(x, y, action !== "hover");
    else pulse();

    switch (action) {
      case "left_click": click(el, x, y, 1); return `Clicked ${describe(el)}.`;
      case "double_click": click(el, x, y, 2); return `Double-clicked ${describe(el)}.`;
      case "triple_click": click(el, x, y, 3); return `Triple-clicked ${describe(el)}.`;
      case "right_click": click(el, x, y, 1, 2); return `Right-clicked ${describe(el)}.`;
      case "hover": hover(el, x, y); return `Hovering over ${describe(el)}.`;
      case "left_click_drag": {
        if (toEl) {
          const r = toEl.getBoundingClientRect();
          to = [r.left + r.width / 2, r.top + r.height / 2];
        }
        if (!to) throw new Error("left_click_drag needs to_coordinate or to_ref.");
        return drag(el, x, y, ...to, toEl);
      }
      case "scroll_to": el.scrollIntoView({ block: "center", behavior: "instant" }); return `Scrolled ${describe(el)} into view.`;
      case "type": {
        if (el) click(el, x, y, 1);
        if (!text) throw new Error("type needs text.");
        const f = typeText(text);
        return `Typed ${text.length} characters into ${describe(f)}.`;
      }
      case "key": {
        if (!text) throw new Error('key needs text, e.g. "Enter" or "ctrl+a".');
        for (const combo of text.trim().split(/\s+/)) pressKey(combo);
        return `Pressed ${text}.`;
      }
      case "scroll": {
        const dir = direction ?? "down";
        const vertical = dir === "up" || dir === "down";
        const target = scrollableAt(el ?? document.body, vertical);
        const px = (amount ?? 3) * 100 * (dir === "up" || dir === "left" ? -1 : 1);
        target.scrollBy({ top: vertical ? px : 0, left: vertical ? 0 : px, behavior: "instant" });
        const se = document.scrollingElement;
        return `Scrolled ${dir}. Page scroll is now ${Math.round(se.scrollTop)}/${Math.round(se.scrollHeight - innerHeight)}px.`;
      }
    }
    throw new Error(`Unknown action ${action}`);
  }

  function formInput(ref, value) {
    const el = elFor(ref);
    pulse();
    el.scrollIntoView({ block: "center", behavior: "instant" });
    if (el.tagName === "SELECT") {
      const want = String(value).toLowerCase();
      const opt = [...el.options].find((o) => o.value.toLowerCase() === want) ?? [...el.options].find((o) => o.textContent.trim().toLowerCase() === want) ?? [...el.options].find((o) => o.textContent.toLowerCase().includes(want));
      if (!opt) throw new Error(`No option "${value}". Options: ${[...el.options].map((o) => o.textContent.trim()).join(", ")}`);
      el.value = opt.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return `Selected "${opt.textContent.trim()}".`;
    }
    if (el.type === "checkbox" || el.type === "radio") {
      const want = value === true || value === "true" || value === "on" || value === 1 || value === "1";
      if (el.checked !== want) el.click();
      return `${describe(el)} is now ${el.checked ? "checked" : "unchecked"}.`;
    }
    if (isTextField(el)) {
      el.focus();
      if (el.select) el.select(); else document.execCommand("selectAll");
      const str = String(value);
      if (!str) document.execCommand("delete");
      else if (!document.execCommand("insertText", false, str)) {
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value").set.call(el, str);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return `Set ${describe(el)} to "${clean(str, 80)}".`;
    }
    if ("value" in el) {
      el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return `Set ${describe(el)}.`;
    }
    throw new Error(`${ref} (${describe(el)}) is not a form field.`);
  }

  function find(query) {
    const q = query.toLowerCase().trim();
    const hits = [];
    for (const el of document.querySelectorAll("body *")) {
      if (SKIP.has(el.tagName.toUpperCase()) || el.id === "claude-for-zen-overlay") continue;
      let role = roleOf(el);
      const interactive = isInteractive(el, role);
      if (!interactive && !(role && STRUCTURAL_ROLES.has(role))) {
        // Plain elements match on their own text (not their descendants').
        const own = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(" ");
        if (!own.toLowerCase().includes(q) || !visible(el)) continue;
        hits.push({ el, role: "text", interactive: false, exact: clean(own).toLowerCase() === q });
        continue;
      }
      const name = nameOf(el, role);
      const hay = `${role} ${name} ${el.getAttribute("placeholder") ?? ""} ${el.id} ${interactive ? "" : clean(el.textContent?.slice(0, 600), 300)}`.toLowerCase();
      if (!hay.includes(q) || !visible(el)) continue;
      hits.push({ el, role, interactive, exact: name.toLowerCase() === q });
    }
    hits.sort((a, b) => (b.exact - a.exact) || (b.interactive - a.interactive));
    // Drop containers whose match is only due to a matching descendant already listed.
    const picked = [];
    for (const h of hits) {
      if (picked.length >= 20) break;
      if (!h.interactive && picked.some((p) => h.el.contains(p.el))) continue;
      picked.push(h);
    }
    if (!picked.length) return `No elements matching "${query}".`;
    return picked.map((h) => line(h.el, h.role ?? "button", 0)).join("\n") + (hits.length > 20 ? `\n(${hits.length - 20} more matches)` : "");
  }

  function pageText(max = 50000) {
    const root = document.querySelector("main, article, [role=main]") ?? document.body;
    let t = (root?.innerText ?? "").replace(/\n{3,}/g, "\n\n").trim();
    if (root !== document.body && t.length < 200) t = document.body.innerText.trim();
    const head = `Title: ${document.title}\nURL: ${location.href}\n\n`;
    return head + (t.length > max ? t.slice(0, max) + "\n…(truncated)" : t);
  }

  // ---------- overlay ----------

  let overlayHost = null, overlay = null, idleTimer = null, hiddenForShot = false;

  function ensureOverlay() {
    if (overlayHost?.isConnected) return overlay;
    overlayHost = document.createElement("div");
    overlayHost.id = "claude-for-zen-overlay";
    overlayHost.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    const root = overlayHost.attachShadow({ mode: "closed" });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .glow { position: fixed; inset: 0; pointer-events: none; opacity: 0; transition: opacity .35s ease;
          box-shadow: inset 0 0 0 2px rgba(217,119,87,.85), inset 0 0 28px 6px rgba(217,119,87,.28); border-radius: 0; }
        .on .glow { opacity: 1; animation: breathe 2.4s ease-in-out infinite; }
        @keyframes breathe { 50% { box-shadow: inset 0 0 0 2px rgba(217,119,87,.6), inset 0 0 40px 10px rgba(217,119,87,.18); } }
        .pill { position: fixed; left: 50%; bottom: 18px; transform: translate(-50%, 12px); opacity: 0; pointer-events: none;
          display: flex; align-items: center; gap: 10px; padding: 7px 7px 7px 12px; border-radius: 999px;
          background: rgba(31,30,29,.92); color: #f5f4ed; border: 1px solid rgba(255,255,255,.08);
          box-shadow: 0 8px 30px rgba(0,0,0,.35); backdrop-filter: blur(12px);
          font: 500 12.5px/1 ui-sans-serif, system-ui, "Segoe UI", sans-serif; letter-spacing: .01em;
          transition: opacity .3s ease, transform .3s cubic-bezier(.2,.8,.2,1); }
        .on .pill { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
        .mark { width: 14px; height: 14px; color: #D97757; animation: spin 6s linear infinite; }
        @keyframes spin { to { transform: rotate(360deg); } }
        button { all: unset; cursor: pointer; padding: 6px 11px; border-radius: 999px; background: rgba(255,255,255,.08);
          color: #f5f4ed; font: 500 12px/1 ui-sans-serif, system-ui, "Segoe UI", sans-serif; transition: background .15s; }
        button:hover { background: #D97757; color: #fff; }
        .cursor { position: fixed; width: 18px; height: 18px; margin: -9px 0 0 -9px; border-radius: 50%; pointer-events: none;
          background: rgba(217,119,87,.95); box-shadow: 0 0 0 3px rgba(255,255,255,.9), 0 2px 10px rgba(0,0,0,.3);
          opacity: 0; transition: left .28s cubic-bezier(.2,.8,.2,1), top .28s cubic-bezier(.2,.8,.2,1), opacity .25s; }
        .on .cursor.shown { opacity: 1; }
        .ripple { position: fixed; width: 44px; height: 44px; margin: -22px 0 0 -22px; border-radius: 50%; pointer-events: none;
          border: 2px solid #D97757; animation: ripple .55s ease-out forwards; }
        @keyframes ripple { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.4); opacity: 0; } }
        .hidden { display: none !important; }
      </style>
      <div class="wrap">
        <div class="glow"></div>
        <div class="cursor"></div>
        <div class="pill">
          <svg class="mark" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 1.5l1.9 6.4 6.4-2.6-4.1 5.5 5.6 3.7-6.7.3.9 6.7L12 16l-4 5.5.9-6.7-6.7-.3 5.6-3.7-4.1-5.5 6.4 2.6z"/></svg>
          <span>Claude is working in this tab</span>
          <button type="button">Stop</button>
        </div>
      </div>`;
    overlay = {
      wrap: root.querySelector(".wrap"),
      cursor: root.querySelector(".cursor"),
      root,
    };
    root.querySelector("button").addEventListener("click", () => {
      browser.runtime.sendMessage({ type: "setPaused", paused: true });
      setOverlay("off");
    });
    (document.body ?? document.documentElement).appendChild(overlayHost);
    return overlay;
  }

  function pulse() {
    if (hiddenForShot) return;
    const o = ensureOverlay();
    o.wrap.classList.add("on");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => setOverlay("off"), 4000);
  }

  function showCursor(x, y, rippleToo) {
    pulse();
    const o = overlay;
    o.cursor.classList.add("shown");
    o.cursor.style.left = `${x}px`;
    o.cursor.style.top = `${y}px`;
    if (rippleToo) {
      const r = document.createElement("div");
      r.className = "ripple";
      r.style.left = `${x}px`;
      r.style.top = `${y}px`;
      o.wrap.appendChild(r);
      setTimeout(() => r.remove(), 600);
    }
  }

  function setOverlay(mode) {
    if (mode === "hide") {
      hiddenForShot = true;
      if (overlayHost) overlayHost.style.visibility = "hidden";
      // Never stay hidden if the matching "show" gets lost.
      setTimeout(() => hiddenForShot && setOverlay("show"), 12000);
    } else if (mode === "show") {
      hiddenForShot = false;
      if (overlayHost) overlayHost.style.visibility = "";
      pulse();
    } else if (mode === "pulse") {
      pulse();
    } else if (mode === "off" && overlay) {
      overlay.wrap.classList.remove("on");
      overlay.cursor.classList.remove("shown");
    }
  }

  // ---------- message handling ----------

  const handlers = {
    overlay: ({ mode }) => {
      setOverlay(mode);
      return { w: innerWidth, h: innerHeight, dpr: devicePixelRatio };
    },
    computer: async (m) => ({ text: await computer(m) }),
    read_page: ({ filter, ref_id, max_chars = 50000 }) => {
      pulse();
      const root = ref_id ? elFor(ref_id) : document.body ?? document.documentElement;
      const { text, truncated } = buildTree(root, filter === "interactive", max_chars);
      const se = document.scrollingElement;
      const head = `Title: ${document.title}\nURL: ${location.href}\nViewport: ${innerWidth}x${innerHeight}, scrolled ${Math.round(se.scrollTop)}/${Math.round(se.scrollHeight - innerHeight)}px\n`;
      return { text: head + "\n" + (text || "(no visible content)") + (truncated ? `\n…(truncated at ${max_chars} chars — use ref_id or filter: "interactive" to narrow)` : "") };
    },
    find: ({ query }) => { pulse(); return { text: find(query) }; },
    form_input: ({ ref, value }) => ({ text: formInput(ref, value) }),
    page_text: ({ max_chars }) => { pulse(); return { text: pageText(max_chars) }; },
    console: ({ onlyErrors, pattern, limit = 100, clear }) => {
      const consoleBuf = window.__zenConsole?.buf;
      if (!consoleBuf) return { notHooked: true };
      let list = consoleBuf.filter((m) => (!onlyErrors || m.level === "error") && (!pattern || m.text.includes(pattern)));
      list = list.slice(-limit);
      if (clear) consoleBuf.length = 0;
      if (!list.length) return { text: "No console messages captured." };
      return { text: list.map((m) => `[${m.level}] ${new Date(m.t).toLocaleTimeString()} ${m.text}`).join("\n") };
    },
  };

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg?.zen || !handlers[msg.cmd]) return;
    return (async () => handlers[msg.cmd](msg))().catch((err) => ({ error: String(err?.message ?? err) }));
  });
})();
