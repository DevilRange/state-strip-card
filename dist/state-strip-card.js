/*
 * state-strip-card: the recent states of one entity as a single bar, with the
 * total time it was active. Meant for pages that are never reloaded: it re-reads
 * on a timer, on every wake-up event and on hass updates.
 * Options and examples: https://github.com/DevilRange/state-strip-card
 */
(() => {
const VERSION = "1.0.0";
const TICK_MS = 15000; // redraw cadence; history reads are gated by `refresh`
const FETCH_TIMEOUT_MS = 20000;
const HIDDEN_REFRESH_MS = 300000;
const CHANGE_REFRESH_MS = 30000; // a state change confirms against the recorder at most this often
const MAX_BACKOFF_MS = 300000;
const MAX_HOURS = 720;
const HOUR = 3600000;
const NA_STATES = ["unavailable", "unknown", ""];
const HA_COLORS = new Set(
  "primary accent red pink purple deep-purple indigo blue light-blue cyan teal green light-green lime yellow amber orange deep-orange brown light-grey grey dark-grey blue-grey black white disabled".split(
    " "
  )
);
// With `color_by: state` and no `active_states`, everything except these and ALERT counts as active.
const RESTING = new Set(
  "off idle standby docked not_home closed disarmed locked below_horizon paused stopped none ok clear".split(" ")
);
const ALERT = new Set("error problem triggered jammed fault".split(" "));
// readable on dark and light themes; no red, that's for errors
const PALETTE = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef"];
const FIXED_SLOT = { cooling: 0, heating: 1, drying: 3 };
const ALERT_COLOR = "#eb6263";
const REST_COLOR = "rgba(127, 127, 127, 0.32)";
const OTHER_COLOR = "rgba(127, 127, 127, 0.7)";
const LEGEND_MAX = 6;
const DEFAULTS = {
  hours: 12,
  refresh: 60,
  active_states: ["on", "heating", "cooling", "open", "home", "playing", "running", "active"],
  layout: "full",
  bar_height: 18,
};

/* ---------- helpers ---------- */

// history rows -> sorted [{t, s}], repeats dropped
function normalizeHistory(rows) {
  const pts = [];
  for (const r of rows || []) {
    if (!r) continue;
    const sec = r.lc ?? r.lu;
    const t =
      typeof sec === "number"
        ? sec * 1000
        : Date.parse(r.last_changed || r.last_updated || "");
    const s = r.s ?? r.state;
    if (!Number.isFinite(t) || s === undefined || s === null) continue;
    pts.push({ t, s: String(s) });
  }
  pts.sort((a, b) => a.t - b.t);
  const out = [];
  for (const p of pts) {
    if (out.length && out[out.length - 1].s === p.s) continue;
    out.push(p);
  }
  return out;
}

// put the live state on top of what the recorder returned
function withLive(points, live) {
  if (!live || live.s === undefined) return points;
  const last = points[points.length - 1];
  if (!last) return [{ t: live.t, s: live.s }];
  if (last.s === live.s) return points;
  // hass is newer than the recorder; with clock skew, put it right after the last row
  return points.concat([{ t: Math.max(live.t, last.t + 1), s: live.s }]);
}

// points -> [{s, from, to}] clipped to the window
function buildSegments(points, start, end) {
  const segs = [];
  for (let i = 0; i < points.length; i++) {
    const from = Math.max(points[i].t, start);
    const to = Math.min(i + 1 < points.length ? points[i + 1].t : end, end);
    if (to <= from) continue;
    const prev = segs[segs.length - 1];
    if (prev && prev.s === points[i].s && prev.to === from) prev.to = to;
    else segs.push({ s: points[i].s, from, to });
  }
  return segs;
}

// What is worth drawing at this width: neighbours that look the same become one
// block, and anything thinner than a pixel is folded into one block per pixel.
// A mixed block is drawn fainter the less of it was active (`a`).
function compactSegments(segs, start, end, widthPx, keyOf, isActive) {
  const pxMs = (end - start) / Math.max(1, widthPx);
  const out = [];
  let bucket = null;
  const push = (from, to, s, key, a = 1) => {
    if (a < 1) key += `|${a}`;
    const last = out[out.length - 1];
    if (last && last.key === key && last.to === from) last.to = to;
    else out.push(a < 1 ? { from, to, s, key, a } : { from, to, s, key });
  };
  const flush = () => {
    if (!bucket) return;
    const rep = bucket.active || bucket.best;
    const share = bucket.activeDur / (bucket.to - bucket.from);
    const a = !bucket.active || share >= 0.75 ? 1 : share >= 0.4 ? 0.75 : share >= 0.15 ? 0.5 : 0.3;
    push(bucket.from, bucket.to, rep.s, keyOf(rep), a);
    bucket = null;
  };
  for (const g of segs) {
    const dur = g.to - g.from;
    if (dur >= pxMs) {
      flush();
      push(g.from, g.to, g.s, keyOf(g));
      continue;
    }
    if (!bucket)
      bucket = { from: g.from, to: g.to, best: g, bestDur: dur, active: null, activeDur: 0, per: new Map(), top: 0 };
    else {
      bucket.to = g.to;
      if (dur > bucket.bestDur) {
        bucket.best = g;
        bucket.bestDur = dur;
      }
    }
    if (isActive(g)) {
      // the active state with the most time stands for the block
      bucket.activeDur += dur;
      const d = (bucket.per.get(g.s) || 0) + dur;
      bucket.per.set(g.s, d);
      if (d > bucket.top) {
        bucket.top = d;
        bucket.active = g;
      }
    }
    if (bucket.to - bucket.from >= pxMs) flush();
  }
  flush();
  return out;
}

// `active` is a list of states or a function
function isIn(active, state) {
  return typeof active === "function" ? active(state) : active.includes(state);
}

// Colours for `color_by: state`. The slot comes from the state's name. When two
// names land on the same slot the later one moves on, so a colour can change
// when a new state shows up. Resting states are grey, alerts red.
function autoColors(states) {
  const out = Object.create(null);
  const taken = new Array(PALETTE.length).fill(false);
  const rest = [];
  for (const s of [...new Set(states)].sort()) {
    if (NA_STATES.includes(s)) continue;
    const low = s.toLowerCase();
    if (RESTING.has(low)) out[s] = REST_COLOR;
    else if (ALERT.has(low)) out[s] = ALERT_COLOR;
    else if (FIXED_SLOT.hasOwnProperty(low)) {
      out[s] = PALETTE[FIXED_SLOT[low]];
      taken[FIXED_SLOT[low]] = true;
    } else rest.push(s);
  }
  for (const s of rest) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    let slot = -1;
    for (let i = 0; i < PALETTE.length && slot < 0; i++) {
      const k = (h + i) % PALETTE.length;
      if (!taken[k]) slot = k;
    }
    if (slot < 0) out[s] = OTHER_COLOR;
    else {
      out[s] = PALETTE[slot];
      taken[slot] = true;
    }
  }
  return out;
}

function perState(segs) {
  const m = new Map();
  for (const g of segs) {
    if (NA_STATES.includes(g.s)) continue;
    m.set(g.s, (m.get(g.s) || 0) + g.to - g.from);
  }
  return [...m].map(([s, ms]) => ({ s, ms })).sort((a, b) => b.ms - a.ms);
}

function summarize(segs, activeStates) {
  let total = 0;
  let runs = 0;
  let lastRun = null;
  let prevActive = false;
  for (const g of segs) {
    const active = isIn(activeStates, g.s);
    if (active) {
      total += g.to - g.from;
      if (prevActive && lastRun && lastRun.to === g.from) lastRun.to = g.to;
      else {
        runs++;
        lastRun = { s: g.s, from: g.from, to: g.to };
      }
    }
    prevActive = active;
  }
  return { total, runs, lastRun };
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s === 0 ? "0m" : `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

function fmtWindow(hours) {
  return hours >= 48 && hours % 24 === 0 ? `${hours / 24} d` : `${hours} h`;
}

// Ticks on round local times. `local(ms)` gives {hour, minute, day} in the display
// zone, so 30 and 45 minute zones get ticks on their own full hours. More than a
// day apart, the ticks are day starts: every 1, 2, 3, 7 or 14 days.
function pickTicks(start, end, widthPx, local) {
  const spanH = (end - start) / HOUR;
  const maxLabels = Math.max(1, Math.floor(widthPx / 46));
  const steps = [1, 2, 3, 4, 6, 12, 24, 48, 72, 168, 336];
  const step = steps.find((st) => spanH / st <= maxLabels) || steps[steps.length - 1];
  const ticks = [];
  let t = Math.ceil(start / 60000) * 60000;
  let l = local(t);
  if (l.minute) t += (60 - l.minute) * 60000;
  let prevDay = local(t - HOUR).day;
  for (let guard = 0; t <= end && guard < MAX_HOURS + 48; t += HOUR, guard++) {
    l = local(t);
    if (l.minute) {
      // the zone's offset changed by a part-hour; snap forward to the full hour
      t += (60 - l.minute) * 60000;
      if (t > end) break;
      l = local(t);
    }
    // first full hour of a local day (not always 00:00, some zones change clocks at midnight)
    const dayStart = l.day !== prevDay;
    prevDay = l.day;
    if (step < 24) {
      if (l.hour % step === 0 || dayStart) ticks.push({ t, date: dayStart && spanH > 24 });
    } else if (dayStart && l.day % (step / 24) === 0) {
      ticks.push({ t, date: true });
    }
  }
  return { step, ticks };
}

function kindOf(state, activeStates) {
  if (isIn(activeStates, state)) return "on";
  if (NA_STATES.includes(state)) return "na";
  if (state === "off") return "off";
  return "idle";
}

// config colour -> CSS; HA colour names become the theme's variable
function cssColor(v) {
  if (typeof v !== "string" || !v.trim()) return null;
  const c = v.trim();
  return HA_COLORS.has(c) ? `var(--${c}-color)` : c;
}

// pause before the next automatic read
function backoffMs(fails) {
  return fails > 0 ? Math.min(TICK_MS * 2 ** (fails - 1), MAX_BACKOFF_MS) : 0;
}

// unquoted on/off in YAML arrive as true/false
function yamlState(v) {
  return v === true || v === "true" ? "on" : v === false || v === "false" ? "off" : String(v);
}

/* ---------- the card ---------- */

const STYLE = `
  :host { display: block; height: 100%; }
  ha-card {
    --ssc-active: var(--ssc-active-color, #FF9800);
    --ssc-inactive: var(--ssc-inactive-color, #4B9EFF);
    height: 100%; box-sizing: border-box; padding: 12px 16px 8px;
    display: flex; flex-direction: column; justify-content: space-between; gap: 8px;
    overflow: visible;
  }
  ha-card.slim { padding: 0 14px; justify-content: center; gap: 0; min-height: 50px; }
  .legend { display: flex; flex-wrap: wrap; gap: 2px 12px; font-size: 11px; line-height: 16px;
    color: var(--secondary-text-color); max-height: 34px; overflow: hidden; }
  .slim .legend { margin: 2px 0 6px; }
  .li { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; min-width: 0; max-width: 100%; }
  .li span { overflow: hidden; text-overflow: ellipsis; }
  .li b, .dot { flex: none; }
  .li b { font-weight: 500; color: var(--primary-text-color); font-variant-numeric: tabular-nums; }
  .dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: rgba(127, 127, 127, .5); }
  .dot.on { background: var(--ssc-active); }
  .dot.idle { background: var(--ssc-inactive); opacity: .6; }
  .row { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
  .chart { flex: 1; min-width: 0; }
  .side {
    flex: none; height: var(--ssc-bar-h, 18px); line-height: var(--ssc-bar-h, 18px);
    font-size: 12px; font-weight: 500; color: var(--primary-text-color);
    font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer;
  }
  .side.warn { color: var(--warning-color, #ffa600); }
  .head { display: flex; align-items: center; gap: 12px; min-width: 0; cursor: pointer; }
  .icon {
    flex: none; width: 36px; height: 36px; border-radius: 50%;
    display: grid; place-items: center; --mdc-icon-size: 20px;
    color: var(--ssc-inactive);
    background: rgba(127, 127, 127, .18);
    background: color-mix(in srgb, var(--ssc-inactive) 18%, transparent);
    transition: color .4s, background-color .4s;
  }
  .icon.on {
    color: var(--ssc-active);
    background: rgba(127, 127, 127, .22);
    background: color-mix(in srgb, var(--ssc-active) 22%, transparent);
    animation: ssc-pulse 2.4s ease-in-out infinite;
  }
  .icon.na { color: var(--secondary-text-color); background: rgba(127, 127, 127, .15); }
  @keyframes ssc-pulse {
    0%, 100% { box-shadow: 0 0 0 0 rgba(127, 127, 127, .4); box-shadow: 0 0 0 0 color-mix(in srgb, var(--ssc-active) 45%, transparent); }
    50% { box-shadow: 0 0 0 6px transparent; }
  }
  @media (prefers-reduced-motion: reduce) { .icon.on { animation: none; } }
  .titles { flex: 1; min-width: 0; }
  .title, .status { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .title { font-size: 14px; font-weight: 500; line-height: 20px; color: var(--primary-text-color); }
  .status { font-size: 12px; line-height: 16px; color: var(--secondary-text-color); }
  .status b { font-weight: 500; color: var(--primary-text-color); }
  .status.on b { color: var(--ssc-active); }
  .total { flex: none; text-align: end; }
  .total .v { font-size: 18px; font-weight: 500; line-height: 20px; color: var(--primary-text-color); font-variant-numeric: tabular-nums; }
  .total .c { font-size: 11px; line-height: 16px; color: var(--secondary-text-color); white-space: nowrap; }
  .total .c.warn { color: var(--warning-color, #ffa600); }
  .barwrap { position: relative; }
  .bar {
    position: relative; height: var(--ssc-bar-h, 18px);
    border-radius: calc(var(--ssc-bar-h, 18px) / 2); overflow: hidden;
    background: rgba(127, 127, 127, .16);
    background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
    touch-action: pan-y;
  }
  .seg { position: absolute; top: 0; bottom: 0; }
  /* plain declaration first, for browsers without color-mix() */
  .seg.idle { background: var(--ssc-inactive); background: color-mix(in srgb, var(--ssc-inactive) 42%, transparent); }
  .seg.off { background: rgba(127, 127, 127, .45); background: color-mix(in srgb, var(--secondary-text-color) 28%, transparent); }
  .seg.na { background: repeating-linear-gradient(135deg, transparent 0 4px, rgba(127, 127, 127, .3) 4px 8px); }
  .seg.on {
    z-index: 1; min-width: 2px;
    background: var(--ssc-active);
    background: linear-gradient(180deg, color-mix(in srgb, var(--ssc-active) 70%, #fff), var(--ssc-active));
  }
  .seg.on.live::after {
    content: ""; position: absolute; inset: 0;
    background: linear-gradient(90deg, transparent, rgba(255,255,255,.35));
  }
  .seg.hl { filter: brightness(1.25); }
  .line { position: absolute; top: 0; bottom: 0; width: 1px; z-index: 2; pointer-events: none;
    background: rgba(0, 0, 0, .3);
    background: color-mix(in srgb, var(--card-background-color, #000) 55%, transparent); }
  .slim .axis { margin-top: 2px; }
  .axis { position: relative; height: 14px; margin-top: 4px; font-size: 10px; line-height: 14px;
    color: var(--secondary-text-color); font-variant-numeric: tabular-nums; }
  .tick { position: absolute; transform: translateX(-50%); white-space: nowrap; }
  .tip {
    position: absolute; bottom: calc(100% + 6px); z-index: 5; pointer-events: none;
    transform: translateX(-50%); white-space: nowrap;
    padding: 4px 8px; border-radius: 6px; font-size: 11px; line-height: 15px;
    color: var(--primary-text-color);
    background: var(--card-background-color, #222);
    border: 1px solid rgba(127, 127, 127, .4);
    border: 1px solid color-mix(in srgb, var(--primary-text-color) 18%, transparent);
    box-shadow: 0 2px 8px rgba(0,0,0,.35);
  }
  .tip[hidden] { display: none; }
`;

class StateStripCard extends HTMLElement {
  static getStubConfig(hass) {
    const ids = Object.keys(hass?.states || {});
    const guess =
      ids.find((e) => /^(binary_sensor|switch|input_boolean)\./.test(e)) || ids[0];
    return { entity: guess || "sun.sun", hours: 12, layout: "full" };
  }

  static getConfigForm() {
    return {
      schema: [
        { name: "entity", required: true, selector: { entity: {} } },
        {
          name: "layout",
          selector: {
            select: {
              mode: "dropdown",
              options: [
                { value: "full", label: "Full (header, bar, time axis)" },
                { value: "slim", label: "Slim (bar and time axis only)" },
              ],
            },
          },
        },
        { name: "title", selector: { text: {} } },
        {
          name: "color_by",
          selector: {
            select: {
              mode: "dropdown",
              options: [
                { value: "activity", label: "Active / inactive (two colours)" },
                { value: "state", label: "State (a colour for each state)" },
              ],
            },
          },
        },
        { name: "active_states", selector: { text: { multiple: true } } },
        {
          type: "grid",
          name: "",
          schema: [
            { name: "icon", selector: { icon: {} } },
            { name: "active_icon", selector: { icon: {} } },
          ],
        },
        {
          type: "grid",
          name: "",
          schema: [
            { name: "hours", selector: { number: { min: 1, max: MAX_HOURS, mode: "box", unit_of_measurement: "h" } } },
            { name: "refresh", selector: { number: { min: 10, max: 3600, mode: "box", unit_of_measurement: "s" } } },
            { name: "bar_height", selector: { number: { min: 6, max: 48, mode: "box", unit_of_measurement: "px" } } },
          ],
        },
        {
          type: "grid",
          name: "",
          schema: [
            { name: "active_color", selector: { text: {} } },
            { name: "inactive_color", selector: { text: {} } },
          ],
        },
        {
          type: "grid",
          name: "",
          schema: [
            { name: "show_axis", selector: { boolean: {} } },
            { name: "show_total", selector: { boolean: {} } },
            { name: "show_legend", selector: { boolean: {} } },
          ],
        },
        { name: "state_colors", selector: { object: {} } },
      ],
      computeLabel: (f) =>
        ({
          entity: "Entity",
          layout: "Layout",
          title: "Title (full layout)",
          hours: "Hours shown",
          refresh: "Re-read every",
          bar_height: "Bar height",
          active_color: "Active colour",
          inactive_color: "Inactive colour",
          state_colors: "Colour per state (state: colour)",
          icon: "Icon",
          active_icon: "Icon while active",
          show_axis: "Show time labels",
          show_total: "Show total (slim)",
          show_legend: "Show time per state",
          color_by: "Colour by",
          active_states: "Active states (highlighted and added up)",
        }[f.name] || f.name),
      computeHelper: (f) =>
        /_color$/.test(f.name)
          ? "Hex, CSS colour, or a name like deep-orange"
          : f.name === "active_states"
            ? "Leave empty with 'Colour by: State' to count every state except resting ones (off, idle, ...) and errors"
            : undefined,
    };
  }

  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._points = [];
    this._fetchedAt = 0;
    this._inflight = false;
    this._seq = 0;
    this._fails = 0;
    this._retryAt = 0;
    this._onWake = () => this._refresh(5000, true);
    this._onReady = () => this._refresh(0, true);
  }

  setConfig(config) {
    if (!config || !config.entity) throw new Error("Set an entity");
    let hours = Number(config.hours ?? DEFAULTS.hours);
    if (!(hours > 0)) throw new Error("hours must be a positive number");
    hours = Math.min(hours, MAX_HOURS);
    const prev = this._config;
    this._config = {
      ...DEFAULTS,
      ...config,
      hours,
      refresh: Math.max(10, Number(config.refresh ?? DEFAULTS.refresh) || 60),
      active_states: (Array.isArray(config.active_states) && config.active_states.length
        ? config.active_states
        : DEFAULTS.active_states
      ).map(yamlState),
      layout: config.layout === "slim" ? "slim" : "full",
      bar_height: Math.min(48, Math.max(6, Number(config.bar_height) || DEFAULTS.bar_height)),
      show_axis: config.show_axis !== false,
      show_total: config.show_total !== false,
      color_by: config.color_by === "state" ? "state" : "activity",
      show_legend: config.show_legend ?? config.color_by === "state",
    };
    const list = this._config.active_states;
    const explicit = Array.isArray(config.active_states) && config.active_states.length > 0;
    // no active_states given: anything that isn't resting or an alert counts
    this._isActive =
      this._config.color_by === "state" && !explicit
        ? (s) => !RESTING.has(s.toLowerCase()) && !ALERT.has(s.toLowerCase()) && !NA_STATES.includes(s)
        : (s) => list.includes(s);
    this._colors = Object.create(null);
    for (const [k, v] of Object.entries(config.state_colors || {})) this._colors[yamlState(k)] = v;
    const changed = !!prev && (prev.entity !== config.entity || prev.hours !== hours);
    if (changed) {
      // other entity or window: drop what we have and read again now
      this._abandon(this._seq, false);
      this._points = [];
      this._loaded = false;
      this._empty = false;
      if (prev.entity !== config.entity) this._sig = undefined;
      this._fetchedAt = 0;
      this._fails = 0;
      this._retryAt = 0;
    }
    this._build();
    this._render();
    // a title or colour edit doesn't need a new read
    if (changed || !prev) this._refresh(0, true);
    else this._refresh(this._config.refresh * 1000);
  }

  set hass(hass) {
    try {
      this._setHass(hass);
    } catch (err) {
      // a drawing bug shouldn't take the dashboard down
      console.error("state-strip-card", err);
    }
  }

  _bindConn(conn) {
    this._conn?.removeEventListener?.("ready", this._onReady);
    this._conn = conn;
    if (this.isConnected) this._conn?.addEventListener?.("ready", this._onReady);
  }

  _setHass(hass) {
    const first = !this._hass;
    this._hass = hass;
    // a reconnect should trigger a re-read
    if (hass.connection !== this._conn) this._bindConn(hass.connection);
    const st = this._config && hass.states[this._config.entity];
    const sig = st ? `${st.state}|${st.last_changed}` : "none";
    if (sig !== this._sig || first) {
      this._sig = sig;
      this._render();
      // also check against the recorder, but not for every change of a chatty sensor
      if (!first) this._refresh(CHANGE_REFRESH_MS);
    }
    if (first) this._refresh(0, true);
    // hass is replaced on every state change in the house: use it as a second
    // clock in case our own timer is throttled or gone
    else if (Date.now() - (this._renderedAt || 0) > TICK_MS * 2) this._tick();
  }

  connectedCallback() {
    clearInterval(this._timer);
    this._timer = setInterval(() => this._tick(), TICK_MS);
    document.addEventListener("visibilitychange", this._onWake);
    window.addEventListener("focus", this._onWake);
    window.addEventListener("online", this._onWake);
    window.addEventListener("pageshow", this._onWake);
    document.addEventListener("resume", this._onWake); // page unfrozen (Chrome, WebView)
    this._bindConn(this._conn);
    this._observe();
    this._render();
    this._refresh(0, true);
  }

  disconnectedCallback() {
    clearInterval(this._timer);
    document.removeEventListener("visibilitychange", this._onWake);
    window.removeEventListener("focus", this._onWake);
    window.removeEventListener("online", this._onWake);
    window.removeEventListener("pageshow", this._onWake);
    document.removeEventListener("resume", this._onWake);
    this._conn?.removeEventListener?.("ready", this._onReady);
    this._ro?.disconnect();
    this._ro = null;
  }

  _observe() {
    if (this._ro || !this._bar || !this.isConnected || !window.ResizeObserver) return;
    this._ro = new ResizeObserver(() => this._render());
    this._ro.observe(this);
  }

  getCardSize() {
    return this.getGridOptions().rows;
  }

  getGridOptions() {
    const cfg = this._config || DEFAULTS;
    const legend = cfg.show_legend ? 1 : 0;
    if (cfg.layout === "slim")
      return { columns: 12, rows: 1 + legend, min_rows: 1 + legend, min_columns: 4 };
    // 56 px rows with 8 px gaps; the header and axis need about 82 px besides the bar.
    const rows = Math.max(2, Math.ceil((82 + cfg.bar_height + 8 + legend * 24) / 64));
    return { columns: 12, rows, min_rows: rows, min_columns: 6 };
  }

  /* ----- data ----- */

  _tick() {
    try {
      this._render();
    } finally {
      // keep reading even if drawing failed
      this._refresh(this._config ? this._config.refresh * 1000 : 60000);
    }
  }

  // Re-read unless the data is younger than minAgeMs. `force` skips the back-off.
  _refresh(minAgeMs, force = false) {
    if (!this._hass || !this._config || !this.isConnected) return;
    const now = Date.now();
    // some kiosk browsers report "hidden" while on screen, so read rarely instead of never
    if (document.hidden) minAgeMs = Math.max(minAgeMs, HIDDEN_REFRESH_MS);
    // negative age: the clock was set back
    const age = now - this._fetchedAt;
    if (age >= 0 && age < minAgeMs) return;
    if (!force && now < this._retryAt && this._retryAt - now <= MAX_BACKOFF_MS) return;
    this._fetch();
  }

  async _fetch() {
    if (this._inflight) return;
    const entity = this._config.entity;
    const end = new Date();
    const start = new Date(end.getTime() - this._config.hours * HOUR);
    this._inflight = true;
    // only the newest request may store data or free the slot
    const seq = ++this._seq;
    // the request may never settle (socket died), so free the slot after a while
    const guard = setTimeout(() => this._abandon(seq, true), FETCH_TIMEOUT_MS);
    try {
      const res = await this._hass.callWS({
        type: "history/history_during_period",
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        entity_ids: [entity],
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false,
      });
      if (seq !== this._seq) return;
      this._points = normalizeHistory(res && res[entity]);
      this._empty = this._points.length === 0;
      this._fetchedAt = Date.now();
      this._loaded = true;
      this._fails = 0;
      this._retryAt = 0;
      this._error = null;
    } catch (err) {
      if (seq === this._seq) this._failed(err); // keep the last good data
    } finally {
      clearTimeout(guard);
      if (seq === this._seq) {
        this._inflight = false;
        this._render();
      }
    }
  }

  _failed(err) {
    this._fails++;
    this._retryAt = Date.now() + backoffMs(this._fails);
    this._error = (err && (err.message || err.code)) || "no answer";
  }

  // Give up on request `seq`; its late answer is ignored.
  _abandon(seq, asFailure) {
    if (seq !== this._seq || !this._inflight) return;
    this._seq++;
    this._inflight = false;
    if (asFailure) {
      this._failed(new Error("timed out"));
      this._render();
    }
  }

  /* ----- drawing ----- */

  _build() {
    const root = this.shadowRoot;
    const cfg = this._config;
    const slim = cfg.layout === "slim";
    // no user text in here
    const head = slim
      ? ""
      : `<div class="head" role="button" tabindex="0">
          <div class="icon"><ha-icon></ha-icon></div>
          <div class="titles"><div class="title"></div><div class="status"></div></div>
          <div class="total"><div class="v"></div><div class="c"></div></div>
        </div>`;
    root.innerHTML = `
      <style>${STYLE}</style>
      <ha-card class="${slim ? "slim" : "full"}">
        ${head}
        <div class="row">
          <div class="chart">
            <div class="barwrap"><div class="tip" hidden></div><div class="bar" role="img"></div></div>
            ${cfg.show_axis ? '<div class="axis"></div>' : ""}
          </div>
          ${slim && cfg.show_total ? '<div class="side" role="button" tabindex="0"></div>' : ""}
        </div>
        ${cfg.show_legend ? '<div class="legend"></div>' : ""}
      </ha-card>`;
    const q = (s) => root.querySelector(s);
    this._card = q("ha-card");
    this._icon = q(".icon");
    this._haIcon = q("ha-icon");
    this._title = q(".title");
    this._status = q(".status");
    this._totalV = q(".total .v");
    this._totalC = q(".total .c");
    this._bar = q(".bar");
    this._axis = q(".axis");
    this._tip = q(".tip");
    this._side = q(".side");
    this._legend = q(".legend");
    const setVar = (name, v) => {
      const c = cssColor(v);
      if (c) this._card.style.setProperty(name, c);
    };
    setVar("--ssc-active-color", cfg.active_color);
    setVar("--ssc-inactive-color", cfg.inactive_color);
    this._card.style.setProperty("--ssc-bar-h", `${cfg.bar_height}px`);

    const moreInfo = () =>
      this.dispatchEvent(
        new CustomEvent("hass-more-info", {
          bubbles: true,
          composed: true,
          detail: { entityId: this._config.entity },
        })
      );
    const onKey = (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault(); // Space would otherwise scroll the page
      moreInfo();
    };
    q(".head")?.addEventListener("click", moreInfo);
    q(".head")?.addEventListener("keydown", onKey);
    this._side?.addEventListener("click", moreInfo);
    this._side?.addEventListener("keydown", onKey);

    const show = (e) => this._showTip(e);
    this._bar.addEventListener("pointermove", show);
    this._bar.addEventListener("pointerdown", show);
    this._bar.addEventListener("pointerleave", () => this._hideTip());
    this._observe();
  }

  _fmt() {
    const loc = this._hass?.locale || {};
    // profile setting: the browser's time zone or the server's
    const tz = loc.time_zone === "local" ? undefined : this._hass?.config?.time_zone;
    const key = `${loc.language}|${loc.time_format}|${tz}`;
    if (this._fmtCache?.key === key) return this._fmtCache;
    const make = (lang, zone) => {
      const z = zone ? { timeZone: zone } : {};
      // "system" means the device's own clock style, not the profile language's.
      const timeLang = loc.time_format === "system" ? undefined : lang;
      const time = { hour: "2-digit", minute: "2-digit", ...z };
      if (loc.time_format === "24") time.hourCycle = "h23";
      if (loc.time_format === "12") time.hour12 = true;
      return {
        key,
        time: new Intl.DateTimeFormat(timeLang, time),
        date: new Intl.DateTimeFormat(lang, { day: "numeric", month: "short", ...z }),
        parts: new Intl.DateTimeFormat("en-CA", {
          year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...z,
        }),
      };
    };
    try {
      this._fmtCache = make(loc.language || undefined, tz);
    } catch (e) {
      this._fmtCache = make(undefined, undefined); // unknown language or zone
    }
    return this._fmtCache;
  }

  _local(ms) {
    const p = {};
    for (const part of this._fmt().parts.formatToParts(new Date(ms))) p[part.type] = part.value;
    return {
      hour: Number(p.hour) % 24,
      minute: Number(p.minute),
      day: Math.round(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / 86400000),
    };
  }

  _fmtTime(ms) {
    return this._fmt().time.format(new Date(ms));
  }

  _fmtDate(ms) {
    return this._fmt().date.format(new Date(ms));
  }

  _fmtWhen(ms, now) {
    return this._local(ms).day === this._local(now).day
      ? this._fmtTime(ms)
      : `${this._fmtDate(ms)} ${this._fmtTime(ms)}`;
  }

  _stateLabel(state) {
    const st = this._hass?.states[this._config.entity];
    if (st && this._hass.formatEntityState) {
      try {
        // The second argument gives the translated label for a past state too.
        const label = this._hass.formatEntityState(st, state);
        if (label) return label;
      } catch (e) {
        /* fall through */
      }
    }
    const s = String(state).replace(/_/g, " ");
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  _render() {
    if (!this._bar || !this._config) return;
    const cfg = this._config;
    const now = Date.now();
    this._renderedAt = now;
    const start = now - cfg.hours * HOUR;
    const span = now - start;
    const st = this._hass?.states[cfg.entity];
    const live = st
      ? { s: st.state, t: Date.parse(st.last_changed) || now }
      : null;
    const segs = buildSegments(withLive(this._points, live), start, now);
    this._segs = segs;
    this._win = { start, end: now };
    const active = this._isActive;
    const sum = summarize(segs, active);
    const pct = (t) => (((t - start) / span) * 100).toFixed(3);
    const width = this._bar.clientWidth || this.clientWidth || 300;

    // bar
    const auto =
      cfg.color_by === "state" ? autoColors(segs.map((g) => g.s).concat(st ? [st.state] : [])) : null;
    const own = (s) => cssColor(this._colors[s]) || (auto && auto[s]) || null;
    const keyOf = (g) => `${kindOf(g.s, active)}|${own(g.s) || ""}`;
    const blocks = compactSegments(segs, start, now, width, keyOf, (g) =>
      active(g.s)
    );
    const frag = document.createDocumentFragment();
    for (const g of blocks) {
      const d = document.createElement("div");
      const kind = kindOf(g.s, active);
      d.className = `seg ${kind}${kind === "on" && g.to === now ? " live" : ""}`;
      d.style.left = `${pct(g.from)}%`;
      d.style.width = `${(((g.to - g.from) / span) * 100).toFixed(3)}%`;
      const colour = own(g.s);
      if (colour) d.style.background = colour;
      if (g.a) d.style.opacity = g.a;
      frag.appendChild(d);
    }

    // axis
    const { ticks } = pickTicks(start, now, width, (t) => this._local(t));
    const axis = document.createDocumentFragment();
    for (const tick of ticks) {
      const p = Number(pct(tick.t));
      const line = document.createElement("div");
      line.className = "line";
      line.style.left = `${p}%`;
      frag.appendChild(line);
      if (!this._axis || p < 4 || p > 96) continue; // edge labels would be cut off
      const lab = document.createElement("div");
      lab.className = "tick";
      lab.style.left = `${p}%`;
      lab.textContent = tick.date ? this._fmtDate(tick.t) : this._fmtTime(tick.t);
      axis.appendChild(lab);
    }
    this._bar.replaceChildren(frag);
    this._axis?.replaceChildren(axis);

    // recorder has less than the window
    const dataFrom = segs.length ? segs[0].from : now;
    const partial = this._loaded && !this._empty && dataFrom - start > Math.max(span * 0.02, 300000);
    const covers = partial
      ? `since ${this._fmtWhen(dataFrom, now)}`
      : `last ${fmtWindow(cfg.hours)}`;

    // warnings
    let staleAfter = Math.max(cfg.refresh * 3000, 180000);
    if (document.hidden) staleAfter = Math.max(staleAfter, HIDDEN_REFRESH_MS + 60000);
    let note = "";
    if (this._hass && !st) note = "entity not found";
    else if (!this._loaded && this._fails) note = "history unavailable";
    else if (this._loaded && this._empty) note = "no recorded history";
    else if (this._loaded && now - this._fetchedAt > staleAfter)
      note = `no update since ${this._fmtWhen(this._fetchedAt, now)}`;
    const detail =
      note && this._error && this._fails ? `${note} (${this._error})` : note;

    const name = cfg.title || st?.attributes?.friendly_name || cfg.entity;
    this._bar.setAttribute(
      "aria-label",
      `${name}: ${fmtDuration(sum.total)} active, ${covers}, now ${st ? this._stateLabel(st.state) : "unavailable"}`
    );

    if (this._legend) {
      const all = perState(segs);
      const items = all.slice(0, LEGEND_MAX).map(({ s, ms }) => {
        const li = document.createElement("span");
        li.className = "li";
        const dot = document.createElement("i");
        dot.className = `dot ${kindOf(s, active)}`;
        const colour = own(s);
        if (colour) {
          dot.style.background = colour;
          dot.style.opacity = 1;
        }
        const b = document.createElement("b");
        b.textContent = fmtDuration(ms);
        const label = document.createElement("span");
        label.textContent = this._stateLabel(s);
        li.append(dot, label, b);
        return li;
      });
      if (all.length > LEGEND_MAX) items.push(`+${all.length - LEGEND_MAX} more`);
      this._legend.replaceChildren(...items);
    }

    if (this._side) {
      this._side.className = `side${note ? " warn" : ""}`;
      this._side.textContent = this._loaded ? fmtDuration(sum.total) : note ? "!" : "–";
      this._side.title = detail || `${fmtDuration(sum.total)} active, ${covers}`;
    }
    if (!this._title) return; // slim layout has no header

    // header
    this._title.textContent = name;
    const state = st ? st.state : "unavailable";
    const kind = kindOf(state, active);
    this._icon.className = `icon${kind === "on" ? " on" : kind === "na" ? " na" : ""}`;
    const icon = cfg.icon || st?.attributes?.icon || "mdi:chart-timeline";
    this._haIcon.setAttribute("icon", kind === "on" ? cfg.active_icon || icon : icon);
    this._status.className = `status${kind === "on" ? " on" : ""}`;
    const nowColour = kind === "on" ? own(state) : null;
    for (const n of [this._icon, this._status]) {
      if (nowColour) n.style.setProperty("--ssc-active", nowColour);
      else n.style.removeProperty("--ssc-active");
    }
    const b = document.createElement("b");
    b.textContent = this._stateLabel(state);
    let rest = "";
    if (kind === "on") {
      const since = live ? live.t : now;
      rest = ` · for ${fmtDuration(now - since)}`;
    } else if (sum.lastRun) {
      const what = cfg.color_by === "state" ? "active" : this._stateLabel(sum.lastRun.s).toLowerCase();
      rest = ` · last ${what} ${this._fmtWhen(sum.lastRun.from, now)} – ${this._fmtTime(sum.lastRun.to)}`;
    } else if (kind !== "na" && this._loaded && !this._empty) {
      rest = ` · not active, ${covers}`;
    }
    this._status.replaceChildren(b, document.createTextNode(rest));

    this._totalV.textContent = this._loaded ? fmtDuration(sum.total) : "–";
    this._totalC.className = `c${note ? " warn" : ""}`;
    this._totalC.textContent = note || `${covers} · ${sum.runs}×`;
    this._totalC.title = detail;
  }

  _showTip(e) {
    if (!this._win || !this._segs) return;
    const rect = this._bar.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const { start, end } = this._win;
    const t = start + (x / rect.width) * (end - start);
    // look it up in the full data, not in the merged blocks
    const g = this._segs.find((s) => t >= s.from && t <= s.to);
    if (!g) return this._hideTip();
    this._bar.querySelectorAll(".hl").forEach((n) => n.classList.remove("hl"));
    e.target.closest?.(".seg")?.classList.add("hl");
    const from = g.from <= start ? "earlier" : this._fmtWhen(g.from, end);
    const to = g.to === end ? "now" : this._fmtWhen(g.to, end);
    this._tip.textContent = `${this._stateLabel(g.s)} · ${from} – ${to} · ${fmtDuration(g.to - g.from)}`;
    this._tip.hidden = false;
    const half = this._tip.offsetWidth / 2;
    this._tip.style.left = `${Math.min(Math.max(x, half), rect.width - half)}px`;
    clearTimeout(this._tipTimer);
    if (e.pointerType === "touch") this._tipTimer = setTimeout(() => this._hideTip(), 3500);
  }

  _hideTip() {
    if (!this._tip) return;
    this._tip.hidden = true;
    this._bar.querySelectorAll(".hl").forEach((n) => n.classList.remove("hl"));
  }
}

StateStripCard.helpers = {
  normalizeHistory,
  withLive,
  buildSegments,
  compactSegments,
  summarize,
  autoColors,
  perState,
  fmtDuration,
  fmtWindow,
  pickTicks,
  kindOf,
  cssColor,
  backoffMs,
};

if (!customElements.get("state-strip-card")) {
  customElements.define("state-strip-card", StateStripCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "state-strip-card",
    name: "State Strip Card",
    description: "What one entity has been doing lately, as one bar with the total.",
    preview: true,
    documentationURL: "https://github.com/DevilRange/state-strip-card",
    // offered in "add to dashboard" for entities whose state is a word
    getEntitySuggestion: (hass, entityId) => {
      const domain = String(entityId).split(".")[0];
      const config = { type: "custom:state-strip-card", entity: entityId };
      if (["binary_sensor", "input_boolean", "switch"].includes(domain)) return { config };
      const many = ["input_select", "select", "person", "device_tracker", "vacuum", "media_player", "alarm_control_panel"];
      const isEnum = domain === "sensor" && hass?.states?.[entityId]?.attributes?.device_class === "enum";
      return many.includes(domain) || isEnum ? { config: { ...config, color_by: "state" } } : null;
    },
  });
  console.info(`%c state-strip-card ${VERSION} `, "background:#4B9EFF;color:#000");
}
})();
