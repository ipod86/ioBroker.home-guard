// Alarm logic: modes, exit and entry delay, open contacts, motion rule, alarm, panic, acknowledge.
// Pure logic - everything that touches ioBroker goes through the AlarmHost, so it can be tested with a fake clock.

export type Mode = 'off' | 'full' | 'perimeter' | 'night';
export type Phase = 'disarmed' | 'arming' | 'armed' | 'entry' | 'alarm';
export type Circuit = 'perimeter' | 'interior' | '24h' | 'report';

/** Events that can trigger notifications and actions */
export type AlarmEvent =
	| 'armedFull'
	| 'armedPerimeter'
	| 'armedNight'
	| 'arming'
	| 'disarmed'
	| 'armingFailed'
	| 'openWarning'
	| 'entry'
	| 'alarm'
	| 'alarmMore'
	| 'alarmEnd'
	| 'wrongPin'
	| 'sabotage'
	| 'hazard'
	| 'report';

export interface SensorDef {
	id: string;
	name: string;
	circuit: Circuit;
	delayed: boolean;
	invert: boolean;
	motion: boolean;
	/** 24 h sensors: only a message, message and speech, or a full alarm (sirens, lamps, actions) */
	hazard?: 'notify' | 'speech' | 'alarm';
	/** window handle: "tilted" is no alarm in perimeter and night protection (fully open still is) */
	tiltOk?: boolean;
}

export interface AlarmOptions {
	exitDelayFull: number; // s
	exitDelayPerimeter: number; // s
	armEarlyId: string;
	entryDelay: number; // s
	/** open contacts when arming: refuse, warn, ignore, or bypass them until they are closed */
	openCheck: 'refuse' | 'warn' | 'ignore' | 'bypass';
	alarmDuration: number; // s
	/** after the alarm duration: further movement or a further sensor starts the outputs again for one more alarm duration */
	retrigger?: boolean;
	motionCount: number;
	motionWindowSec: number;
	/** report-only sensors: only while armed, or always */
	reportWhen?: 'armed' | 'always';
}

export interface AlarmHost {
	now(): number;
	setTimer(fn: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
	/** writes the status states (mode, phase, countdown, open contacts, ...) */
	publish(status: AlarmStatus): void;
	/** an event happened: notifications, actions, logbook */
	event(event: AlarmEvent, info: EventInfo): void;
	/** the alarm outputs (lamps, sirens) on or off */
	outputs(on: boolean): void;
}

export interface EventInfo {
	mode?: Mode;
	sensor?: SensorDef;
	sensors?: SensorDef[];
	source?: string;
	panic?: boolean;
	/** openWarning: the open contacts are bypassed until they are closed */
	bypass?: boolean;
	/** alarmEnd: the alarm was acknowledged - outputs off, the system stays armed */
	acked?: boolean;
	/** alarm, alarmMore: names of all sensors that triggered during this alarm, the first one first */
	triggered?: string[];
}

export interface ArmResult {
	ok: boolean;
	open: SensorDef[];
	/** why arming was refused: a running alarm, a running entry delay, or a weaker mode without the PIN */
	reason?: 'alarm' | 'entry' | 'pin';
}

export interface AlarmStatus {
	mode: Mode;
	phase: Phase;
	countdown: number;
	alarm: boolean;
	entry: boolean;
	openContacts: SensorDef[];
	readyFull: boolean;
	readyPerimeter: boolean;
	lastTrigger: string;
	lastTriggerTime: number;
	/** open contacts left out at arming, watched again as soon as they are closed */
	bypassed: SensorDef[];
	/** during an exit delay: the mode armed before ('off' when the system was not armed) */
	armingFrom: Mode;
}

const OPEN_WORDS = ['true', 'open', 'opened', 'on', '1', '2', 'tilted', 'offen', 'gekippt', 'auf'];
const CLOSED_WORDS = ['false', 'closed', 'close', 'off', '0', 'zu', 'geschlossen'];

/**
 * Is the value of a sensor unknown? No value (null - e.g. after re-pairing or while the device is not reachable),
 * not a number, or a text that means neither open nor closed. Such a sensor is neither "open" nor "closed":
 * it never triggers by itself, but it is reported when arming, like an open contact.
 *
 * @param val state value
 */
export function isUnknownValue(val: unknown): boolean {
	if (typeof val === 'boolean') {
		return false;
	}
	if (typeof val === 'number') {
		return !Number.isFinite(val);
	}
	if (typeof val === 'string') {
		const v = val.trim().toLowerCase();
		return !OPEN_WORDS.includes(v) && !CLOSED_WORDS.includes(v);
	}
	return true;
}

/**
 * Does a value mean "open" / "triggered"? Numbers > 0 (WINDOW_STATE 1 = tilted, 2 = open), strings like open/true/1.
 * An unknown value (see isUnknownValue) is never "open" - also not for inverted sensors.
 *
 * @param val state value
 * @param invert the sensor reports open as false
 */
export function isOpenValue(val: unknown, invert = false): boolean {
	if (isUnknownValue(val)) {
		return false;
	}
	let open: boolean;
	if (typeof val === 'boolean') {
		open = val;
	} else if (typeof val === 'number') {
		open = val > 0;
	} else {
		open = OPEN_WORDS.includes(String(val).trim().toLowerCase());
	}
	return invert ? !open : open;
}

/**
 * Is a value "tilted"? Window handles (Homematic WINDOW_STATE, rotary handles): 0 = closed, 1 = tilted, 2 = open
 *
 * @param val state value
 */
export function isTiltedValue(val: unknown): boolean {
	if (typeof val === 'number') {
		return val === 1;
	}
	if (typeof val === 'string') {
		return ['tilted', 'gekippt'].includes(val.trim().toLowerCase());
	}
	return false;
}

/**
 * Which circuits trigger in which mode
 *
 * @param circuit circuit of the sensor
 * @param mode current mode
 */
export function circuitActive(circuit: Circuit, mode: Mode): boolean {
	if (circuit === '24h') {
		return true;
	}
	if (circuit === 'report') {
		return false; // report-only sensors never trigger the alarm and never block arming
	}
	if (mode === 'off') {
		return false;
	}
	if (circuit === 'perimeter') {
		return true;
	}
	return mode === 'full';
}

/**
 * Alarm logic: modes, delays, triggers and outputs
 */
export class AlarmEngine {
	mode: Mode = 'off';
	phase: Phase = 'disarmed';
	private sensors = new Map<string, SensorDef>();
	private open = new Map<string, boolean>();
	private tilted = new Map<string, boolean>();
	/** sensors without a usable value (null, unknown text) - reported at arming like open contacts */
	private unknown = new Set<string>();
	/** contacts already reported (or bypassed) when arming started - not reported again at the end of the exit delay */
	private armOpenIds = new Set<string>();
	/** open contacts bypassed at arming (openCheck "bypass") until they are closed */
	private bypassed = new Set<string>();
	private countdownEnd = 0;
	private countdownTimer: unknown = null;
	private tickTimer: unknown = null;
	private outputTimer: unknown = null;
	private motionHits: {
		id: string;
		ts: number;
	}[] = [];
	private armingMode: Mode = 'off';
	/** last value of the early-arming contact when it is not a monitored sensor (undefined: not seen yet) */
	private earlyOpen: boolean | undefined;
	/** ID of the sensor the last sabotage event was raised for (the host does not report it twice) */
	lastSabotage = '';
	/** mode before the running exit delay: 'off', or the armed mode that is being changed to a stronger one */
	private armingFrom: Mode = 'off';
	/** phase before the running alarm (an alarm during the exit delay returns to the exit delay when acknowledged) */
	private phaseBeforeAlarm: Phase = 'disarmed';
	private lastTrigger = '';
	private lastTriggerTime = 0;
	private alarmActive = false;
	/** the running alarm was (also) started by a danger detector or the panic button (24 h circuit) */
	private dangerAlarm = false;
	/** alarm acknowledged while armed: the same incident - a further sensor alarms at once, without entry delay */
	private afterAck = false;
	/** sensors that triggered during the running alarm (ids and names, the first one first) */
	private alarmIds = new Set<string>();
	private alarmNames: string[] = [];
	/** report-only sensors switched on (state control.report) */
	reportOn = true;

	/**
	 * Creates the engine
	 *
	 * @param host access to timers, states and notifications
	 * @param opts delays and rules
	 */
	constructor(
		private host: AlarmHost,
		public opts: AlarmOptions,
	) {}

	// ---------- sensors ----------

	/**
	 * Sets the monitored sensors and their current values
	 *
	 * @param list the sensors
	 * @param values current values by state ID
	 */
	setSensors(list: SensorDef[], values: Record<string, unknown>): void {
		this.sensors = new Map(list.map(s => [s.id, s]));
		this.open = new Map(list.map(s => [s.id, isOpenValue(values[s.id], s.invert)]));
		this.tilted = new Map(list.map(s => [s.id, isTiltedValue(values[s.id])]));
		this.unknown = new Set(list.filter(s => isUnknownValue(values[s.id])).map(s => s.id));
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
	getSensors(): SensorDef[] {
		return [...this.sensors.values()];
	}

	/**
	 * open contacts that matter for a mode (motion detectors never block arming)
	 *
	 * @param mode mode to check
	 */
	openFor(mode: Mode): SensorDef[] {
		return this.getSensors().filter(
			s =>
				(this.isOpen(s, mode) || this.unknown.has(s.id)) &&
				!s.motion &&
				s.circuit !== '24h' &&
				circuitActive(s.circuit, mode),
		);
	}

	/**
	 * sensors without a usable value (null or an unknown text)
	 */
	unknownSensors(): SensorDef[] {
		return this.getSensors().filter(s => this.unknown.has(s.id));
	}

	/**
	 * has a sensor no usable value?
	 *
	 * @param id state ID of the sensor
	 */
	isUnknown(id: string): boolean {
		return this.unknown.has(id);
	}

	/**
	 * open as far as the alarm is concerned: a tilted window with "tilted is fine" counts as closed at home
	 * (perimeter and night protection), but as open in full protection
	 *
	 * @param s the sensor
	 * @param mode mode to judge for
	 */
	private isOpen(s: SensorDef, mode: Mode): boolean {
		if (!this.open.get(s.id)) {
			return false;
		}
		return !(s.tiltOk && this.tilted.get(s.id) && mode !== 'full');
	}

	/**
	 * a sensor value changed
	 *
	 * @param id state ID of the sensor
	 * @param val new value
	 */
	sensorChanged(id: string, val: unknown): void {
		const s = this.sensors.get(id);
		if (!s) {
			// the early-arming contact (e.g. front door) need not be a monitored sensor: closing it during the
			// exit delay arms at once
			if (id === this.opts.armEarlyId && !isUnknownValue(val)) {
				const open = isOpenValue(val);
				// only a change from open to closed - a device sending "closed" again (polling) is no closing door
				if (this.phase === 'arming' && this.earlyOpen === true && !open) {
					this.earlyOpen = open;
					this.finishArming('delay', true);
					return;
				}
				this.earlyOpen = open;
			}
			return;
		}
		const wasUnknown = this.unknown.has(id);
		// judged by the mode that is really watched (during a change of mode: the weaker one, e.g. "tilted is fine")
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
		// a bypassed contact is watched again as soon as it is closed
		if (!now && !this.unknown.has(id) && this.bypassed.delete(id)) {
			this.publish();
		}
		// close the early-arming contact (e.g. front door) while the exit delay runs: armed at once
		if (this.phase === 'arming' && id === this.opts.armEarlyId && was && !now) {
			this.finishArming('delay', true);
			return;
		}
		// a watched sensor loses its value while armed (unreachable, jammed, re-paired): reported as sabotage
		if (
			!wasUnknown &&
			this.unknown.has(id) &&
			this.mode !== 'off' &&
			(this.phase === 'armed' || this.phase === 'entry') &&
			s.circuit !== 'report' &&
			(s.circuit === '24h' || circuitActive(s.circuit, this.mode))
		) {
			this.lastSabotage = id;
			this.host.event('sabotage', { mode: this.mode, sensors: [s] });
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
	private triggered(s: SensorDef): void {
		if (s.circuit === 'report') {
			// report-only (garden gate, letter box, shed): a message, never an alarm
			if (this.reportOn && (this.opts.reportWhen === 'always' || this.mode !== 'off')) {
				this.host.event('report', { mode: this.mode, sensor: s });
			}
			return;
		}
		if (s.circuit === '24h') {
			// danger detectors (smoke, water, gas): a full alarm only when set so, otherwise a danger message
			if (s.hazard === 'alarm') {
				this.alarm(s);
			} else {
				this.lastTrigger = s.name;
				this.lastTriggerTime = this.host.now();
				this.host.event('hazard', { mode: this.mode, sensor: s });
			}
			return;
		}
		if (this.phase === 'alarm') {
			// alarm already running: further sensors are collected and reported once each (where is the burglar?)
			if (this.mode !== 'off' && circuitActive(s.circuit, this.mode) && !this.bypassed.has(s.id)) {
				this.more(s);
				// sirens already silent after the alarm duration (not acknowledged): any further movement or
				// sensor - the same one again too - sounds again for one more alarm duration, when set so
				if (
					this.opts.retrigger &&
					this.opts.alarmDuration > 0 &&
					this.outputTimer === null &&
					this.alarmActive
				) {
					this.startOutputs();
				}
			}
			return;
		}
		// during the exit delay of a change between armed modes, the weaker of both modes stays watched
		const changing = this.phase === 'arming' && this.armingFrom !== 'off';
		if (this.phase !== 'armed' && this.phase !== 'entry' && !changing) {
			return; // disarmed or exit delay running
		}
		if (changing && s.delayed) {
			return; // the delayed way out (front door) is free during the exit delay - the owner is leaving
		}
		const watchMode = this.watchMode();
		if (!circuitActive(s.circuit, watchMode)) {
			return;
		}
		if (this.bypassed.has(s.id)) {
			return; // left out at arming because it was open - watched again once it is closed
		}
		// entry delay running: inside sensors follow (walking to the panel past motion detectors is no alarm)
		if (this.phase === 'entry' && s.circuit === 'interior') {
			return;
		}
		if (s.motion && this.opts.motionCount > 1) {
			const t = this.host.now();
			const windowMs = this.opts.motionWindowSec * 1000;
			this.motionHits = this.motionHits.filter(h => t - h.ts <= windowMs && h.id !== s.id);
			this.motionHits.push({ id: s.id, ts: t });
			if (this.motionHits.length < this.opts.motionCount) {
				return; // one detector alone (cat, curtain) is not yet an alarm
			}
			this.motionHits = [];
		}
		if (s.delayed && this.opts.entryDelay > 0 && !this.afterAck) {
			if (this.phase === 'armed') {
				this.startEntry(s);
			}
			return; // already in the entry delay: the countdown keeps running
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
	arm(mode: Mode, source: string, opts: { pinOk?: boolean } = {}): ArmResult {
		if (mode === 'off') {
			this.disarm(source);
			return { ok: true, open: [] };
		}
		// a running alarm or entry delay is ended by acknowledging / disarming (with the PIN when set) - never by
		// arming: otherwise a burglar at a wall panel could silence the sirens or stop the entry countdown
		if (this.alarmActive || this.phase === 'alarm') {
			this.publish();
			return { ok: false, open: [], reason: 'alarm' };
		}
		if (this.phase === 'entry') {
			this.publish();
			return { ok: false, open: [], reason: 'entry' };
		}
		if (this.phase === 'armed' || this.phase === 'arming') {
			const current = this.phase === 'arming' ? this.armingMode : this.mode;
			if (mode === current) {
				return { ok: true, open: [] }; // already armed / arming in this mode: nothing changes (double tap)
			}
			// right after an acknowledge without PIN: any change of mode needs the PIN - otherwise the person at the
			// panel could free the front door with "full" and get an entry delay again
			if (this.afterAck && !opts.pinOk) {
				this.publish();
				return { ok: false, open: [], reason: 'pin' };
			}
			if (this.phase === 'arming' && this.armingFrom !== 'off' && mode === this.armingFrom) {
				this.cancelArming(source); // back to the mode armed before: at once, without a new exit delay
				return { ok: true, open: [] };
			}
			// changing an armed mode: to full protection (stronger) is fine, anything weaker needs the PIN -
			// not during an exit delay from "off" (nothing is armed yet, cancelling needs no PIN either)
			const fromOff = this.phase === 'arming' && this.armingFrom === 'off';
			if (mode !== 'full' && !opts.pinOk && !fromOff) {
				this.publish();
				return { ok: false, open: [], reason: 'pin' };
			}
		}
		const from: Mode = this.phase === 'armed' ? this.mode : this.phase === 'arming' ? this.armingFrom : 'off';
		const open = this.openFor(mode);
		if (open.length && this.opts.openCheck === 'refuse') {
			this.host.event('armingFailed', { mode, sensors: open, source });
			this.publish();
			return { ok: false, open };
		}
		this.clearTimers();
		this.stopOutputs();
		this.afterAck = false;
		this.bypassed.clear();
		this.armOpenIds = new Set(open.map(s => s.id));
		this.armingFrom = from;
		if (open.length && this.opts.openCheck === 'bypass') {
			open.forEach(s => this.bypassed.add(s.id));
			this.host.event('openWarning', { mode, sensors: open, source, bypass: true });
		} else if (open.length && this.opts.openCheck === 'warn') {
			this.host.event('openWarning', { mode, sensors: open, source });
		}
		const delay = this.exitDelay(mode);
		this.armingMode = mode;
		if (delay > 0) {
			this.mode = mode;
			this.phase = 'arming';
			this.host.event('arming', { mode, source });
			this.startCountdown(delay, () => this.finishArming('delay', true));
		} else {
			this.mode = mode;
			this.finishArming(source);
		}
		return { ok: true, open };
	}

	/**
	 * mode whose sensors are watched: during a change between armed modes the weaker of both, otherwise the mode
	 */
	private watchMode(): Mode {
		if (this.phase === 'arming' && this.armingFrom !== 'off') {
			return this.armingMode === 'full' ? this.armingFrom : this.armingMode;
		}
		return this.mode;
	}

	/** acknowledged while armed: the next sensor alarms at once (until disarmed or armed anew with the PIN) */
	get acknowledged(): boolean {
		return this.afterAck;
	}

	/**
	 * exit delay of a mode (s)
	 *
	 * @param mode the mode
	 */
	private exitDelay(mode: Mode): number {
		return mode === 'full' ? this.opts.exitDelayFull : mode === 'perimeter' ? this.opts.exitDelayPerimeter : 0;
	}

	/**
	 * cancel a running exit delay
	 *
	 * @param source who cancelled
	 */
	cancelArming(source: string): void {
		if (this.phase !== 'arming') {
			return;
		}
		if (this.armingFrom === 'off') {
			this.disarm(source); // the system was not armed before: cancelling only stops the exit delay
			return;
		}
		// a change to a stronger mode is cancelled: back to the mode that was armed before - never disarmed
		this.clearTimers();
		this.mode = this.armingFrom;
		this.armingMode = this.armingFrom;
		this.armingFrom = 'off';
		this.phase = 'armed';
		this.armOpenIds.clear();
		this.publish();
	}

	/**
	 * The exit delay is over (or skipped): armed
	 *
	 * @param source who armed
	 * @param recheck the exit delay ran: check the contacts again (opened during the delay and still open)
	 */
	private finishArming(source = 'delay', recheck = false): void {
		this.clearTimers();
		this.mode = this.armingMode;
		this.phase = 'armed';
		this.motionHits = [];
		const ev = this.mode === 'full' ? 'armedFull' : this.mode === 'perimeter' ? 'armedPerimeter' : 'armedNight';
		this.host.event(ev, { mode: this.mode, source });
		if (recheck && this.opts.openCheck !== 'ignore') {
			// opened during the exit delay and still open: such a contact could never trigger (no further change),
			// so it is reported and watched again as soon as it is closed
			const opened = this.openFor(this.mode).filter(s => !this.armOpenIds.has(s.id) && !this.bypassed.has(s.id));
			if (opened.length) {
				opened.forEach(s => this.bypassed.add(s.id));
				this.host.event('openWarning', { mode: this.mode, sensors: opened, source, bypass: true });
			}
		}
		this.armOpenIds.clear();
		this.armingFrom = 'off';
		this.publish();
	}

	/**
	 * After a (re)start: danger detectors that are already active are reported (or alarm, when set so), and
	 * contacts that are open while armed are reported and bypassed until closed - a change while the adapter was
	 * not running would otherwise never be noticed.
	 */
	checkAfterStart(): void {
		// contacts first: a danger alarm below changes the phase
		if (this.phase === 'armed') {
			const open = this.openFor(this.mode).filter(s => !this.bypassed.has(s.id));
			if (open.length) {
				open.forEach(s => this.bypassed.add(s.id));
				this.host.event('openWarning', { mode: this.mode, sensors: open, source: 'restart', bypass: true });
			}
		}
		for (const s of this.getSensors()) {
			if (s.circuit === '24h' && this.open.get(s.id)) {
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
	restore(mode: Mode): void {
		if (mode === 'off') {
			return;
		}
		this.mode = mode;
		this.armingMode = mode;
		this.phase = 'armed';
		this.publish();
	}

	/**
	 * restore after a restart during the exit delay: the exit delay starts again (nobody is armed in while inside)
	 *
	 * @param mode mode that was being armed
	 * @param from mode armed before this exit delay ('off' when the system was not armed)
	 */
	restoreArming(mode: Mode, from: Mode = 'off'): void {
		if (mode === 'off') {
			return;
		}
		if (from === mode) {
			this.restore(mode); // it was armed in this mode before - armed again, no unwatched exit delay
			return;
		}
		this.mode = mode;
		this.armingMode = mode;
		this.armingFrom = from;
		this.phase = 'arming';
		this.startCountdown(this.exitDelay(mode), () => this.finishArming('delay', true));
	}

	/**
	 * restore after a restart during the entry delay: the entry delay starts again - without the PIN it ends in the
	 * alarm, as it would have without the restart
	 *
	 * @param mode armed mode
	 * @param trigger name of the sensor that started the entry delay
	 */
	restoreEntry(mode: Mode, trigger: string): void {
		this.mode = mode;
		this.armingMode = mode;
		this.phase = 'armed';
		const s: SensorDef = {
			id: '#entry',
			name: trigger || 'Entry',
			circuit: 'perimeter',
			delayed: true,
			invert: false,
			motion: false,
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
	restoreAlarm(mode: Mode, trigger: string): void {
		this.mode = mode;
		this.armingMode = mode;
		this.phase = 'alarm';
		this.alarmActive = true;
		// after a restart the trigger is not known any more: a 24 h or panic alarm restarts with mode "off"
		this.dangerAlarm = mode === 'off';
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
	private startEntry(s: SensorDef): void {
		this.phase = 'entry';
		this.lastTrigger = s.name;
		this.lastTriggerTime = this.host.now();
		this.host.event('entry', { mode: this.mode, sensor: s });
		this.startCountdown(this.opts.entryDelay, () => this.alarm(s));
	}

	/**
	 * trigger the alarm (also used for panic)
	 *
	 * @param s triggering sensor
	 * @param panic true for the panic button
	 */
	alarm(s: SensorDef, panic = false): void {
		if (this.phase !== 'alarm') {
			this.alarmIds.clear();
			this.alarmNames = [];
			this.phaseBeforeAlarm = this.phase;
			this.dangerAlarm = false;
		}
		if (s.circuit === '24h') {
			this.dangerAlarm = true;
		}
		if (!this.alarmIds.has(s.id)) {
			this.alarmIds.add(s.id);
			this.alarmNames.push(s.name);
		}
		this.clearTimers();
		this.phase = 'alarm';
		this.alarmActive = true;
		this.lastTrigger = s.name;
		this.lastTriggerTime = this.host.now();
		this.host.event('alarm', { mode: this.mode, sensor: s, panic, triggered: [...this.alarmNames] });
		this.startOutputs();
		this.publish();
	}

	/** alarm outputs on, for the alarm duration (0 = until acknowledged or disarmed) */
	private startOutputs(): void {
		this.host.outputs(true);
		// a second trigger (panic, danger detector) during the alarm: one running time only, the old one must not
		// switch the outputs off early later
		if (this.outputTimer) {
			this.host.clearTimer(this.outputTimer);
			this.outputTimer = null;
		}
		if (this.opts.alarmDuration > 0) {
			this.outputTimer = this.host.setTimer(() => {
				this.outputTimer = null;
				this.host.outputs(false);
			}, this.opts.alarmDuration * 1000);
		}
	}

	/**
	 * A further sensor during a running alarm: reported once per sensor, the alarm itself goes on unchanged
	 *
	 * @param s the sensor
	 */
	private more(s: SensorDef): void {
		if (this.alarmIds.has(s.id)) {
			return;
		}
		this.alarmIds.add(s.id);
		this.alarmNames.push(s.name);
		this.host.event('alarmMore', { mode: this.mode, sensor: s, triggered: [...this.alarmNames] });
	}

	/**
	 * Panic alarm, also when disarmed
	 *
	 * @param source name shown as trigger
	 */
	panic(source: string): void {
		this.alarm({ id: 'panic', name: source, circuit: '24h', delayed: false, invert: false, motion: false }, true);
	}

	/**
	 * acknowledge: outputs off, alarm flag off; the system stays armed
	 *
	 * @param source who acknowledged
	 */
	ack(source: string): void {
		if (!this.alarmActive && this.phase !== 'alarm') {
			return;
		}
		this.stopOutputs();
		this.alarmActive = false;
		if (this.mode !== 'off' && this.phaseBeforeAlarm === 'arming') {
			// the alarm came during the exit delay (panic, danger detector): the exit delay starts again,
			// whoever is still inside can leave - armed only at its end
			this.phase = 'arming';
			this.afterAck = false;
			this.host.event('alarmEnd', { mode: this.mode, source, acked: true });
			this.startCountdown(this.exitDelay(this.armingMode), () => this.finishArming('delay', true));
			this.publish();
			return;
		}
		this.phase = this.mode === 'off' ? 'disarmed' : 'armed';
		// still armed: whoever acknowledged is maybe not the owner - the next sensor alarms without entry delay
		this.afterAck = this.mode !== 'off';
		this.host.event('alarmEnd', { mode: this.mode, source, acked: true });
		this.publish();
	}

	/**
	 * Silences a running alarm: sirens, lamps and Echos off, as after the alarm duration - the alarm itself goes on
	 * until it is acknowledged or disarmed (with "sound again" a further sensor sounds again)
	 *
	 * @returns false when no alarm runs
	 */
	silence(): boolean {
		if (!this.alarmActive || this.phase !== 'alarm') {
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
	presenceMayEnd(): boolean {
		if (this.phase === 'entry') {
			return true;
		}
		return this.phase === 'alarm' && this.alarmActive && !this.dangerAlarm;
	}

	/**
	 * Disarms and ends a running alarm
	 *
	 * @param source who disarmed
	 */
	disarm(source: string): void {
		const hadAlarm = this.alarmActive || this.phase === 'alarm';
		const wasOff = this.mode === 'off' && this.phase === 'disarmed';
		this.clearTimers();
		this.stopOutputs();
		this.alarmActive = false;
		this.dangerAlarm = false;
		this.afterAck = false;
		this.mode = 'off';
		this.armingMode = 'off';
		this.phase = 'disarmed';
		this.motionHits = [];
		this.bypassed.clear();
		if (hadAlarm) {
			this.host.event('alarmEnd', { mode: 'off', source });
		}
		if (!wasOff) {
			this.host.event('disarmed', { mode: 'off', source });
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
	private startCountdown(seconds: number, done: () => void): void {
		this.clearTimers();
		this.countdownEnd = this.host.now() + seconds * 1000;
		this.countdownTimer = this.host.setTimer(() => {
			this.countdownTimer = null;
			done();
		}, seconds * 1000);
		const tick = (): void => {
			this.publish();
			if (this.countdownTimer) {
				this.tickTimer = this.host.setTimer(tick, 1000);
			}
		};
		tick();
	}

	/**
	 * Stops the countdown
	 */
	private clearTimers(): void {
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
	private stopOutputs(): void {
		if (this.outputTimer) {
			this.host.clearTimer(this.outputTimer);
			this.outputTimer = null;
		}
		if (this.alarmActive || this.phase === 'alarm') {
			this.host.outputs(false);
		}
	}

	/** stop everything (adapter unload) */
	destroy(): void {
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
	status(): AlarmStatus {
		const countdown = this.countdownEnd ? Math.max(0, Math.ceil((this.countdownEnd - this.host.now()) / 1000)) : 0;
		const openAll = this.getSensors().filter(s => this.open.get(s.id) && !s.motion && s.circuit !== 'report');
		const bypassed = this.getSensors().filter(s => this.bypassed.has(s.id));
		return {
			mode: this.mode,
			phase: this.phase,
			countdown,
			alarm: this.alarmActive,
			entry: this.phase === 'entry',
			openContacts: openAll,
			readyFull: this.openFor('full').length === 0,
			readyPerimeter: this.openFor('perimeter').length === 0,
			lastTrigger: this.lastTrigger,
			lastTriggerTime: this.lastTriggerTime,
			bypassed,
			armingFrom: this.phase === 'arming' ? this.armingFrom : 'off',
		};
	}

	/**
	 * Hands the status to the host
	 */
	private publish(): void {
		this.host.publish(this.status());
	}
}
