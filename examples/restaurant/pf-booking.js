/* POCKET FORGE STUDIOS — Booking Bit (drop-in booking/reservation widget).
 *
 * ONE LINE TO ADD BOOKINGS TO A CLIENT SITE:
 *   <div data-pf-booking></div>
 *   <script src="/pf-booking.js" data-site="bella-trattoria" defer></script>
 *
 * No dependencies, no build step, no iframe. Renders inside a shadow root so
 * the client's CSS can't break it and it can't break the client's page — but
 * it inherits their font and colours, and reads theme CSS variables from the
 * host page (see THEMING below), so it looks native on any site.
 *
 * BACKENDS (data-backend): "rest" — the shared studio backend at
 * backend/worker (Cloudflare Worker + D1), or anything else implementing
 * backend/SCHEMA.md — and "local" (localStorage) for demos and development.
 * Adapters live at the bottom of this file.
 *
 * THEMING — set any of these on the host page (:root or the mount element):
 *   --pfb-accent  --pfb-accent-text  --pfb-surface  --pfb-text  --pfb-muted
 *   --pfb-border  --pfb-radius       --pfb-font
 * Anything unset is derived from the host's own computed styles, and the
 * accent falls back to a --accent / --primary / --brand variable if the site
 * defines one.
 *
 * TIME: everything is wall-clock local to the business (date "YYYY-MM-DD" +
 * time "HH:MM"). No UTC conversion — a single-location business never wants
 * its 19:00 slot moving when the server's clock lives somewhere else.
 */
(function () {
  "use strict";

  var VERSION = "0.1.0";

  // ---------------------------------------------------------------- defaults
  var DEFAULTS = {
    site: "demo",
    backend: "local",
    endpoint: "",
    title: "Book a slot",
    subtitle: "",
    timezone: "Europe/London",
    slotMinutes: 30,          // spacing between bookable start times
    capacity: 1,              // units available per slot (covers, seats, rooms)
    unitLabel: "",            // "people" / "guests" — empty hides party size
    maxPartySize: 1,
    leadTimeMinutes: 60,      // minimum notice before a slot can be booked
    horizonDays: 60,          // how far ahead the calendar opens
    hours: {                  // per weekday, list of [open, close] windows
      mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: []
    },
    blackoutDates: [],        // ["2026-12-25"]
    fields: { phone: "optional", notes: "optional" },
    confirmText: "You're booked. We've kept your slot — see you then.",
    buttonText: "Confirm booking"
  };

  var DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  var DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var FULL_DAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July",
                "August", "September", "October", "November", "December"];

  // ------------------------------------------------------------ date helpers
  function ymd(d) {
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + "-" + (m < 10 ? "0" + m : m) + "-" + (day < 10 ? "0" + day : day);
  }
  function parseYmd(s) {
    var p = String(s).split("-");
    return new Date(+p[0], +p[1] - 1, +p[2]);
  }
  function addDays(d, n) {
    var c = new Date(d.getTime());
    c.setDate(c.getDate() + n);
    return c;
  }
  function minutesOf(hhmm) {
    var p = String(hhmm).split(":");
    return (+p[0]) * 60 + (+p[1]);
  }
  function hhmm(mins) {
    var h = Math.floor(mins / 60), m = mins % 60;
    return (h < 10 ? "0" + h : h) + ":" + (m < 10 ? "0" + m : m);
  }
  function prettyDate(s) {
    var d = parseYmd(s);
    return DAY_SHORT[d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()].slice(0, 3);
  }
  function nowMinutes() {
    var n = new Date();
    return n.getHours() * 60 + n.getMinutes();
  }

  // -------------------------------------------------------------- availability
  // Pure: given config + a date + the units already taken, what's bookable?
  function slotsForDate(cfg, dateStr, taken) {
    var out = [];
    if (cfg.blackoutDates && cfg.blackoutDates.indexOf(dateStr) !== -1) return out;
    var d = parseYmd(dateStr);
    var today = new Date(); today.setHours(0, 0, 0, 0);
    if (d < today) return out;
    if (d > addDays(today, cfg.horizonDays)) return out;

    var windows = (cfg.hours && cfg.hours[DAY_KEYS[d.getDay()]]) || [];
    var isToday = ymd(d) === ymd(today);
    var earliest = isToday ? nowMinutes() + (cfg.leadTimeMinutes || 0) : -1;

    for (var w = 0; w < windows.length; w++) {
      var open = minutesOf(windows[w][0]);
      var close = minutesOf(windows[w][1]);
      for (var t = open; t < close; t += cfg.slotMinutes) {
        if (t < earliest) continue;
        var time = hhmm(t);
        var used = (taken && taken[time]) || 0;
        var free = Math.max(0, (cfg.capacity || 1) - used);
        if (free > 0) out.push({ time: time, free: free });
      }
    }
    return out;
  }

  // -------------------------------------------------------------------- stats
  // The dashboard's numbers, computed from a list of bookings. The Worker
  // produces the SAME shape in SQL (see backend/worker) — this copy is what
  // makes the local demo dashboard work without a backend, and it's the
  // reference for what each field means.
  function computeStats(rows, today) {
    rows = rows || [];
    today = today || ymd(new Date());
    var live = rows.filter(function (b) { return b.status !== "cancelled"; });
    var covers = live.reduce(function (n, b) { return n + (b.units || 1); }, 0);

    var wd = {}, tm = {}, wk = {}, party = {}, emails = {}, lead = [];
    live.forEach(function (b) {
      var d = parseYmd(b.date);
      var day = d.getDay();
      wd[day] = wd[day] || { bookings: 0, covers: 0 };
      wd[day].bookings++; wd[day].covers += b.units || 1;

      tm[b.time] = tm[b.time] || { bookings: 0, covers: 0 };
      tm[b.time].bookings++; tm[b.time].covers += b.units || 1;

      var monday = ymd(addDays(d, -((day + 6) % 7)));
      wk[monday] = wk[monday] || { bookings: 0, covers: 0 };
      wk[monday].bookings++; wk[monday].covers += b.units || 1;

      var u = b.units || 1;
      party[u] = (party[u] || 0) + 1;

      var key = String(b.email || "").toLowerCase();
      emails[key] = (emails[key] || 0) + 1;

      if (b.created) {
        lead.push((parseYmd(b.date) - parseYmd(b.created.slice(0, 10))) / 86400000);
      }
    });

    var guests = Object.keys(emails).length;
    var repeats = Object.keys(emails).filter(function (e) { return emails[e] > 1; }).length;
    var byWeekday = [1, 2, 3, 4, 5, 6, 0].map(function (d) {
      return {
        day: DAY_SHORT[d],
        bookings: (wd[d] || {}).bookings || 0,
        covers: (wd[d] || {}).covers || 0
      };
    });
    var byTime = Object.keys(tm).sort().map(function (t) {
      return { time: t, bookings: tm[t].bookings, covers: tm[t].covers };
    });
    var busyDay = byWeekday.reduce(pickTop("covers"), null);
    var busyTime = byTime.reduce(pickTop("covers"), null);

    return {
      totals: {
        bookings: live.length,
        covers: covers,
        cancelled: rows.length - live.length,
        cancelRate: rows.length ? Math.round(((rows.length - live.length) / rows.length) * 100) : 0,
        avgParty: live.length ? +(covers / live.length).toFixed(1) : 0,
        avgLeadDays: lead.length ? +(lead.reduce(function (a, b) { return a + b; }, 0) / lead.length).toFixed(1) : 0,
        repeatRate: guests ? Math.round((repeats / guests) * 100) : 0
      },
      busiest: {
        day: busyDay && busyDay.covers ? FULL_DAY[DAY_SHORT.indexOf(busyDay.day)] : null,
        dayCovers: busyDay ? busyDay.covers : 0,
        time: busyTime ? busyTime.time : null,
        timeCovers: busyTime ? busyTime.covers : 0
      },
      byWeekday: byWeekday,
      byTime: byTime,
      byWeek: Object.keys(wk).sort().map(function (w) {
        return { week: w, bookings: wk[w].bookings, covers: wk[w].covers };
      }),
      byParty: Object.keys(party).sort(function (a, b) { return a - b; }).map(function (u) {
        return { units: +u, bookings: party[u] };
      }),
      next: live.filter(function (b) { return b.date >= today; })
        .sort(function (a, b) { return (a.date + a.time) < (b.date + b.time) ? -1 : 1; })
        .slice(0, 5)
        .map(function (b) { return { date: b.date, time: b.time, name: b.name, units: b.units || 1 }; })
    };
  }

  function pickTop(field) {
    return function (best, r) { return !best || r[field] > best[field] ? r : best; };
  }

  // ------------------------------------------------------------------- styles
  var CSS = [
    // A host page can hit its own elements with !important, which beats
    // anything :host says — and inherited properties (text-transform,
    // letter-spacing, line-height…) then flow down into us. So the real reset
    // lives on .card, INSIDE the shadow tree where no host rule can reach.
    ":host{display:block}",
    "*{box-sizing:border-box;font-family:inherit}",
    ".card{all:initial;display:block;box-sizing:border-box;",
    "font-family:var(--pfb-font);color:var(--pfb-text);font-size:15px;line-height:1.45;",
    "text-transform:none;letter-spacing:normal;text-align:left;font-style:normal;font-weight:400;",
    "word-spacing:normal;text-indent:0;-webkit-font-smoothing:antialiased;",
    "background:var(--pfb-surface);border:1px solid var(--pfb-border);",
    "border-radius:var(--pfb-radius);padding:20px;max-width:520px}",
    ".hd{margin:0 0 2px;font-size:19px;font-weight:650;letter-spacing:-.01em}",
    ".sub{margin:0 0 16px;font-size:13.5px;color:var(--pfb-muted)}",
    ".nav{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}",
    ".nav b{font-size:14.5px;font-weight:600}",
    "button{font:inherit;cursor:pointer;border:0;background:none;color:inherit}",
    "button:disabled{cursor:default}",
    ".arrow{width:32px;height:32px;border-radius:9px;border:1px solid var(--pfb-border);",
    "display:flex;align-items:center;justify-content:center;font-size:15px;color:var(--pfb-muted)}",
    ".arrow:hover:not(:disabled){border-color:var(--pfb-accent);color:var(--pfb-text)}",
    ".arrow:disabled{opacity:.3}",
    ".dow{display:grid;grid-template-columns:repeat(7,1fr);gap:4px;margin-bottom:4px}",
    ".dow span{text-align:center;font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--pfb-muted)}",
    ".grid{display:grid;grid-template-columns:repeat(7,1fr);gap:4px}",
    ".day{aspect-ratio:1;border-radius:10px;font-size:14px;display:flex;align-items:center;",
    "justify-content:center;position:relative;border:1px solid transparent}",
    ".day.free{border-color:var(--pfb-border)}",
    ".day.free:hover{border-color:var(--pfb-accent)}",
    ".day.none{color:var(--pfb-muted);opacity:.4}",
    ".day.sel{background:var(--pfb-accent);color:var(--pfb-accent-text);border-color:var(--pfb-accent);font-weight:650}",
    ".day.free:not(.sel)::after{content:'';position:absolute;bottom:5px;width:4px;height:4px;",
    "border-radius:50%;background:var(--pfb-accent);opacity:.75}",
    ".sect{margin-top:18px}",
    ".lbl{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:var(--pfb-muted);margin-bottom:8px}",
    ".slots{display:flex;flex-wrap:wrap;gap:6px}",
    ".slot{padding:8px 13px;border:1px solid var(--pfb-border);border-radius:999px;font-size:13.5px}",
    ".slot:hover{border-color:var(--pfb-accent)}",
    ".slot.sel{background:var(--pfb-accent);color:var(--pfb-accent-text);border-color:var(--pfb-accent);font-weight:600}",
    ".empty{font-size:13.5px;color:var(--pfb-muted);padding:6px 0}",
    ".row{display:flex;gap:10px}.row>*{flex:1;min-width:0}",
    "label{display:block;font-size:12.5px;color:var(--pfb-muted);margin:10px 0 4px}",
    "input,select,textarea{width:100%;padding:9px 11px;border:1px solid var(--pfb-border);",
    "border-radius:10px;background:transparent;color:var(--pfb-text);font-size:14px}",
    "input:focus,select,textarea:focus{outline:2px solid var(--pfb-accent);outline-offset:-1px}",
    "select{outline:none}select:focus{outline:2px solid var(--pfb-accent)}",
    "textarea{resize:vertical;min-height:60px}",
    ".go{width:100%;margin-top:16px;padding:12px;border-radius:12px;background:var(--pfb-accent);",
    "color:var(--pfb-accent-text);font-weight:650;font-size:15px}",
    ".go:disabled{opacity:.45}",
    ".err{margin-top:10px;font-size:13px;color:#c0392b}",
    ".ok{text-align:center;padding:8px 0}",
    ".ok .tick{width:46px;height:46px;border-radius:50%;background:var(--pfb-accent);",
    "color:var(--pfb-accent-text);display:flex;align-items:center;justify-content:center;",
    "font-size:24px;margin:0 auto 12px}",
    ".ok h3{margin:0 0 6px;font-size:17px}",
    ".ok p{margin:0 0 4px;font-size:14px;color:var(--pfb-muted)}",
    ".ok .ref{margin-top:10px;font-size:12.5px;color:var(--pfb-muted)}",
    ".ok .ref code{font-family:ui-monospace,Menlo,Consolas,monospace;color:var(--pfb-text)}",
    ".again{margin-top:14px;font-size:13.5px;color:var(--pfb-accent);text-decoration:underline}",
    ".foot{margin-top:14px;font-size:10.5px;letter-spacing:.04em;text-align:center;",
    "color:var(--pfb-muted);opacity:.65}"
  ].join("");

  // Relative brightness of a CSS colour, 0–1. Handles the two forms that
  // actually turn up: computed rgb()/rgba() and hand-written hex. Anything
  // else (a var chain, a named colour, oklch) returns null and we don't guess.
  function luma(colour) {
    var c = String(colour || "").trim(), r, g, b;
    var m = c.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
    if (m) { r = +m[1]; g = +m[2]; b = +m[3]; }
    else if (/^#[0-9a-f]{3}$/i.test(c)) {
      r = parseInt(c[1] + c[1], 16); g = parseInt(c[2] + c[2], 16); b = parseInt(c[3] + c[3], 16);
    } else if (/^#[0-9a-f]{6}$/i.test(c)) {
      r = parseInt(c.slice(1, 3), 16); g = parseInt(c.slice(3, 5), 16); b = parseInt(c.slice(5, 7), 16);
    } else return null;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }

  // Derive theme defaults from the host page so we look native without config.
  function themeVars(host) {
    var cs = getComputedStyle(host);
    var read = function (name) { return (cs.getPropertyValue(name) || "").trim(); };
    var pick = function (mine, others, fallback) {
      var v = read(mine);
      if (v) return v;
      for (var i = 0; i < others.length; i++) { var o = read(others[i]); if (o) return o; }
      return fallback;
    };
    // Nearest painted background behind the mount point.
    var bg = "";
    for (var n = host; n && n.nodeType === 1 && !bg; n = n.parentElement) {
      var c = getComputedStyle(n).backgroundColor;
      if (c && c !== "transparent" && c.indexOf("rgba(0, 0, 0, 0)") === -1) bg = c;
    }
    var surface = pick("--pfb-surface", [], bg || "#fff");
    var text = pick("--pfb-text", [], cs.color || "#1a1a1a");

    // Inheriting the host's text colour is the feature — until the widget sits
    // in a DARK section on a light card (a booking panel on a black band, say),
    // where cream-on-white is invisible. If the two are too close in
    // brightness, ignore the inherited colour and pick one that can be read.
    var ls = luma(surface), lt = luma(text);
    if (ls !== null && lt !== null && Math.abs(ls - lt) < 0.35) {
      text = ls > 0.5 ? "#1f1d1b" : "#f4f1ec";
    }

    return {
      "--pfb-font": pick("--pfb-font", [], cs.fontFamily || "system-ui, sans-serif"),
      "--pfb-text": text,
      "--pfb-muted": pick("--pfb-muted", [], "color-mix(in srgb, " + text + " 58%, transparent)"),
      "--pfb-surface": surface,
      "--pfb-border": pick("--pfb-border", [], "color-mix(in srgb, " + text + " 18%, transparent)"),
      "--pfb-accent": pick("--pfb-accent", ["--accent", "--primary", "--brand", "--color-primary"], "#1f6feb"),
      "--pfb-accent-text": pick("--pfb-accent-text", [], "#fff"),
      "--pfb-radius": pick("--pfb-radius", [], "14px")
    };
  }

  // -------------------------------------------------------------- the widget
  function Widget(host, cfg, adapter) {
    this.host = host;
    this.cfg = cfg;
    this.adapter = adapter;
    this.cursor = new Date(); this.cursor.setDate(1);
    this.date = null;
    this.time = null;
    this.taken = {};          // { "YYYY-MM-DD": { "18:00": units } }
    this.loaded = {};         // months already fetched
    this.done = null;
    this.busy = false;
    this.error = "";

    this.root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
    var style = document.createElement("style");
    style.textContent = CSS;
    this.root.appendChild(style);
    this.wrap = document.createElement("div");
    this.wrap.className = "card";
    this.root.appendChild(this.wrap);

    var vars = themeVars(host);
    for (var k in vars) if (vars.hasOwnProperty(k)) host.style.setProperty(k, vars[k]);

    this.render();
    this.loadMonth(this.cursor);
  }

  Widget.prototype.loadMonth = function (cursor) {
    var key = cursor.getFullYear() + "-" + cursor.getMonth();
    if (this.loaded[key]) return;
    this.loaded[key] = true;
    var from = ymd(new Date(cursor.getFullYear(), cursor.getMonth(), 1));
    var to = ymd(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0));
    var self = this;
    this.adapter.getAvailability(this.cfg.site, from, to).then(function (map) {
      for (var d in map) if (map.hasOwnProperty(d)) self.taken[d] = map[d];
      self.render();
    }).catch(function () { /* soft-fail: show slots, submit re-checks */ });
  };

  Widget.prototype.daySlots = function (dateStr) {
    return slotsForDate(this.cfg, dateStr, this.taken[dateStr]);
  };

  Widget.prototype.render = function () {
    var self = this, c = this.cfg;
    this.wrap.innerHTML = "";

    if (this.done) return this.renderDone();

    this.wrap.appendChild(el("h2", "hd", c.title));
    if (c.subtitle) this.wrap.appendChild(el("p", "sub", c.subtitle));

    // --- month nav
    var nav = el("div", "nav");
    var today = new Date(); today.setDate(1); today.setHours(0, 0, 0, 0);
    var back = el("button", "arrow", "‹");
    back.disabled = this.cursor <= today;
    back.onclick = function () { self.step(-1); };
    var fwd = el("button", "arrow", "›");
    var lastMonth = addDays(new Date(), c.horizonDays);
    fwd.disabled = this.cursor.getFullYear() * 12 + this.cursor.getMonth() >=
                   lastMonth.getFullYear() * 12 + lastMonth.getMonth();
    fwd.onclick = function () { self.step(1); };
    nav.appendChild(back);
    nav.appendChild(el("b", "", MONTHS[this.cursor.getMonth()] + " " + this.cursor.getFullYear()));
    nav.appendChild(fwd);
    this.wrap.appendChild(nav);

    // --- weekday header (Mon-first)
    var dow = el("div", "dow");
    ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].forEach(function (d) {
      dow.appendChild(el("span", "", d));
    });
    this.wrap.appendChild(dow);

    // --- day grid
    var grid = el("div", "grid");
    var first = new Date(this.cursor.getFullYear(), this.cursor.getMonth(), 1);
    var lead = (first.getDay() + 6) % 7;              // Monday-first offset
    for (var i = 0; i < lead; i++) grid.appendChild(el("div", ""));
    var days = new Date(this.cursor.getFullYear(), this.cursor.getMonth() + 1, 0).getDate();
    for (var day = 1; day <= days; day++) {
      (function (day) {
        var ds = ymd(new Date(self.cursor.getFullYear(), self.cursor.getMonth(), day));
        var free = self.daySlots(ds).length > 0;
        var b = el("button", "day " + (free ? "free" : "none") + (self.date === ds ? " sel" : ""), String(day));
        b.disabled = !free;
        b.setAttribute("aria-label", ds);
        b.onclick = function () { self.date = ds; self.time = null; self.error = ""; self.render(); };
        grid.appendChild(b);
      })(day);
    }
    this.wrap.appendChild(grid);

    // --- slots for the chosen day
    if (this.date) {
      var sec = el("div", "sect");
      sec.appendChild(el("div", "lbl", prettyDate(this.date)));
      var list = this.daySlots(this.date);
      if (!list.length) {
        sec.appendChild(el("div", "empty", "No times left on this day."));
      } else {
        var chips = el("div", "slots");
        list.forEach(function (s) {
          var b = el("button", "slot" + (self.time === s.time ? " sel" : ""), s.time);
          b.onclick = function () { self.time = s.time; self.error = ""; self.render(); };
          chips.appendChild(b);
        });
        sec.appendChild(chips);
      }
      this.wrap.appendChild(sec);
    }

    // --- details form
    if (this.date && this.time) this.wrap.appendChild(this.form());

    this.wrap.appendChild(el("div", "foot", "BOOKINGS BY POCKET FORGE STUDIOS"));
  };

  Widget.prototype.form = function () {
    var self = this, c = this.cfg;
    var sec = el("div", "sect");
    sec.appendChild(el("div", "lbl", "Your details"));

    var free = 1;
    this.daySlots(this.date).forEach(function (s) { if (s.time === self.time) free = s.free; });

    var name = field("Name", "text", "name");
    var email = field("Email", "email", "email");
    sec.appendChild(name.wrap);
    sec.appendChild(email.wrap);

    var phone = null, party = null, notes = null;
    if (c.fields && c.fields.phone && c.fields.phone !== "off") {
      phone = field("Phone" + (c.fields.phone === "optional" ? " (optional)" : ""), "tel", "phone");
      sec.appendChild(phone.wrap);
    }
    if (c.unitLabel && c.maxPartySize > 1) {
      var pw = el("div", "");
      pw.appendChild(el("label", "", "How many " + c.unitLabel + "?"));
      party = document.createElement("select");
      var max = Math.min(c.maxPartySize, free);
      for (var i = 1; i <= max; i++) {
        var o = document.createElement("option");
        o.value = String(i); o.textContent = String(i);
        party.appendChild(o);
      }
      pw.appendChild(party);
      sec.appendChild(pw);
    }
    if (c.fields && c.fields.notes && c.fields.notes !== "off") {
      notes = field("Anything we should know? (optional)", "textarea", "notes");
      sec.appendChild(notes.wrap);
    }

    var go = el("button", "go", this.busy ? "Booking…" : c.buttonText);
    go.disabled = this.busy;
    go.onclick = function () {
      var booking = {
        site: c.site,
        date: self.date,
        time: self.time,
        units: party ? +party.value : 1,
        name: name.input.value.trim(),
        email: email.input.value.trim(),
        phone: phone ? phone.input.value.trim() : "",
        notes: notes ? notes.input.value.trim() : "",
        timezone: c.timezone
      };
      if (!booking.name) return self.fail("Please add your name.");
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(booking.email)) return self.fail("That email doesn't look right.");
      if (c.fields && c.fields.phone === "required" && !booking.phone) return self.fail("Please add a phone number.");
      self.busy = true; self.error = ""; self.render();
      self.adapter.createBooking(c.site, booking, c).then(function (res) {
        self.busy = false;
        if (res && res.ok) {
          self.done = { ref: res.ref, booking: booking };
          // keep local availability honest without another round-trip
          var d = self.taken[booking.date] || (self.taken[booking.date] = {});
          d[booking.time] = (d[booking.time] || 0) + booking.units;
          self.render();
        } else {
          self.taken[booking.date] = (res && res.taken) || self.taken[booking.date];
          self.fail((res && res.error) || "That slot just went. Please pick another time.");
          self.time = null;
        }
      }).catch(function () {
        self.busy = false;
        self.fail("Couldn't reach the booking service. Please try again.");
      });
      self.render();
    };
    sec.appendChild(go);
    if (this.error) sec.appendChild(el("div", "err", this.error));
    return sec;
  };

  Widget.prototype.fail = function (msg) { this.error = msg; this.busy = false; this.render(); };

  Widget.prototype.step = function (n) {
    this.cursor = new Date(this.cursor.getFullYear(), this.cursor.getMonth() + n, 1);
    this.date = null; this.time = null;
    this.render();
    this.loadMonth(this.cursor);
  };

  Widget.prototype.renderDone = function () {
    var self = this, b = this.done.booking;
    var ok = el("div", "ok");
    ok.appendChild(el("div", "tick", "✓"));
    ok.appendChild(el("h3", "", prettyDate(b.date) + " at " + b.time));
    ok.appendChild(el("p", "", this.cfg.confirmText));
    if (this.done.ref) {
      var r = el("div", "ref");
      r.innerHTML = "Reference <code>" + esc(this.done.ref) + "</code>";
      ok.appendChild(r);
    }
    var again = el("button", "again", "Book another");
    again.onclick = function () {
      self.done = null; self.date = null; self.time = null; self.render();
    };
    ok.appendChild(again);
    this.wrap.appendChild(ok);
    this.wrap.appendChild(el("div", "foot", "BOOKINGS BY POCKET FORGE STUDIOS"));
  };

  // ------------------------------------------------------------- dom helpers
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function field(label, type, name) {
    var wrap = el("div", "");
    wrap.appendChild(el("label", "", label));
    var input = document.createElement(type === "textarea" ? "textarea" : "input");
    if (type !== "textarea") input.type = type;
    input.name = name;
    input.autocomplete = name === "name" ? "name" : name === "email" ? "email" : name === "phone" ? "tel" : "off";
    wrap.appendChild(input);
    return { wrap: wrap, input: input };
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  function ref() {
    var s = "", A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    for (var i = 0; i < 6; i++) s += A[Math.floor(Math.random() * A.length)];
    return s;
  }

  // ================================================================ ADAPTERS
  // Every adapter implements: getAvailability(site, from, to) -> {date:{time:units}}
  //                           createBooking(site, booking) -> {ok, ref} | {ok:false, error, taken}
  //                           listBookings(site, from, to, key) -> [booking]
  //                           cancelBooking(site, id, key) -> {ok}

  // --- local: localStorage. Demos and development only — one browser, and it
  //     cannot stop two devices taking the same slot. Never ship it to a client.
  function LocalAdapter() {}
  LocalAdapter.prototype._key = function (site) { return "pfb_bookings_" + site; };
  LocalAdapter.prototype._all = function (site) {
    try { return JSON.parse(localStorage.getItem(this._key(site)) || "[]"); }
    catch (e) { return []; }
  };
  LocalAdapter.prototype._save = function (site, rows) {
    try { localStorage.setItem(this._key(site), JSON.stringify(rows)); } catch (e) {}
  };
  LocalAdapter.prototype.getAvailability = function (site, from, to) {
    var map = {};
    this._all(site).forEach(function (b) {
      if (b.status === "cancelled" || b.date < from || b.date > to) return;
      (map[b.date] = map[b.date] || {})[b.time] = (map[b.date][b.time] || 0) + (b.units || 1);
    });
    return Promise.resolve(map);
  };
  LocalAdapter.prototype.createBooking = function (site, booking, cfg) {
    var rows = this._all(site);
    var used = 0;
    rows.forEach(function (b) {
      if (b.status !== "cancelled" && b.date === booking.date && b.time === booking.time) used += (b.units || 1);
    });
    var cap = (cfg && cfg.capacity) || (window.PFBooking._cfg[site] && window.PFBooking._cfg[site].capacity) || 1;
    if (used + (booking.units || 1) > cap) {
      var taken = {}; taken[booking.time] = used;
      return Promise.resolve({ ok: false, error: "That slot just filled up.", taken: taken });
    }
    booking.id = "b_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    booking.ref = ref();
    booking.created = new Date().toISOString();
    booking.status = "confirmed";
    rows.push(booking);
    this._save(site, rows);
    return Promise.resolve({ ok: true, ref: booking.ref, booking: booking });
  };
  LocalAdapter.prototype.listBookings = function (site, from, to) {
    return Promise.resolve(this._all(site).filter(function (b) {
      return (!from || b.date >= from) && (!to || b.date <= to);
    }).sort(function (a, b) {
      return (a.date + a.time) < (b.date + b.time) ? -1 : 1;
    }));
  };
  // No password on a demo store — there's nothing in it worth a lock, and
  // pretending otherwise would teach a client the wrong thing about security.
  LocalAdapter.prototype.login = function (site) {
    return Promise.resolve({ ok: true, token: "local", site: site, demo: true });
  };
  LocalAdapter.prototype.getStats = function (site, from, to) {
    var rows = this._all(site).filter(function (b) {
      return (!from || b.date >= from) && (!to || b.date <= to);
    });
    return Promise.resolve(computeStats(rows));
  };
  LocalAdapter.prototype.cancelBooking = function (site, id) {
    var rows = this._all(site);
    rows.forEach(function (b) { if (b.id === id) b.status = "cancelled"; });
    this._save(site, rows);
    return Promise.resolve({ ok: true });
  };

  // --- rest: any server implementing backend/SCHEMA.md. The server is the
  //     authority on capacity — the widget's own check is only a courtesy.
  function RestAdapter(endpoint) { this.base = String(endpoint || "").replace(/\/$/, ""); }
  RestAdapter.prototype._get = function (path, key) {
    var h = key ? { Authorization: "Bearer " + key } : {};
    return fetch(this.base + path, { headers: h }).then(function (r) {
      return r.ok ? r.json() : Promise.reject(new Error("http " + r.status));
    });
  };
  RestAdapter.prototype.getConfig = function (site) {
    return this._get("/config?site=" + encodeURIComponent(site));
  };
  RestAdapter.prototype.getAvailability = function (site, from, to) {
    return this._get("/availability?site=" + encodeURIComponent(site) + "&from=" + from + "&to=" + to)
      .then(function (j) { return (j && j.taken) || j || {}; });
  };
  RestAdapter.prototype.createBooking = function (site, booking) {
    return fetch(this.base + "/bookings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(booking)
    }).then(function (r) { return r.json(); })
      .then(function (j) { return j && j.ok === false ? j : { ok: true, ref: j.ref, booking: j.booking }; });
  };
  // Exchange the owner's password for a 12-hour session token, so the password
  // itself never lives in a URL, a bookmark or localStorage.
  RestAdapter.prototype.login = function (site, key) {
    return fetch(this.base + "/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ site: site, key: key })
    }).then(function (r) { return r.json(); });
  };
  RestAdapter.prototype.getStats = function (site, from, to, key) {
    return this._get("/stats?site=" + encodeURIComponent(site) +
                     "&from=" + (from || "") + "&to=" + (to || ""), key);
  };
  RestAdapter.prototype.listBookings = function (site, from, to, key) {
    return this._get("/bookings?site=" + encodeURIComponent(site) + "&from=" + (from || "") + "&to=" + (to || ""), key)
      .then(function (j) { return (j && j.bookings) || []; });
  };
  RestAdapter.prototype.cancelBooking = function (site, id, key) {
    // site travels on the query string: the server scopes the key to one
    // tenant, so one client's admin key can never cancel another's booking.
    return fetch(this.base + "/bookings/" + encodeURIComponent(id) + "/cancel" +
                 "?site=" + encodeURIComponent(site), {
      method: "POST", headers: { Authorization: "Bearer " + (key || "") }
    }).then(function (r) { return r.json(); });
  };

  function makeAdapter(cfg) {
    if (cfg.backend === "rest") return new RestAdapter(cfg.endpoint);
    return new LocalAdapter();
  }

  // ==================================================================== boot
  function readConfig(mount, tag) {
    var cfg = {};
    for (var k in DEFAULTS) if (DEFAULTS.hasOwnProperty(k)) cfg[k] = DEFAULTS[k];

    // 1. script tag data-* (site-wide)
    [tag, mount].forEach(function (src) {
      if (!src || !src.attributes) return;
      for (var i = 0; i < src.attributes.length; i++) {
        var a = src.attributes[i];
        if (a.name.indexOf("data-") !== 0) continue;
        var key = a.name.slice(5).replace(/-([a-z])/g, function (m, c) { return c.toUpperCase(); });
        if (key === "pfBooking") continue;
        if (DEFAULTS.hasOwnProperty(key)) {
          cfg[key] = typeof DEFAULTS[key] === "number" ? +a.value : a.value;
        } else {
          cfg[key] = a.value;
        }
      }
    });
    // 2. inline JSON config (per mount) wins
    var json = mount.querySelector('script[type="application/json"]');
    if (json) {
      try {
        var o = JSON.parse(json.textContent);
        for (var j in o) if (o.hasOwnProperty(j)) cfg[j] = o[j];
      } catch (e) { console.warn("[pf-booking] bad JSON config", e); }
    }
    return cfg;
  }

  var API = {
    version: VERSION,
    _cfg: {},
    _widgets: [],
    slotsForDate: slotsForDate,          // exported so backends can reuse the rules
    computeStats: computeStats,          // the dashboard's maths, same shape as /stats
    adapters: { local: LocalAdapter, rest: RestAdapter },
    makeAdapter: makeAdapter,
    mount: function (mount, override) {
      var cfg = readConfig(mount, document.currentScript || API._tag);
      if (override) for (var k in override) if (override.hasOwnProperty(k)) cfg[k] = override[k];
      API._cfg[cfg.site] = cfg;
      var adapter = makeAdapter(cfg);
      var w;
      var start = function (extra) {
        if (extra) for (var k in extra) if (extra.hasOwnProperty(k) && cfg[k] === DEFAULTS[k]) cfg[k] = extra[k];
        w = new Widget(mount, cfg, adapter);
        API._widgets.push(w);
      };
      if (adapter.getConfig) {
        adapter.getConfig(cfg.site).then(start).catch(function () { start(null); });
      } else start(null);
      return { config: cfg };
    },
    boot: function () {
      var tag = document.currentScript;
      API._tag = tag;
      var mounts = document.querySelectorAll("[data-pf-booking]");
      for (var i = 0; i < mounts.length; i++) {
        if (mounts[i].__pfb) continue;
        mounts[i].__pfb = true;
        API.mount(mounts[i]);
      }
    }
  };
  window.PFBooking = API;
  API._tag = document.currentScript;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", API.boot);
  } else {
    API.boot();
  }
})();
