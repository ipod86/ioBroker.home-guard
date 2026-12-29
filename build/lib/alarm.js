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
var alarm_exports = {};
__export(alarm_exports, {
  AlarmEngine: () => AlarmEngine,
  circuitActive: () => circuitActive,
  isOpenValue: () => isOpenValue,
  isTiltedValue: () => isTiltedValue,
  isUnknownValue: () => isUnknownValue
});
module.exports = __toCommonJS(alarm_exports);
const OPEN_WORDS = ["true", "open", "opened", "on", "1", "2", "tilted", "offen", "gekippt", "auf"];
const CLOSED_WORDS = ["false", "closed", "close", "off", "0", "zu", "geschlossen"];
function isUnknownValue(val) {
  if (typeof val === "boolean") {
    return false;
  }
  if (typeof val === "number") {
    return !Number.isFinite(val);
  }
  if (typeof val === "string") {
    const v = val.trim().toLowerCase();
    return !OPEN_WORDS.includes(v) && !CLOSED_WORDS.includes(v);
  }
  return true;
}
function isOpenValue(val, invert = false) {
  if (isUnknownValue(val)) {
    return false;
  }
  let open;
  if (typeof val === "boolean") {
    open = val;
  } else if (typeof val === "number") {
    open = val > 0;
  } else {
    open = OPEN_WORDS.includes(String(val).trim().toLowerCase());
  }
  return invert ? !open : open;
}
function isTiltedValue(val) {
  if (typeof val === "number") {
    return val === 1;
  }
  if (typeof val === "string") {
    return ["tilted", "gekippt"].includes(val.trim().toLowerCase());
  }
  return false;
}
function circuitActive(circuit, mode) {
  if (circuit === "24h") {
    return true;
  }
  if (circuit === "report") {
    return false;
  }
  if (mode === "off") {
    return false;
  }
  if (circuit === "perimeter") {
    return true;
  }
  return mode === "full";
}
class AlarmEngine {
  /**
   * Creates the engine
   *
   * @param host access to timers, states and notifications
   * @param opts delays and rules
   */
  constructor(host, opts) {
    this.host = host;
    this.opts = opts;
  }
  host;
  opts;
  mode = "off";
  phase = "disarmed";
  sensors = /* @__PURE__ */ new Map();
  open = /* @__PURE__ */ new Map();
  tilted = /* @__PURE__ */ new Map();
  /** sensors without a usable value (null, unknown text) - reported at arming like open contacts */
  unknown = /* @__PURE__ */ new Set();
  /** contacts already reported (or bypassed) when arming started - not reported again at the end of the exit delay */
  armOpenIds = /* @__PURE__ */ new Set();
  /** open contacts bypassed at arming (openCheck "bypass") until they are closed */
  bypassed = /* @__PURE__ */ new Set();
  countdownEnd = 0;
  countdownTimer = null;
  tickTimer = null;
  outputTimer = null;
  motionHits = [];
  armingMode = "off";
  /** last value of the early-arming contact when it is not a monitored sensor (undefined: not seen yet) */
  earlyOpen;
  /** ID of the sensor the last sabotage event was raised for (the host does not report it twice) */
  lastSabotage = "";
  /** mode before the running exit delay: 'off', or the armed mode that is being changed to a stronger one */
  armingFrom = "off";
  /** phase before the running alarm (an alarm during the exit delay returns to the exit delay when acknowledged) */
  phaseBeforeAlarm = "disarmed";
  lastTrigger = "";
  lastTriggerTime = 0;
  alarmActive = false;
  /** the running alarm was (also) started by a danger detector or the panic button (24 h circuit) */
  dangerAlarm = false;
  /** alarm acknowledged while armed: the same incident - a further sensor alarms at once, without entry delay */
  afterAck = false;
  /** sensors that triggered during the running alarm (ids and names, the first one first) */
  alarmIds = /* @__PURE__ */ new Set();
  alarmNames = [];
  /** report-only sensors switched on (state control.report) */
  reportOn = true;
  // ---------- sensors ----------
  /**
   * Sets the monitored sensors and their current values
   *
   * @param list the sensors
   * @param values current values by state ID
   */
  setSensors(list, values) {
    this.sensors = new Map(list.map((s) => [s.id, s]));
    this.open = new Map(list.map((s) => [s.id, isOpenValue(values[s.id], s.invert)]));
    this.tilted = new Map(list.map((s) => [s.id, isTiltedValue(values[s.id])]));
    this.unknown = new Set(list.filter((s) => isUnknownValue(values[s.id])).map((s) => s.id));
    for (const id of [...this.bypassed]) {
      if (!this.sensors.has(id)) {
        this.bypassed.delete(id);
      }
    }
    this.publish();
  }
  /**
   * The monitored sensors
   */
  getSensors() {
    return [...this.sensors.values()];
  }
  /**
   * open contacts that matter for a mode (motion detectors never block arming)
   *
   * @param mode mode to check
   */
  openFor(mode) {
    return this.getSensors().filter(
      (s) => (this.isOpen(s, mode) || this.unknown.has(s.id)) && !s.motion && s.circuit !== "24h" && circuitActive(s.circuit, mode)
    );
  }
  /**
   * sensors without a usable value (null or an unknown text)
   */
  unknownSensors() {
    return this.getSensors().filter((s) => this.unknown.has(s.id));
  }
  /**
   * has a sensor no usable value?
   *
   * @param id state ID of the sensor
   */
  isUnknown(id) {
    return this.unknown.has(id);
  }
  /**
   * open as far as the alarm is concerned: a tilted window with "tilted is fine" counts as closed at home
   * (perimeter and night protection), but as open in full protection
   *
   * @param s the sensor
   * @param mode mode to judge for
   */
  isOpen(s, mode) {
    if (!this.open.get(s.id)) {
      return false;
    }
    return !(s.tiltOk && this.tilted.get(s.id) && mode !== "full");
  }
  /**
   * a sensor value changed
   *
   * @param id state ID of the sensor
   * @param val new value
   */
  sensorChanged(id, val) {
    const s = this.sensors.get(id);
    if (!s) {
      if (id === this.opts.armEarlyId && !isUnknownValue(val)) {
        const open = isOpenValue(val);
        if (this.phase === "arming" && this.earlyOpen === true && !open) {
          this.earlyOpen = open;
          this.finishArming("delay", true);
          return;
        }
        this.earlyOpen = open;
      }
      return;
    }
    const wasUnknown = this.unknown.has(id);
    const judge = this.watchMode();
    const was = this.isOpen(s, judge);
    this.open.set(id, isOpenValue(val, s.invert));
    this.tilted.set(id, isTiltedValue(val));
    if (isUnknownValue(val)) {
      this.unknown.add(id);
    } else {
      this.unknown.delete(id);
    }
    const now = this.isOpen(s, judge);
    if (!now && !this.unknown.has(id) && this.bypassed.delete(id)) {
      this.publish();
    }
    if (this.phase === "arming" && id === this.opts.armEarlyId && was && !now) {
      this.finishArming("delay", true);
      return;
    }
    if (!wasUnknown && this.unknown.has(id) && this.mode !== "off" && (this.phase === "armed" || this.phase === "entry") && s.circuit !== "report" && (s.circuit === "24h" || circuitActive(s.circuit, this.mode))) {
      this.lastSabotage = id;
      this.host.event("sabotage", { mode: this.mode, sensors: [s] });
    }
    if (!was && now) {
      this.triggered(s);
    }
    this.publish();
  }
  /**
   * A sensor changed to open: alarm, entry delay or nothing, depending on mode and rules
   *
   * @param s the sensor
   */
  triggered(s) {
    if (s.circuit === "report") {
      if (this.reportOn && (this.opts.reportWhen === "always" || this.mode !== "off")) {
        this.host.event("report", { mode: this.mode, sensor: s });
      }
      return;
    }
    if (s.circuit === "24h") {
      if (s.hazard === "alarm") {
        this.alarm(s);
      } else {
        this.lastTrigger = s.name;
        this.lastTriggerTime = this.host.now();
        this.host.event("hazard", { mode: this.mode, sensor: s });
      }
      return;
    }
    if (this.phase === "alarm") {
      if (this.mode !== "off" && circuitActive(s.circuit, this.mode) && !this.bypassed.has(s.id)) {
        this.more(s);
        if (this.opts.retrigger && this.opts.alarmDuration > 0 && this.outputTimer === null && this.alarmActive) {
          this.startOutputs();
        }
      }
      return;
    }
    const changing = this.phase === "arming" && this.armingFrom !== "off";
    if (this.phase !== "armed" && this.phase !== "entry" && !changing) {
      return;
    }
    if (changing && s.delayed) {
      return;
    }
    const watchMode = this.watchMode();
    if (!circuitActive(s.circuit, watchMode)) {
      return;
    }
    if (this.bypassed.has(s.id)) {
      return;
    }
    if (this.phase === "entry" && s.circuit === "interior") {
      return;
    }
    if (s.motion && this.opts.motionCount > 1) {
      const t = this.host.now();
      const windowMs = this.opts.motionWindowSec * 1e3;
      this.motionHits = this.motionHits.filter((h) => t - h.ts <= windowMs && h.id !== s.id);
      this.motionHits.push({ id: s.id, ts: t });
      if (this.motionHits.length < this.opts.motionCount) {
        return;
      }
      this.motionHits = [];
    }
    if (s.delayed && this.opts.entryDelay > 0 && !this.afterAck) {
      if (this.phase === "armed") {
        this.startEntry(s);
      }
      return;
    }
    this.alarm(s);
  }
  // ---------- arming ----------
  /**
   * Arm in a mode
   *
   * @param mode full, perimeter or night
   * @param source who armed (pin, state, presence, widget, schedule)
   * @param opts options
   * @param opts.pinOk the PIN was checked - a weaker mode may be chosen while armed
   * @returns ok, the open contacts and, when refused, the reason
   */
  arm(mode, source, opts = {}) {
    if (mode === "off") {
      this.disarm(source);
      return { ok: true, open: [] };
    }
    if (this.alarmActive || this.phase === "alarm") {
      this.publish();
      return { ok: false, open: [], reason: "alarm" };
    }
    if (this.phase === "entry") {
      this.publish();
      return { ok: false, open: [], reason: "entry" };
    }
    if (this.phase === "armed" || this.phase === "arming") {
      const current = this.phase === "arming" ? this.armingMode : this.mode;
      if (mode === current) {
        return { ok: true, open: [] };
      }
      if (this.afterAck && !opts.pinOk) {
        this.publish();
        return { ok: false, open: [], reason: "pin" };
      }
      if (this.phase === "arming" && this.armingFrom !== "off" && mode === this.armingFrom) {
        this.cancelArming(source);
        return { ok: true, open: [] };
      }
      const fromOff = this.phase === "arming" && this.armingFrom === "off";
      if (mode !== "full" && !opts.pinOk && !fromOff) {
        this.publish();
        return { ok: false, open: [], reason: "pin" };
      }
    }
    const from = this.phase === "armed" ? this.mode : this.phase === "arming" ? this.armingFrom : "off";
    const open = this.openFor(mode);
    if (open.length && this.opts.openCheck === "refuse") {
      this.host.event("armingFailed", { mode, sensors: open, source });
      this.publish();
      return { ok: false, open };
    }
    this.clearTimers();
    this.stopOutputs();
    this.afterAck = false;
    this.bypassed.clear();
    this.armOpenIds = new Set(open.map((s) => s.id));
    this.armingFrom = from;
    if (open.length && this.opts.openCheck === "bypass") {
      open.forEach((s) => this.bypassed.add(s.id));
      this.host.event("openWarning", { mode, sensors: open, source, bypass: true });
    } else if (open.length && this.opts.openCheck === "warn") {
      this.host.event("openWarning", { mode, sensors: open, source });
    }
    const delay = this.exitDelay(mode);
    this.armingMode = mode;
    if (delay > 0) {
      this.mode = mode;
      this.phase = "arming";
      this.host.event("arming", { mode, source });
      this.startCountdown(delay, () => this.finishArming("delay", true));
    } else {
      this.mode = mode;
      this.finishArming(source);
    }
    return { ok: true, open };
  }
  /**
   * mode whose sensors are watched: during a change between armed modes the weaker of both, otherwise the mode
   */
  watchMode() {
    if (this.phase === "arming" && this.armingFrom !== "off") {
      return this.armingMode === "full" ? this.armingFrom : this.armingMode;
    }
    return this.mode;
  }
  /** acknowledged while armed: the next sensor alarms at once (until disarmed or armed anew with the PIN) */
  get acknowledged() {
    return this.afterAck;
  }
  /**
   * exit delay of a mode (s)
   *
   * @param mode the mode
   */
  exitDelay(mode) {
    return mode === "full" ? this.opts.exitDelayFull : mode === "perimeter" ? this.opts.exitDelayPerimeter : 0;
  }
  /**
   * cancel a running exit delay
   *
   * @param source who cancelled
   */
  cancelArming(source) {
    if (this.phase !== "arming") {
      return;
    }
    if (this.armingFrom === "off") {
      this.disarm(source);
      return;
    }
    this.clearTimers();
    this.mode = this.armingFrom;
    this.armingMode = this.armingFrom;
    this.armingFrom = "off";
    this.phase = "armed";
    this.armOpenIds.clear();
    this.publish();
  }
  /**
   * The exit delay is over (or skipped): armed
   *
   * @param source who armed
   * @param recheck the exit delay ran: check the contacts again (opened during the delay and still open)
   */
  finishArming(source = "delay", recheck = false) {
    this.clearTimers();
    this.mode = this.armingMode;
    this.phase = "armed";
    this.motionHits = [];
    const ev = this.mode === "full" ? "armedFull" : this.mode === "perimeter" ? "armedPerimeter" : "armedNight";
    this.host.event(ev, { mode: this.mode, source });
    if (recheck && this.opts.openCheck !== "ignore") {
      const opened = this.openFor(this.mode).filter((s) => !this.armOpenIds.has(s.id) && !this.bypassed.has(s.id));
      if (opened.length) {
        opened.forEach((s) => this.bypassed.add(s.id));
        this.host.event("openWarning", { mode: this.mode, sensors: opened, source, bypass: true });
      }
    }
    this.armOpenIds.clear();
    this.armingFrom = "off";
    this.publish();
  }
  /**
   * After a (re)start: danger detectors that are already active are reported (or alarm, when set so), and
   * contacts that are open while armed are reported and bypassed until closed - a change while the adapter was
   * not running would otherwise never be noticed.
   */
  checkAfterStart() {
    if (this.phase === "armed") {
      const open = this.openFor(this.mode).filter((s) => !this.bypassed.has(s.id));
      if (open.length) {
        open.forEach((s) => this.bypassed.add(s.id));
        this.host.event("openWarning", { mode: this.mode, sensors: open, source: "restart", bypass: true });
      }
    }
    for (const s of this.getSensors()) {
      if (s.circuit === "24h" && this.open.get(s.id)) {
        this.triggered(s);
      }
    }
    this.publish();
  }
  /**
   * restore after a restart: armed again without exit delay and without a notification
   *
   * @param mode mode that was armed before the restart
   */
  restore(mode) {
    if (mode === "off") {
      return;
    }
    this.mode = mode;
    this.armingMode = mode;
    this.phase = "armed";
    this.publish();
  }
  /**
   * restore after a restart during the exit delay: the exit delay starts again (nobody is armed in while inside)
   *
   * @param mode mode that was being armed
   * @param from mode armed before this exit delay ('off' when the system was not armed)
   */
  restoreArming(mode, from = "off") {
    if (mode === "off") {
      return;
    }
    if (from === mode) {
      this.restore(mode);
      return;
    }
    this.mode = mode;
    this.armingMode = mode;
    this.armingFrom = from;
    this.phase = "arming";
    this.startCountdown(this.exitDelay(mode), () => this.finishArming("delay", true));
  }
  /**
   * restore after a restart during the entry delay: the entry delay starts again - without the PIN it ends in the
   * alarm, as it would have without the restart
   *
   * @param mode armed mode
   * @param trigger name of the sensor that started the entry delay
   */
  restoreEntry(mode, trigger) {
    this.mode = mode;
    this.armingMode = mode;
    this.phase = "armed";
    const s = {
      id: "#entry",
      name: trigger || "Entry",
      circuit: "perimeter",
      delayed: true,
      invert: false,
      motion: false
    };
    this.startEntry(s);
    this.publish();
  }
  /**
   * restore after a restart during an alarm: the alarm stays until it is acknowledged, without a new notification
   *
   * @param mode mode that was armed before the restart ("off" for a 24 h or panic alarm)
   * @param trigger name of the sensor that triggered
   */
  restoreAlarm(mode, trigger) {
    this.mode = mode;
    this.armingMode = mode;
    this.phase = "alarm";
    this.alarmActive = true;
    this.dangerAlarm = mode === "off";
    this.lastTrigger = trigger;
    this.lastTriggerTime = this.host.now();
    this.publish();
  }
  // ---------- entry delay and alarm ----------
  /**
   * Starts the entry delay (silent alarm)
   *
   * @param s the delayed sensor
   */
  startEntry(s) {
    this.phase = "entry";
    this.lastTrigger = s.name;
    this.lastTriggerTime = this.host.now();
    this.host.event("entry", { mode: this.mode, sensor: s });
    this.startCountdown(this.opts.entryDelay, () => this.alarm(s));
  }
  /**
   * trigger the alarm (also used for panic)
   *
   * @param s triggering sensor
   * @param panic true for the panic button
   */
  alarm(s, panic = false) {
    if (this.phase !== "alarm") {
      this.alarmIds.clear();
      this.alarmNames = [];
      this.phaseBeforeAlarm = this.phase;
      this.dangerAlarm = false;
    }
    if (s.circuit === "24h") {
      this.dangerAlarm = true;
    }
    if (!this.alarmIds.has(s.id)) {
      this.alarmIds.add(s.id);
      this.alarmNames.push(s.name);
    }
    this.clearTimers();
    this.phase = "alarm";
    this.alarmActive = true;
    this.lastTrigger = s.name;
    this.lastTriggerTime = this.host.now();
    this.host.event("alarm", { mode: this.mode, sensor: s, panic, triggered: [...this.alarmNames] });
    this.startOutputs();
    this.publish();
  }
  /** alarm outputs on, for the alarm duration (0 = until acknowledged or disarmed) */
  startOutputs() {
    this.host.outputs(true);
    if (this.outputTimer) {
      this.host.clearTimer(this.outputTimer);
      this.outputTimer = null;
    }
    if (this.opts.alarmDuration > 0) {
      this.outputTimer = this.host.setTimer(() => {
        this.outputTimer = null;
        this.host.outputs(false);
      }, this.opts.alarmDuration * 1e3);
    }
  }
  /**
   * A further sensor during a running alarm: reported once per sensor, the alarm itself goes on unchanged
   *
   * @param s the sensor
   */
  more(s) {
    if (this.alarmIds.has(s.id)) {
      return;
    }
    this.alarmIds.add(s.id);
    this.alarmNames.push(s.name);
    this.host.event("alarmMore", { mode: this.mode, sensor: s, triggered: [...this.alarmNames] });
  }
  /**
   * Panic alarm, also when disarmed
   *
   * @param source name shown as trigger
   */
  panic(source) {
    this.alarm({ id: "panic", name: source, circuit: "24h", delayed: false, invert: false, motion: false }, true);
  }
  /**
   * acknowledge: outputs off, alarm flag off; the system stays armed
   *
   * @param source who acknowledged
   */
  ack(source) {
    if (!this.alarmActive && this.phase !== "alarm") {
      return;
    }
    this.stopOutputs();
    this.alarmActive = false;
    if (this.mode !== "off" && this.phaseBeforeAlarm === "arming") {
      this.phase = "arming";
      this.afterAck = false;
      this.host.event("alarmEnd", { mode: this.mode, source, acked: true });
      this.startCountdown(this.exitDelay(this.armingMode), () => this.finishArming("delay", true));
      this.publish();
      return;
    }
    this.phase = this.mode === "off" ? "disarmed" : "armed";
    this.afterAck = this.mode !== "off";
    this.host.event("alarmEnd", { mode: this.mode, source, acked: true });
    this.publish();
  }
  /**
   * Silences a running alarm: sirens, lamps and Echos off, as after the alarm duration - the alarm itself goes on
   * until it is acknowledged or disarmed (with "sound again" a further sensor sounds again)
   *
   * @returns false when no alarm runs
   */
  silence() {
    if (!this.alarmActive || this.phase !== "alarm") {
      return false;
    }
    if (this.outputTimer) {
      this.host.clearTimer(this.outputTimer);
      this.outputTimer = null;
    }
    this.host.outputs(false);
    return true;
  }
  /**
   * An entry delay or a burglary alarm is running that a person coming home may end - never an alarm of a
   * danger detector (smoke, water, gas) or of the panic button
   */
  presenceMayEnd() {
    if (this.phase === "entry") {
      return true;
    }
    return this.phase === "alarm" && this.alarmActive && !this.dangerAlarm;
  }
  /**
   * Disarms and ends a running alarm
   *
   * @param source who disarmed
   */
  disarm(source) {
    const hadAlarm = this.alarmActive || this.phase === "alarm";
    const wasOff = this.mode === "off" && this.phase === "disarmed";
    this.clearTimers();
    this.stopOutputs();
    this.alarmActive = false;
    this.dangerAlarm = false;
    this.afterAck = false;
    this.mode = "off";
    this.armingMode = "off";
    this.phase = "disarmed";
    this.motionHits = [];
    this.bypassed.clear();
    if (hadAlarm) {
      this.host.event("alarmEnd", { mode: "off", source });
    }
    if (!wasOff) {
      this.host.event("disarmed", { mode: "off", source });
    }
    this.publish();
  }
  // ---------- timers ----------
  /**
   * Countdown with a status update every second
   *
   * @param seconds length
   * @param done called at the end
   */
  startCountdown(seconds, done) {
    this.clearTimers();
    this.countdownEnd = this.host.now() + seconds * 1e3;
    this.countdownTimer = this.host.setTimer(() => {
      this.countdownTimer = null;
      done();
    }, seconds * 1e3);
    const tick = () => {
      this.publish();
      if (this.countdownTimer) {
        this.tickTimer = this.host.setTimer(tick, 1e3);
      }
    };
    tick();
  }
  /**
   * Stops the countdown
   */
  clearTimers() {
    if (this.countdownTimer) {
      this.host.clearTimer(this.countdownTimer);
    }
    if (this.tickTimer) {
      this.host.clearTimer(this.tickTimer);
    }
    this.countdownTimer = null;
    this.tickTimer = null;
    this.countdownEnd = 0;
  }
  /**
   * Switches lamps and sirens off
   */
  stopOutputs() {
    if (this.outputTimer) {
      this.host.clearTimer(this.outputTimer);
      this.outputTimer = null;
    }
    if (this.alarmActive || this.phase === "alarm") {
      this.host.outputs(false);
    }
  }
  /** stop everything (adapter unload) */
  destroy() {
    this.clearTimers();
    if (this.outputTimer) {
      this.host.clearTimer(this.outputTimer);
      this.outputTimer = null;
    }
  }
  // ---------- status ----------
  /**
   * Current status for the states and the panel
   */
  status() {
    const countdown = this.countdownEnd ? Math.max(0, Math.ceil((this.countdownEnd - this.host.now()) / 1e3)) : 0;
    const openAll = this.getSensors().filter((s) => this.open.get(s.id) && !s.motion && s.circuit !== "report");
    const bypassed = this.getSensors().filter((s) => this.bypassed.has(s.id));
    return {
      mode: this.mode,
      phase: this.phase,
      countdown,
      alarm: this.alarmActive,
      entry: this.phase === "entry",
      openContacts: openAll,
      readyFull: this.openFor("full").length === 0,
      readyPerimeter: this.openFor("perimeter").length === 0,
      lastTrigger: this.lastTrigger,
      lastTriggerTime: this.lastTriggerTime,
      bypassed,
      armingFrom: this.phase === "arming" ? this.armingFrom : "off"
    };
  }
  /**
   * Hands the status to the host
   */
  publish() {
    this.host.publish(this.status());
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  AlarmEngine,
  circuitActive,
  isOpenValue,
  isTiltedValue,
  isUnknownValue
});
//# sourceMappingURL=alarm.js.map
