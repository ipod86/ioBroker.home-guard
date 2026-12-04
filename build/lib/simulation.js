"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var simulation_exports = {};
__export(simulation_exports, {
  Learner: () => Learner,
  SimRunner: () => SimRunner,
  atMinutes: () => atMinutes,
  eveningKey: () => eveningKey,
  eveningNoon: () => eveningNoon,
  isWeekendEvening: () => isWeekendEvening,
  placeRuns: () => placeRuns,
  planEvening: () => planEvening,
  windowParts: () => windowParts
});
module.exports = __toCommonJS(simulation_exports);
const MIN_SAME_WEEKDAY = 3;
const MIN = 6e4;
const MAX_SESSIONS = 300;
function eveningKey(ts) {
  const d = eveningDate(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function eveningDate(ts) {
  const d = new Date(ts);
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (d.getHours() < 12) {
    day.setDate(day.getDate() - 1);
  }
  return day;
}
function atMinutes(noon, minutes) {
  const d = new Date(noon);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, Math.round(minutes)).getTime();
}
function minutesAfterNoon(ts) {
  const d = new Date(ts);
  const e = eveningDate(ts);
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - e.getTime()) / 864e5);
  return days * 1440 + d.getHours() * 60 + d.getMinutes() - 12 * 60;
}
function eveningNoon(ts) {
  const d = eveningDate(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0).getTime();
}
function isWeekendEvening(ts) {
  const day = new Date(eveningNoon(ts)).getDay();
  return day === 5 || day === 6;
}
function parseHm(hm, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec((hm || "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : fallback;
}
class Learner {
  onSince = /* @__PURE__ */ new Map();
  /**
   * Creates the learner
   *
   * @param data learned days of the last run
   */
  constructor(data = { days: {} }) {
    this.data = Learner.clean(data);
  }
  data;
  /**
   * Only valid days and sessions of stored data (a broken or edited state must not stop the simulation)
   *
   * @param data stored data
   */
  static clean(data) {
    const out = { days: {} };
    const days = data == null ? void 0 : data.days;
    if (!days || typeof days !== "object" || Array.isArray(days)) {
      return out;
    }
    for (const [key, d] of Object.entries(days)) {
      const day = d;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !day || !Array.isArray(day.sessions)) {
        continue;
      }
      const sessions = day.sessions.filter(
        (x) => !!x && typeof x.id === "string" && Number.isFinite(x.start) && Number.isFinite(x.dur)
      ).slice(0, MAX_SESSIONS);
      out.days[key] = { weekend: day.weekend === true, sessions };
    }
    return out;
  }
  /**
   * a lamp was switched by somebody else than the adapter
   *
   * @param id lamp state ID
   * @param on switched on (true) or off
   * @param ts time of the switching in ms
   * @param minDur shorter runs are not learned (minutes; e.g. an Echo that only answered a question)
   */
  record(id, on, ts, minDur = 1) {
    if (on) {
      if (!this.onSince.has(id)) {
        this.onSince.set(id, ts);
      }
      return false;
    }
    const since = this.onSince.get(id);
    this.onSince.delete(id);
    if (since === void 0) {
      return false;
    }
    const dur = Math.round((ts - since) / MIN);
    if (dur < Math.max(1, minDur) || dur > 16 * 60) {
      return false;
    }
    const key = eveningKey(since);
    const day = this.data.days[key] = this.data.days[key] || { weekend: isWeekendEvening(since), sessions: [] };
    if (day.sessions.length >= MAX_SESSIONS) {
      return false;
    }
    day.sessions.push({ id, start: minutesAfterNoon(since), dur });
    return true;
  }
  /**
   * forget a running "on" of a lamp (it was switched off by the adapter - not the end of a real use)
   *
   * @param id lamp
   */
  forget(id) {
    this.onSince.delete(id);
  }
  /**
   * drop days older than the learning window
   *
   * @param now current time in ms
   * @param days number of days to keep
   */
  prune(now, days) {
    const oldest = eveningKey(now - days * 864e5);
    for (const k of Object.keys(this.data.days)) {
      if (k < oldest) {
        delete this.data.days[k];
      }
    }
  }
  /** forget the running "on" times (e.g. when the simulation starts) */
  reset() {
    this.onSince.clear();
  }
  /**
   * learned days with sessions of the given lamps: with "weekday" the same weekday (a Tuesday for a Tuesday) when
   * at least three of them are learned, otherwise - and always with "kind" - the same kind (weekday/weekend),
   * then any
   *
   * @param weekend Friday/Saturday evening
   * @param ids lamps that are wanted
   * @param today key of the current evening (not used)
   * @param pick "kind" (weekday/weekend) or "weekday" (same day of the week first)
   */
  candidates(weekend, ids, today, pick = "kind") {
    const usable = Object.entries(this.data.days).filter(
      ([k, d]) => k !== today && d.sessions.some((s) => ids.has(s.id))
    );
    if (pick === "weekday") {
      const dayOf = (key) => {
        const [y, m, d] = key.split("-").map(Number);
        return new Date(y, m - 1, d, 12).getDay();
      };
      const [ty, tm, td] = today.split("-").map(Number);
      const todayDay = new Date(ty, tm - 1, td, 12).getDay();
      const sameDay = usable.filter(([k]) => dayOf(k) === todayDay);
      if (sameDay.length >= MIN_SAME_WEEKDAY) {
        return sameDay.map(([, d]) => d);
      }
    }
    const sameKind = usable.filter(([, d]) => d.weekend === weekend);
    return (sameKind.length ? sameKind : usable).map(([, d]) => d);
  }
}
function windowParts(noon, fromMin, toMin) {
  const out = [];
  const lenMin = toMin > fromMin ? toMin - fromMin : toMin + 24 * 60 - fromMin;
  const lo = noon;
  const hi = atMinutes(noon, 24 * 60);
  const n = new Date(noon);
  for (const k of [-1, 0, 1]) {
    const a = Math.max(lo, new Date(n.getFullYear(), n.getMonth(), n.getDate() + k, 0, fromMin).getTime());
    const b = Math.min(hi, new Date(n.getFullYear(), n.getMonth(), n.getDate() + k, 0, fromMin + lenMin).getTime());
    if (b - a >= 10 * MIN) {
      out.push([a, b]);
    }
  }
  return out.sort((x, y) => x[0] - y[0]);
}
function placeRuns(parts, n, dMin, dMax, r) {
  const total = parts.reduce((t, [a, b]) => t + (b - a), 0);
  if (!total || n < 1) {
    return [];
  }
  const at = (pos) => {
    for (const [a, b2] of parts) {
      if (pos <= b2 - a) {
        return [a + pos, b2];
      }
      pos -= b2 - a;
    }
    const [, b] = parts[parts.length - 1];
    return [b, b];
  };
  const slot = total / n;
  const runs = [];
  for (let i = 0; i < n; i++) {
    const dur = Math.min(r(dMin, dMax) * MIN, slot * (n > 1 ? 0.8 : 1));
    const [on, partEnd] = at(r(i * slot, Math.max(i * slot, (i + 1) * slot - dur)));
    const off = Math.min(on + dur, partEnd);
    if (off - on >= MIN) {
      runs.push([on, off]);
    }
  }
  return runs;
}
function planEvening(noon, sunset, lamps, o, learner, rand = Math.random) {
  var _a, _b, _c, _d, _e, _f, _g, _h, _i;
  const r = (a, b) => a + rand() * (b - a);
  const steps = [];
  const weekend = isWeekendEvening(noon);
  const today = eveningKey(noon);
  const byType = (t) => lamps.filter((l) => l.type === t);
  let learned = null;
  const learnedIds = /* @__PURE__ */ new Set();
  if (o.mode !== "dusk") {
    const ids = new Set(
      (o.mode === "learned" ? lamps : lamps.filter((l) => l.type !== "evening")).filter((l) => l.type !== "device" || l.learn).map((l) => l.id)
    );
    const cands = learner.candidates(weekend, ids, today, o.learnPick);
    if (cands.length) {
      learned = cands[Math.floor(rand() * cands.length)];
      for (const s of learned.sessions) {
        if (!ids.has(s.id)) {
          continue;
        }
        if (o.learnFilter && !o.learnFilter(atMinutes(noon, s.start), s.id)) {
          continue;
        }
        learnedIds.add(s.id);
        const at = atMinutes(noon, s.start + r(-o.jitter, o.jitter));
        const dur = Math.max(1, s.dur * r(0.8, 1.2));
        steps.push({ at, id: s.id, on: true, why: "learned" });
        steps.push({ at: at + dur * MIN, id: s.id, on: false, why: "learned" });
      }
    }
  }
  const learnedType = (t) => byType(t).some((l) => learnedIds.has(l.id));
  const duskNeeded = o.mode === "dusk" || o.mode === "combined" || !learned || learnedIds.size === 0;
  if (duskNeeded) {
    const start = sunset + (o.startOffset + r(0, o.startRandom)) * MIN;
    let endMin = parseHm(o.end, 22 * 60 + 30) + r(0, o.endRandom) + (weekend ? o.weekendLater : 0);
    if (endMin < 12 * 60) {
      endMin += 24 * 60;
    }
    const end = Math.max(start + 30 * MIN, atMinutes(noon, endMin - 12 * 60));
    for (const l of byType("evening")) {
      steps.push({ at: start + r(0, 15) * MIN, id: l.id, on: true, why: "dusk" });
      steps.push({ at: end + r(0, 20) * MIN, id: l.id, on: false, why: "dusk" });
    }
    if (o.mode === "dusk" || !learnedType("visit")) {
      const visitLamps = byType("visit");
      if (visitLamps.length && end - start > 40 * MIN) {
        for (let i = 0; i < o.visits; i++) {
          const lamp = visitLamps[Math.floor(rand() * visitLamps.length)];
          const at = r(start + 20 * MIN, end - 15 * MIN);
          const dur = r(o.visitMin, Math.max(o.visitMin, o.visitMax));
          steps.push({ at, id: lamp.id, on: true, why: "visit" });
          steps.push({ at: at + dur * MIN, id: lamp.id, on: false, why: "visit" });
        }
      }
    }
    if (o.mode === "dusk" || !learnedType("bedtime")) {
      for (const l of byType("bedtime")) {
        const at = end + r(1, 10) * MIN;
        steps.push({ at, id: l.id, on: true, why: "bedtime" });
        steps.push({ at: at + r(3, 12) * MIN, id: l.id, on: false, why: "bedtime" });
      }
    }
  }
  const devices = byType("device").filter((d) => !learnedIds.has(d.id));
  if (devices.length) {
    const start = sunset + (o.startOffset + r(0, o.startRandom)) * MIN;
    let endMin = parseHm(o.end, 22 * 60 + 30) + (weekend ? o.weekendLater : 0);
    if (endMin < 12 * 60) {
      endMin += 24 * 60;
    }
    const end = Math.max(start + 30 * MIN, atMinutes(noon, endMin - 12 * 60));
    for (const d of devices) {
      const dMin = Math.max(5, (_b = (_a = d.durMin) != null ? _a : o.deviceMin) != null ? _b : 60);
      const dMax = Math.max(dMin, (_d = (_c = d.durMax) != null ? _c : o.deviceMax) != null ? _d : 180);
      const lo = (_f = (_e = d.count) != null ? _e : o.deviceCount) != null ? _f : 1;
      const n = Math.max(1, Math.min(5, Math.round(d.countMax ? r(lo - 0.49, d.countMax + 0.49) : lo)));
      let parts;
      if (d.window === "day") {
        parts = windowParts(noon, parseHm(o.wake || "", 6 * 60 + 30), endMin % (24 * 60));
      } else if (d.window === "custom") {
        parts = windowParts(noon, parseHm(d.from || "", 9 * 60), parseHm(d.to || "", 20 * 60));
      } else {
        parts = [[start, end]];
      }
      for (const [on, off] of placeRuns(parts, n, dMin, dMax, r)) {
        steps.push({ at: on, id: d.id, on: true, why: "device" });
        steps.push({ at: off, id: d.id, on: false, why: "device" });
      }
    }
  }
  const mornings = byType("morning").filter((m) => !learnedIds.has(m.id));
  if (mornings.length && o.sunriseNext) {
    const nextDay = new Date(atMinutes(noon, 24 * 60)).getDay();
    const later = nextDay === 0 || nextDay === 6 ? (_g = o.wakeWeekendLater) != null ? _g : 60 : 0;
    const wakeMin = parseHm(o.wake || "", 6 * 60 + 30) + later;
    const wake = atMinutes(noon, wakeMin + 12 * 60) + r(0, (_h = o.wakeRandom) != null ? _h : 20) * MIN;
    for (const m of mornings) {
      const on = wake + r(0, 10) * MIN;
      const rnd = () => {
        var _a2;
        return r(0, (_a2 = o.morningOffRandom) != null ? _a2 : 25) * MIN;
      };
      let off = o.sunriseNext + ((_i = o.morningOffOffset) != null ? _i : 5) * MIN + rnd();
      const offTime = o.morningOffTime ? parseHm(o.morningOffTime, -1) : -1;
      if (offTime >= 0) {
        off = Math.min(off, atMinutes(noon, offTime + later + 12 * 60) + rnd());
      }
      if (o.morningBright && o.morningBright > noon) {
        off = Math.min(off, o.morningBright);
      }
      if (off - on >= 10 * MIN) {
        steps.push({ at: on, id: m.id, on: true, why: "morning" });
        steps.push({ at: off, id: m.id, on: false, why: "morning" });
      }
    }
  }
  return steps.sort((a, b) => a.at - b.at);
}
class SimRunner {
  /**
   * Creates the runner
   *
   * @param host timers and lamps
   * @param makePlan builds the plan of the current evening
   * @param opts force switching, catch up on due steps
   */
  constructor(host, makePlan, opts = { force: false, catchUp: true }) {
    this.host = host;
    this.makePlan = makePlan;
    this.opts = opts;
  }
  active = false;
  timer = null;
  plan = [];
  ours = /* @__PURE__ */ new Set();
  // lamps the simulation switched on
  /** time up to which the plan has been carried out - a new plan still does the steps after it */
  doneUntil = 0;
  /** steps carried out per evening ("evening day|lamp|on"): a new plan does not repeat them */
  executed = /* @__PURE__ */ new Set();
  /**
   * Starts the simulation
   *
   * @param catchUp carry out the steps already due this time (e.g. evening light switched on by hand at 20:00)
   */
  start(catchUp) {
    if (this.active) {
      return;
    }
    this.active = true;
    this.replan(catchUp);
  }
  /**
   * Stops the simulation and switches off the lamps it switched on
   */
  stop() {
    var _a, _b;
    if (!this.active) {
      return;
    }
    this.active = false;
    if (this.timer) {
      this.host.clearTimer(this.timer);
      this.timer = null;
    }
    if (!this.opts.force) {
      for (const id of this.ours) {
        if (!this.host.offOnStop || this.host.offOnStop(id)) {
          this.host.switchLamp(id, false);
        }
      }
    }
    this.ours.clear();
    (_b = (_a = this.host).oursChanged) == null ? void 0 : _b.call(_a, []);
    this.plan = [];
    this.doneUntil = 0;
    this.executed.clear();
    this.host.publish(false, [], null);
  }
  /**
   * new plan for the current evening; steps already due set the lamps as they should be now
   *
   * @param catchUp carry out the steps already due (default: as set in the options)
   */
  replan(catchUp) {
    if (!this.active) {
      return;
    }
    const now = this.host.now();
    const plan = this.makePlan(now);
    const catching = catchUp != null ? catchUp : this.opts.catchUp !== false;
    const from = catching ? -Infinity : this.doneUntil || now;
    const due = /* @__PURE__ */ new Map();
    for (const s of plan) {
      if (s.at <= now && s.at > from) {
        due.set(s.id, s.on);
      }
    }
    for (const [id, on] of due) {
      if (!catching && this.executed.has(`${eveningKey(now)}|${id}|${on}`)) {
        continue;
      }
      this.apply(id, on);
      this.markDone(id, on, now);
    }
    const next = plan.filter((s) => s.at > now);
    const keep = this.opts.force ? [...new Set(this.plan.filter((s) => !s.on && s.at > now).map((s) => s.id))] : [...this.ours];
    for (const id of keep) {
      if (!next.some((s) => s.id === id)) {
        const off = this.plan.find((s) => s.id === id && !s.on && s.at > now);
        if (off) {
          next.push(off);
        }
      }
    }
    next.sort((a, b) => a.at - b.at);
    this.plan = next;
    this.doneUntil = now;
    this.schedule();
  }
  /**
   * After a restart: the lamps the simulation had switched on before (saved by the host) are its own again, so
   * the plan or the end of the simulation switches them off - not only lamps switched on after the restart
   *
   * @param ids saved lamp IDs
   */
  adopt(ids) {
    var _a, _b;
    for (const id of ids) {
      if (this.host.isOn(id)) {
        this.ours.add(id);
      }
    }
    (_b = (_a = this.host).oursChanged) == null ? void 0 : _b.call(_a, [...this.ours]);
  }
  /**
   * After a restart the simulation did not start again (somebody came home meanwhile): the adopted lamps are
   * switched off as at a normal end of the simulation
   */
  releaseAdopted() {
    var _a, _b;
    if (this.active || !this.ours.size) {
      return;
    }
    for (const id of this.ours) {
      if (!this.host.offOnStop || this.host.offOnStop(id)) {
        this.host.switchLamp(id, false);
      }
    }
    this.ours.clear();
    (_b = (_a = this.host).oursChanged) == null ? void 0 : _b.call(_a, []);
  }
  /**
   * Remembers a step carried out (this and the last evening only)
   *
   * @param id lamp
   * @param on on or off
   * @param at time of the step
   */
  markDone(id, on, at) {
    const key = eveningKey(at);
    this.executed.add(`${key}|${id}|${on}`);
    if (this.executed.size > 500) {
      const keep = /* @__PURE__ */ new Set([key, eveningKey(at - 864e5)]);
      this.executed = new Set([...this.executed].filter((k) => keep.has(k.split("|")[0])));
    }
  }
  /**
   * Was the lamp switched on by the simulation?
   *
   * @param id lamp state ID
   */
  isOurs(id) {
    return this.ours.has(id);
  }
  /**
   * Switches a lamp - only lamps the simulation switched on are switched off again
   *
   * @param id lamp state ID
   * @param on on or off
   */
  apply(id, on) {
    var _a, _b, _c, _d;
    if (this.opts.force) {
      if (this.host.isOn(id) !== on) {
        this.host.switchLamp(id, on);
      }
      return;
    }
    if (on) {
      if (!this.host.isOn(id)) {
        this.ours.add(id);
        this.host.switchLamp(id, true);
        (_b = (_a = this.host).oursChanged) == null ? void 0 : _b.call(_a, [...this.ours]);
      }
    } else if (this.ours.has(id)) {
      this.ours.delete(id);
      this.host.switchLamp(id, false);
      (_d = (_c = this.host).oursChanged) == null ? void 0 : _d.call(_c, [...this.ours]);
    }
  }
  /**
   * Waits for the next step of the plan
   */
  schedule() {
    if (this.timer) {
      this.host.clearTimer(this.timer);
      this.timer = null;
    }
    const next = this.plan[0] || null;
    this.host.publish(this.active, this.plan, next);
    if (!next) {
      return;
    }
    const delayMs = Math.max(0, Math.min(next.at - this.host.now(), 2 ** 31 - 1));
    this.timer = this.host.setTimer(() => {
      this.timer = null;
      const now = this.host.now();
      while (this.plan.length && this.plan[0].at <= now) {
        const s = this.plan.shift();
        this.apply(s.id, s.on);
        this.markDone(s.id, s.on, s.at);
      }
      this.doneUntil = now;
      this.schedule();
    }, delayMs);
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  Learner,
  SimRunner,
  atMinutes,
  eveningKey,
  eveningNoon,
  isWeekendEvening,
  placeRuns,
  planEvening,
  windowParts
});
//# sourceMappingURL=simulation.js.map
