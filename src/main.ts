/*
 * Home Guard – alarm system & presence simulation for ioBroker
 */
import * as utils from '@iobroker/adapter-core';
import {
	type ArmResult,
	AlarmEngine,
	isOpenValue,
	type AlarmEvent,
	type AlarmStatus,
	type EventInfo,
	type Mode,
	type SensorDef,
} from './lib/alarm';
import {
	atMinutes,
	Learner,
	SimRunner,
	eveningKey,
	eveningNoon,
	planEvening,
	type LampType,
	type PlanStep,
	type SimLamp,
} from './lib/simulation';
import type { EchoRow, SimLampRow } from './lib/adapter-config';
import { WIZARD_DEFAULTS, bestEnum, nextStep, type EnumInfo, type ScanKind } from './lib/wizard';
import { findSensors, sameDevices, sensorNote, type FinderObject, type FoundCircuit } from './lib/finder';
import { polarState, sunTimes } from './lib/sun';
import { texts, type Texts } from './lib/texts';
import { loadTr, trEn, type Tr } from './lib/i18n';
import { join } from 'node:path';
import { MESSENGERS, adapterOf, listMessengers, sendToMessenger, type MessengerRow } from './lib/messengers';
import { PASSWORD_MARK, fetchSnapshot, type CameraRow } from './lib/camera';
import {
	TelegramPanel,
	isMenuWord,
	parseRequest,
	tgTexts,
	type TgAction,
	type TgResult,
	type TgStatus,
} from './lib/telegram';

// box under "Alarm also to the ioBroker notifications" (translated through admin/i18n)
const NM_MISSING =
	'The "notification-manager" adapter is not installed. Without it alarms only appear in the bell of the admin and go to no messenger. Install it under "Adapters" and set up the messengers there.';
const NM_STOPPED =
	'The "notification-manager" adapter is installed but not running. Start the instance so that alarms are forwarded.';
const NM_OK =
	'The "notification-manager" adapter is installed and running. Which messengers get the alarms is set in its settings.';

const MODES: Mode[] = ['off', 'full', 'perimeter', 'night'];
type LightSwitch = 'eveningOn' | 'eveningOff' | 'morningOn' | 'morningOff';
const LIGHT_SWITCHES: LightSwitch[] = ['eveningOn', 'eveningOff', 'morningOn', 'morningOff'];
/** former settings of the instance configuration, taken over once by a new instance */
const LIGHT_CONFIG: Record<LightSwitch, string> = {
	eveningOn: 'eveningLightOn',
	eveningOff: 'eveningLightOff',
	morningOn: 'morningLightOn',
	morningOff: 'morningLightOff',
};
/**
 * roles of a row of the lamp table
 *
 * @param row table row
 */
function rowRoles(row: SimLampRow): Set<LampType> {
	if (row.type === 'device') {
		return new Set<LampType>(['device']);
	}
	if (row.type && row.type !== 'lamp') {
		return new Set<LampType>([row.type]); // not migrated yet
	}
	const roles = new Set<LampType>();
	for (const r of ['evening', 'morning', 'visit', 'bedtime'] as const) {
		if (row[r]) {
			roles.add(r);
		}
	}
	return roles;
}

/**
 * sounds for the alarm on an Echo: ids of the Amazon routine sounds (alexa2 Commands.sound).
 * An <audio> tag in SSML is silently dropped by Amazon outside of skills - only the routine sounds really play.
 */
const ECHO_SOUNDS: Record<string, string> = {
	bell: 'bell_02',
	siren: 'amzn_sfx_scifi_alarm_04',
	horn: 'air_horn_03',
};

/** replacement sounds, in this order, when Amazon no longer offers the chosen one */
const ECHO_SOUND_FALLBACK = [
	'amzn_sfx_scifi_alarm_04',
	'amzn_sfx_scifi_alarm_01',
	'air_horn_03',
	'buzzers_pistols_01',
	'bell_02',
];

/** sounds per alarm round on an Echo: before the announcement and after it */
const ECHO_SOUNDS_BEFORE = 3;
const ECHO_SOUNDS_AFTER = 3;
/** estimated length of one sound and of the spoken text, to start the next round right after the last one */
const ECHO_SOUND_SECS = 4;
const ECHO_SPEAK_SECS_PER_CHAR = 0.08;

/**
 * Time window, how often and how long of a device row (simulation table or Echo)
 *
 * @param row the row
 * @param row.window time window
 * @param row.times own times "HH:MM-HH:MM"
 * @param row.count how often
 * @param row.dur how long "min-max"
 */
function deviceWindow(row: {
	window?: string;
	times?: string;
	count?: number | string;
	dur?: string;
}): Partial<SimLamp> {
	const out: Partial<SimLamp> = {};
	if (row.window === 'day' || row.window === 'custom') {
		out.window = row.window;
	}
	const t = /^\s*(\d{1,2}:\d{2})\s*[-–]\s*(\d{1,2}:\d{2})\s*$/.exec(String(row.times || ''));
	if (out.window === 'custom' && t) {
		out.from = t[1];
		out.to = t[2];
	}
	// how often: a number, or "1-3" = a random number of runs each day
	const c = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(String(row.count ?? ''));
	if (c && Number(c[1]) >= 1) {
		out.count = Math.min(5, Number(c[1]));
		if (c[2]) {
			out.countMax = Math.min(5, Math.max(out.count, Number(c[2])));
		}
	}
	const d = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(String(row.dur || ''));
	if (d) {
		out.durMin = Math.max(5, Number(d[1]));
		out.durMax = Math.max(out.durMin, Number(d[2] ?? d[1]));
	}
	return out;
}

/**
 * Minutes after midnight of a time, or -1
 *
 * @param hm "HH:MM"
 */
function hmMin(hm: string | undefined): number {
	const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || '').trim());
	return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
}

const LEARN_IGNORE = /^system\.adapter\.(javascript|scenes|node-red|home-guard)\./;
/** a confirmation within this time after a command belongs to that command (ms) */
const LEARN_CMD_WINDOW = 120000;

interface LampOut {
	id: string;
	prev: ioBroker.StateValue;
	on: ioBroker.StateValue;
	off: ioBroker.StateValue;
}

/**
 * Home Guard adapter
 */
class HomeGuard extends utils.Adapter {
	private T: Texts = texts('en');
	private sysLang = 'en';
	/** texts shown in the admin, in the system language */
	private tr: Tr = trEn;
	private lat = 51;
	private lon = 10;
	private alarm!: AlarmEngine;
	private sim!: SimRunner;
	private evening!: SimRunner;
	private eveningLogged = '';
	private learner = new Learner();
	private sensorIds = new Set<string>();
	/** outer-skin sensors ignored at home (perimeter/night): name, inverted, last open state - for the info log */
	private homeIgnored = new Map<string, { name: string; invert: boolean; open: boolean }>();
	private presenceIds: string[] = [];
	private presenceVals = new Map<string, boolean>();
	private personOf = new Map<string, string>();
	private autoArm = true;
	private simLamps: SimLamp[] = [];
	private simLampVals = new Map<string, boolean>();
	/** last confirmed (ack=true) value per lamp - learning compares with this, not with the last written one */
	private confirmedVals = new Map<string, boolean>();
	/** last command (ack=false) per lamp: who sent it - the confirmation that follows is learned as that sender */
	private lastCmd = new Map<string, { from: string; on: boolean; ts: number }>();
	private learnFrom = new Map<string, string>(); // learn source state -> simulation lamp
	private learnFromVals = new Map<string, boolean>();
	/** Echos of the simulation: lamp ID (Player.currentState) -> row */
	private echoSim = new Map<string, EchoRow>();
	/** alarm on the Echos: repeat timer, end time, text of the alarm */
	private echoAlarmTimer: ioBroker.Timeout | undefined;
	/** sound per Echo during an alarm (checked once against the list of alexa2) */
	private echoAlarmSound = new Map<string, string>();
	/** missing sounds already reported in the log */
	private echoSoundWarned = new Set<string>();
	private echoAlarmUntil = 0;
	/** counts the Echo alarms, so a round of an earlier alarm stops as soon as a new one starts or it is switched off */
	private echoAlarmRun = 0;
	private echoAlarmText = '';
	/** volume of the Echos before the alarm, set again when it ends */
	private echoVolBefore = new Map<string, number>();
	/** switches of the evening and morning light (control.eveningOn …), all on for a new instance */
	private lightSw: Record<LightSwitch, boolean> = {
		eveningOn: true,
		eveningOff: true,
		morningOn: true,
		morningOff: true,
	};
	private stopOff = new Map<string, boolean>(); // simulation lamp -> switch off when the simulation ends
	private lampOuts: LampOut[] = [];
	private blinkTimer: ioBroker.Interval | undefined;
	private blinkOn = false;
	private repeatTimer: ioBroker.Interval | undefined;
	private test: {
		timer: ioBroker.Timeout | undefined;
		lamps: LampOut[];
		sirens: boolean;
		actions: boolean;
		/** values of the "alarm" action targets before the test - restored at the end */
		actionPrev: Map<string, ioBroker.StateValue>;
		blink?: ioBroker.Interval;
	} | null = null;
	private minuteTimer: ioBroker.Interval | undefined;
	private minuteAlign: ioBroker.Timeout | undefined;
	/** the end of the night came during an entry delay or alarm: night mode ends once it is armed again */
	private nightEndPending = 0; // time the end of the night was kept (0: none)
	/** PIN entries during a running lock (limits trying the duress PIN, see checkPin) */
	private lockTries = 0;
	private rescanTimer: ioBroker.Timeout | undefined;
	private wrongPin = 0;
	/** disarmed: somebody is at home - until the system is armed again or somebody really leaves (presence) */
	private arrived = false;
	/** walk test: current value of the door lock and the texts of its values */
	private lockVal: ioBroker.StateValue | undefined;
	private lockTexts: Record<string, string> | null = null;
	/** timer of the setting "after disarming" (minutes) */
	private arrivedTimer?: ioBroker.Timeout;
	/** walk test: running until, sensors that reported */
	private walk: { until: number; seen: Map<string, number>; timer?: ioBroker.Timeout } | null = null;
	private pinLockedUntil = 0;
	private pinError = 'wrong pin';
	private outputsOn = false;
	/** start: the status of the last run is not overwritten until it is restored */
	private restoring = true;
	/** counts every switch of the outputs: a slow "on" that was overtaken by "off" (acknowledge) stops switching */
	private outputsGen = 0;
	/** alarm lamps switched by the running alarm (only these are put back) */
	private lampsTouched = new Set<string>();
	/** last result of arming through checkPin (the PIN was right, but arming can still be refused) */
	private pinArm: ArmResult | null = null;
	/** a test alarm is being started (guard against a double start) */
	private testStarting = false;
	private sirenTimers: (ioBroker.Timeout | undefined)[] = [];
	private log_: { ts: number; type: string; text: string }[] = [];
	private luxDuskTs = 0;
	private luxBrightTs = 0; // it became bright this morning (lux sensor): morning lamps off
	private lastSimActive = false;
	private simRestoring = true;
	private started = false;
	private lastMinute = '';
	/** time of the last minute check - a skipped minute (busy host, restart) still starts or ends night mode */
	private lastMinuteTs = 0;
	private sabotageKnown = new Set<string>();
	private learnSaveTimer: ioBroker.Timeout | undefined;
	private lastStatusJson = '';
	/** Telegram: buttons and alarm panel in the chat */
	private tg: TelegramPanel | null = null;
	/** Telegram instances whose requests are watched */
	private tgInstances = new Set<string>();

	/**
	 * Creates the adapter
	 *
	 * @param options adapter options
	 */
	public constructor(options: Partial<utils.AdapterOptions> = {}) {
		super({ ...options, name: 'home-guard' });
		this.on('ready', () =>
			this.onReady().catch((e: unknown) => this.log.error(`Start failed: ${this.errText(e)}`)),
		);
		this.on('stateChange', (id, state) => this.bg(this.onStateChange(id, state), 'stateChange'));
		this.on('message', obj => this.bg(this.onMessage(obj), 'message'));
		this.on('objectChange', this.onObjectChange.bind(this));
		this.on('unload', this.onUnload.bind(this));
	}

	// ======================================================================
	// start
	// ======================================================================

	/**
	 * Start: settings, sensors, presence, lamps, subscriptions, timers
	 */
	private async onReady(): Promise<void> {
		const c = this.config;
		const sys = await this.getForeignObjectAsync('system.config');
		const lang = sys?.common?.language || 'en';
		this.sysLang = lang;
		this.T = texts(lang);
		this.tr = loadTr(lang, join(__dirname, '..', 'admin', 'i18n'));
		// lamp table of an older version (one type per row): turned into roles, the instance restarts with it
		if (await this.migrateSimLamps()) {
			return;
		}
		// camera passwords are stored encrypted: a new or changed one is encrypted once, the instance restarts with it
		if (await this.encryptCameraPasswords()) {
			return;
		}
		// an instance that was set up before the assistant existed shows all tabs at once
		if (!c.wizDone && !(Number(c.wizStep) > 0) && this.looksConfigured()) {
			await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, { native: { wizDone: true } });
			return;
		}

		// state of the last run - read first: setting up the sensors already writes the status (still "off")
		const lastMode = (await this.getStateAsync('status.mode'))?.val as Mode;
		const lastAlarm = (await this.getStateAsync('status.alarm'))?.val === true;
		const lastPhase = String((await this.getStateAsync('status.phase'))?.val || '');
		const lastFrom = String((await this.getStateAsync('status.armingFrom'))?.val || 'off') as Mode;
		const trigger = String((await this.getStateAsync('status.lastTrigger'))?.val || '');
		// 0 is a valid coordinate; only a missing value falls back to the middle of Germany
		const coord = (v: unknown, d: number): number =>
			v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d;
		this.lat = coord(sys?.common?.latitude, 51);
		this.lon = coord(sys?.common?.longitude, 10);
		const lat: unknown = sys?.common?.latitude;
		if (lat === null || lat === undefined || lat === '') {
			this.log.warn('No location in the system settings – sunset times are calculated for the middle of Germany');
		}

		// logbook and learned days from the last run
		this.log_ = this.parseJson((await this.getStateAsync('status.log'))?.val, []);
		// checked day by day: a broken or edited state must not stop the simulation
		this.learner = new Learner(this.parseJson<unknown>((await this.getStateAsync('simulation.learned'))?.val, {}));

		this.alarm = new AlarmEngine(
			{
				now: () => Date.now(),
				setTimer: (fn, ms) => this.setTimeout(fn, ms),
				clearTimer: h => this.clearTimeout(h as ioBroker.Timeout),
				publish: s => this.bg(this.publishAlarm(s), 'publishAlarm'),
				event: (e, info) => this.bg(this.onAlarmEvent(e, info), 'onAlarmEvent'),
				outputs: on => this.bg(this.setOutputs(on), 'setOutputs'),
			},
			{
				// limits as in the settings, also in code: a timer above 2^31 ms would fire at once
				exitDelayFull: clamp(num(c.exitDelayFull, 60), 0, 600),
				exitDelayPerimeter: clamp(num(c.exitDelayPerimeter, 0), 0, 600),
				armEarlyId: c.armEarlyId || '',
				entryDelay: clamp(num(c.entryDelay, 30), 0, 600),
				openCheck: c.openCheck || 'warn',
				alarmDuration: clamp(num(c.alarmDuration, 180), 0, 3600),
				retrigger: !!c.alarmRetrigger,
				motionCount: clamp(num(c.motionCount, 2), 1, 10),
				motionWindowSec: clamp(num(c.motionWindowSec, 120), 10, 1800),
				reportWhen: c.reportWhen === 'always' ? 'always' : 'armed',
			},
		);
		// PIN counter and lock first: messages and state commands can arrive while the rest is still starting
		this.wrongPin = num((await this.getStateAsync('status.wrongPin'))?.val, 0);
		this.pinLockedUntil = num((await this.getStateAsync('status.pinLockedUntil'))?.val, 0);
		// door lock: only a change to "unlocked" disarms - the value at the start is the reference
		if (c.lockEnabled && c.lockId) {
			this.lockVal = (await this.getForeignStateAsync(c.lockId).catch(() => null))?.val;
		}

		this.sim = new SimRunner(
			{
				now: () => Date.now(),
				setTimer: (fn, ms) => this.setTimeout(fn, ms),
				clearTimer: h => this.clearTimeout(h as ioBroker.Timeout),
				isOn: id => this.simLampVals.get(id) || false,
				switchLamp: (id, on) => this.bg(this.switchLamp(id, on), 'switchLamp'),
				publish: (active, plan, next) => this.bg(this.publishSim(active, plan, next), 'publishSim'),
				// end of the simulation (e.g. coming home): devices like the TV off, lamps stay on - or as set per row
				offOnStop: id => this.stopOff.get(id) ?? this.simLamps.find(l => l.id === id)?.type === 'device',
				// kept over a restart: after it, these lamps are switched off by the plan again
				oursChanged: ids =>
					this.bg(this.setStateChangedAsync('simulation.ours', JSON.stringify(ids), true), 'setStateAsync'),
			},
			now => this.makePlan(now),
		);
		// evening light: the evening lamps every evening, also when somebody is at home - forced, no catching up
		// after a restart (a lamp switched off by hand this evening must not come on again)
		this.evening = new SimRunner(
			{
				now: () => Date.now(),
				setTimer: (fn, ms) => this.setTimeout(fn, ms),
				clearTimer: h => this.clearTimeout(h as ioBroker.Timeout),
				isOn: id => this.simLampVals.get(id) || false,
				switchLamp: (id, on) => this.bg(this.switchLamp(id, on), 'switchLamp'),
				publish: (active, plan, next) => {
					const text =
						active && next ? `${new Date(next.at).toLocaleString()} ${next.on ? 'on' : 'off'}` : '';
					if (text && text !== this.eveningLogged) {
						this.eveningLogged = text;
						this.log.debug(`Evening light: next step ${text} (${plan.length} steps planned)`);
					}
				},
			},
			now => this.makeEveningPlan(now),
			{ force: true, catchUp: false },
		);

		await this.setupSensors();
		await this.setupPresence();
		await this.setupSimLamps();
		await this.setupLamps();
		// switches of the evening and morning light (e.g. from the panel): as in the last run; a new instance takes
		// the former settings of the instance configuration, otherwise on
		for (const k of LIGHT_SWITCHES) {
			const st = await this.getStateAsync(`control.${k}`);
			if (st?.val == null) {
				const old = (c as unknown as Record<string, unknown>)[LIGHT_CONFIG[k]];
				this.lightSw[k] = old !== false;
				await this.setStateAsync(`control.${k}`, this.lightSw[k], true);
			} else {
				this.lightSw[k] = st.val !== false;
			}
		}
		this.updateEvening();

		if (c.lockEnabled && c.lockId) {
			await this.subscribeForeignStatesAsync(c.lockId);
		}
		if (c.armEarlyId && !this.sensorIds.has(c.armEarlyId)) {
			await this.subscribeForeignStatesAsync(c.armEarlyId);
			// its current value is the reference: only a change from open to closed arms early
			const early = await this.getForeignStateAsync(c.armEarlyId).catch(() => null);
			if (early) {
				this.alarm.sensorChanged(c.armEarlyId, early.val);
			}
		}
		if (c.simLuxId) {
			await this.subscribeForeignStatesAsync(c.simLuxId);
		}
		await this.subscribeStatesAsync('control.*');
		await this.setupTelegram();
		// new or removed members of the functions are picked up without a restart
		if (this.watchedEnums().length) {
			await this.subscribeForeignObjectsAsync('enum.functions.*');
		}

		// automatic arming by presence: switch of the last run, on for a new instance
		// report-only sensors: switch of the last run, on for a new instance
		const rep = await this.getStateAsync('control.report');
		this.alarm.reportOn = rep?.val !== false;
		if (rep?.val == null) {
			await this.setStateAsync('control.report', true, true);
		}
		const auto = await this.getStateAsync('control.autoArm');
		this.autoArm = auto?.val !== false;
		if (auto?.val == null) {
			await this.setStateAsync('control.autoArm', true, true);
		}

		// back to the mode of the last run (no exit delay, no notification) - from here on the status is written
		this.restoring = false;
		if (lastAlarm && MODES.includes(lastMode)) {
			// restarted during an alarm: it stays until acknowledged; sirens off, they would never stop otherwise
			this.alarm.restore(lastMode);
			this.alarm.restoreAlarm(lastMode, trigger);
			await this.sirens(false);
			// the alarm lamps may still be on (stopped without cleaning up): acknowledging switches them off
			this.outputsOn = true;
			for (const l of this.lampOuts) {
				l.prev = l.off;
				this.lampsTouched.add(l.id);
			}
			// the reminder goes on until the alarm is acknowledged
			this.startRepeat(this.T.alarm(trigger));
			this.log.warn(`Restarted during an alarm (${trigger}) – please acknowledge`);
		} else if (c.alarmEnabled && lastMode !== 'off' && MODES.includes(lastMode) && lastPhase === 'entry') {
			// restarted during the entry delay: it starts again - without the PIN it still ends in the alarm
			this.alarm.restoreEntry(lastMode, trigger);
			this.log.warn(`Restarted during the entry delay (${trigger}) – the entry delay starts again`);
		} else if (c.alarmEnabled && lastMode !== 'off' && MODES.includes(lastMode) && lastPhase === 'arming') {
			// restarted during the exit delay: it starts again, nobody inside is armed in at once
			this.alarm.restoreArming(lastMode, MODES.includes(lastFrom) ? lastFrom : 'off');
			this.log.info(`Restarted during the exit delay – ${lastMode} is armed after the exit delay`);
		} else if (c.alarmEnabled && MODES.includes(lastMode) && lastMode !== 'off') {
			this.alarm.restore(lastMode);
			this.log.info(`Restored mode ${lastMode}`);
		} else {
			await this.publishAlarm(this.alarm.status());
		}
		// somebody is at home already: coming home was before the restart (or not seen during an alarm) - without
		// this full protection would stay armed with the household inside, as presence only acts on a change
		if (this.presenceIds.length && this.autoArm && this.someoneHome() && this.presenceDisarm(false)) {
			this.log.info('Somebody is at home after the start – full protection disarmed');
		}
		// a danger detector that went off or a contact opened while the adapter was not running has no further
		// change that could trigger - check the current values once
		if (c.alarmEnabled) {
			this.alarm.checkAfterStart();
		}
		await this.setStateAsync('control.walkTest', false, true);
		this.arrived = !!(await this.getStateAsync('status.arrived'))?.val;
		if (this.arrived) {
			this.startArrivedTimer(); // after a restart the minutes start again
		}
		await this.setStateAsync('status.walkTestHtml', this.walkHtml([], [], false), true);
		await this.setStateAsync('status.bypassed', '[]', true);

		// every minute: night mode, sabotage (hourly), daily new simulation plan, learned days cleanup
		// on the full minute (a second after it), so times like the end of the night are met at once, not up to
		// a minute late
		this.minuteAlign = this.setTimeout(
			() => {
				this.minuteAlign = undefined;
				this.bg(this.everyMinute(), 'everyMinute');
				this.minuteTimer = this.setInterval(() => this.bg(this.everyMinute(), 'everyMinute'), 60000);
			},
			60000 - (Date.now() % 60000) + 1000,
		);
		this.started = true;
		// lamps the simulation had switched on before the restart are its own again (their "off" still comes)
		const ours = this.parseJson<unknown>((await this.getStateAsync('simulation.ours'))?.val, []);
		if (Array.isArray(ours)) {
			this.sim.adopt(ours.filter((x): x is string => typeof x === 'string' && this.simLampVals.has(x)));
		}
		await this.everyMinute();
		await this.updateSimulation();
		// the simulation did not start again (somebody came home meanwhile): its lamps end as at a normal stop
		this.sim.releaseAdopted();
		this.log.info(
			`Home Guard ready: ${this.sensorIds.size} sensors, ${this.presenceIds.length} presence states, ${this.simLamps.length} simulation lamps, ${this.lampOuts.length} alarm lamps`,
		);
	}

	/**
	 * Starts the walk test: every sensor that reports "open" is ticked off. Returns an English error text or ''
	 * (translate it with this.tr for the admin, log it as it is).
	 */
	private startWalk(): string {
		if (this.alarm.mode !== 'off') {
			return 'The walk test only runs while the alarm system is disarmed';
		}
		if (!this.alarm.getSensors().length) {
			return 'No sensors to test';
		}
		const min = clamp(num(this.config.walkTestMin, 10), 1, 60);
		if (this.walk?.timer) {
			this.clearTimeout(this.walk.timer);
		}
		this.walk = { until: Date.now() + min * 60000, seen: new Map() };
		this.walk.timer = this.setTimeout(() => this.endWalk(), min * 60000);
		this.addLog('walk', this.T.walkStart(min));
		this.log.info(texts('en').walkStart(min));
		this.bg(this.setStateAsync('control.walkTest', true, true), 'setStateAsync');
		this.bg(this.publishWalk(), 'publishWalk');
		return '';
	}

	/**
	 * Ends the walk test: result to the logbook and the messengers
	 */
	private endWalk(): void {
		if (!this.walk) {
			return;
		}
		if (this.walk.timer) {
			this.clearTimeout(this.walk.timer);
		}
		const { seen, missing, total } = this.walkResult();
		this.walk = null;
		const text = this.T.walkDone(seen.length, total, missing.join(', '));
		this.addLog('walk', text);
		this.log.info(texts('en').walkDone(seen.length, total, missing.join(', ')));
		this.notifyAll(text);
		this.bg(this.setStateAsync('control.walkTest', false, true), 'setStateAsync');
		this.bg(
			this.setStateAsync('status.walkTest', JSON.stringify({ running: false, seen, missing, total }), true),
			'setStateAsync',
		);
		this.bg(this.setStateAsync('status.walkTestHtml', this.walkHtml(seen, missing, false), true), 'setStateAsync');
	}

	/**
	 * Sensors of the walk test: reported and not yet reported (report-only sensors count too)
	 */
	private walkResult(): { seen: string[]; missing: string[]; total: number } {
		const items = this.alarm.getSensors().map(s => ({ id: s.id, name: s.name }));
		const seenIds = this.walk?.seen ?? new Map<string, number>();
		return {
			seen: items.filter(s => seenIds.has(s.id)).map(s => s.name),
			missing: items.filter(s => !seenIds.has(s.id)).map(s => s.name),
			total: items.length,
		};
	}

	/**
	 * Writes the running walk test to status.walkTest
	 */
	private async publishWalk(): Promise<void> {
		const c = this.config;
		if (c.alarmEnabled && c.lockEnabled && c.lockId && this.lockTexts === null) {
			const o = await this.getForeignObjectAsync(c.lockId);
			const st = (o?.common as ioBroker.StateCommon | undefined)?.states;
			this.lockTexts = st && typeof st === 'object' && !Array.isArray(st) ? st : {};
			this.lockVal = (await this.getForeignStateAsync(c.lockId))?.val;
		}
		const { seen, missing, total } = this.walkResult();
		await this.setStateAsync(
			'status.walkTest',
			JSON.stringify({ running: !!this.walk, until: this.walk?.until ?? 0, seen, missing, total }),
			true,
		);
		await this.setStateAsync('status.walkTestHtml', this.walkHtml(seen, missing, !!this.walk), true);
		// every sensor reported: done
		if (this.walk && total > 0 && !missing.length) {
			this.endWalk();
		}
	}

	/**
	 * The walk test as HTML for the admin page (state shown live): red cross until a sensor reports, then a green tick
	 *
	 * @param seen names of the sensors that reported
	 * @param missing names of the sensors that did not report yet
	 * @param running the test is still running
	 */
	private walkHtml(seen: string[], missing: string[], running: boolean): string {
		const esc = (t: string): string =>
			t.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch] as string);
		const total = seen.length + missing.length;
		if (!running && !total) {
			return `<div style="opacity:.7">${esc(this.tr('No walk test is running'))}</div>`;
		}
		const row = (name: string, ok: boolean): string =>
			`<div style="display:flex;align-items:center;gap:10px;padding:6px 10px;border-bottom:1px solid rgba(128,128,128,.2)">` +
			`<span style="font-size:20px;font-weight:bold;width:24px;text-align:center;color:${ok ? '#2e9d4f' : '#d32f2f'}">${ok ? '✓' : '✗'}</span>` +
			`<span>${esc(name)}</span></div>`;
		let head: string;
		if (running) {
			const min = Math.max(0, Math.ceil(((this.walk?.until ?? 0) - Date.now()) / 60000));
			head = esc(this.tr('%s of %s sensors reported – still %s min', seen.length, total, min));
		} else if (!missing.length) {
			head = `<span style="color:#2e9d4f">✔ ${esc(this.tr('Done – all sensors detected'))}</span>`;
		} else {
			head = `<span style="color:#d32f2f">${esc(this.tr('Walk test finished: %s of %s sensors reported', seen.length, total))}</span>`;
		}
		return (
			`<div style="max-width:640px;border:1px solid rgba(128,128,128,.35);border-radius:6px;overflow:hidden">` +
			`<div style="padding:8px 10px;font-weight:bold;background:rgba(128,128,128,.12)">${head}</div>${missing
				.map(n => row(n, false))
				.join('')}${seen.map(n => row(n, true)).join('')}${this.walkLockHtml(esc)}</div>`
		);
	}

	/**
	 * Door lock below the sensors of the walk test (does not count): its current state, live
	 *
	 * @param esc HTML escaping
	 */
	private walkLockHtml(esc: (t: string) => string): string {
		const c = this.config;
		if (!c.alarmEnabled || !c.lockEnabled || !c.lockId) {
			return '';
		}
		const values = String(c.lockValues || '')
			.split(/[,;\s]+/)
			.filter(Boolean);
		const val = this.lockVal;
		const has = val !== undefined && val !== null;
		const text = has ? (this.lockTexts?.[String(val)] ?? String(val)) : this.tr('no value yet');
		const unlocked = has && values.includes(String(val));
		const badge = has
			? `<span style="margin-left:auto;padding:2px 8px;border-radius:10px;font-size:12px;color:#fff;background:${unlocked ? '#2e9d4f' : '#757575'}">${esc(this.tr(unlocked ? 'counts as unlocked' : 'not unlocked'))}</span>`
			: '';
		return (
			`<div style="border-top:3px double rgba(128,128,128,.45);display:flex;align-items:center;gap:10px;padding:8px 10px">` +
			`<span style="font-size:18px;width:24px;text-align:center">🔑</span>` +
			`<span>${esc(this.tr('Door lock'))}: <b>${esc(text)}</b>${has && text !== String(val) ? ` (${esc(String(val))})` : ''}</span>${badge}</div>`
		);
	}

	/**
	 * Text for the admin button "Show result"
	 */
	private walkText(): string {
		const { seen, missing, total } = this.walkResult();
		if (!this.walk) {
			return this.tr('No walk test is running – the last result is in the logbook');
		}
		return missing.length
			? this.tr('%s of %s sensors reported. Still missing: %s', seen.length, total, missing.join(', '))
			: this.tr('All %s sensors reported', total);
	}

	/**
	 * Remembers "somebody came home" (disarmed) in status.arrived, so it survives a restart
	 *
	 * @param on somebody came home
	 */
	private setArrived(on: boolean): void {
		if (this.arrived === on) {
			return;
		}
		this.arrived = on;
		if (!on && this.arrivedTimer) {
			this.clearTimeout(this.arrivedTimer);
			this.arrivedTimer = undefined;
		}
		this.bg(this.setStateAsync('status.arrived', on, true), 'setStateAsync');
	}

	/**
	 * Setting "after disarming" with minutes: after the time the simulation may run again, or the system is armed again
	 * - both only when the presence detection says nobody is at home
	 */
	private startArrivedTimer(): void {
		const c = this.config;
		if (this.arrivedTimer) {
			this.clearTimeout(this.arrivedTimer);
			this.arrivedTimer = undefined;
		}
		const how = c.afterDisarm || 'untilArm';
		if (how === 'untilArm' || !this.presenceIds.length) {
			return;
		}
		const min = clamp(num(c.afterDisarmMin, 30), 1, 1440);
		this.arrivedTimer = this.setTimeout(() => {
			this.arrivedTimer = undefined;
			if (this.someoneHome()) {
				return; // somebody is at home after all: stays as it is until somebody leaves
			}
			this.setArrived(false);
			if (how === 'rearmAfter' && c.alarmEnabled && this.autoArm && this.alarm.mode === 'off') {
				this.alarm.arm(c.presenceArm && c.presenceArm !== 'off' ? c.presenceArm : 'full', 'rearm');
			}
			this.bg(this.updateSimulation(), 'updateSimulation');
		}, min * 60000);
	}

	/**
	 * Runs a promise in the background and logs a failure instead of leaving it unhandled
	 *
	 * @param p the promise
	 * @param what name for the log line
	 */
	private bg(p: Promise<unknown>, what: string): void {
		p.catch((e: unknown) => this.log.warn(`${what}: ${this.errText(e)}`));
	}

	/**
	 * Text of an error for the log
	 *
	 * @param e the error
	 */
	private errText(e: unknown): string {
		return e instanceof Error ? e.message : String(e);
	}

	/**
	 * Stop: all timers off
	 *
	 * @param callback to call when done
	 */
	private onUnload(callback: () => void): void {
		// stopped during an alarm or a test (update, restart): sirens, Echos and lamps off first - best effort,
		// at most 3 s; a running alarm stays recorded and has to be acknowledged after the restart
		// learned switching of the last seconds is saved, not lost
		const learnPending = !!this.learnSaveTimer;
		if (this.outputsOn || this.test || learnPending) {
			const off = (async (): Promise<void> => {
				if (learnPending) {
					await this.setStateAsync('simulation.learned', JSON.stringify(this.learner.data), true);
				}
				if (this.test) {
					await this.endTest();
				}
				if (this.outputsOn) {
					await this.setOutputs(false);
				}
			})().catch(() => {});
			let finished = false;
			const finish = (): void => {
				if (!finished) {
					finished = true;
					this.unloadTimers(callback);
				}
			};
			void off.then(finish);
			this.setTimeout(finish, 3000);
			return;
		}
		this.unloadTimers(callback);
	}

	/**
	 * Stop: all timers off
	 *
	 * @param callback to call when done
	 */
	private unloadTimers(callback: () => void): void {
		try {
			this.tg?.clear();
			this.alarm?.destroy();
			if (this.blinkTimer) {
				this.clearInterval(this.blinkTimer);
			}
			if (this.repeatTimer) {
				this.clearInterval(this.repeatTimer);
			}
			if (this.minuteTimer) {
				this.clearInterval(this.minuteTimer);
			}
			if (this.minuteAlign) {
				this.clearTimeout(this.minuteAlign);
			}
			if (this.learnSaveTimer) {
				this.clearTimeout(this.learnSaveTimer);
			}
			if (this.rescanTimer) {
				this.clearTimeout(this.rescanTimer);
			}
			callback();
		} catch {
			callback();
		}
	}

	// ======================================================================
	// configuration: sensors, presence, lamps
	// ======================================================================

	/**
	 * state IDs of an enum (states directly, channels/devices with their sensor states)
	 *
	 * @param enumId ID of the enum, e.g. enum.functions.alarm
	 * @param use sensor: no lamps or dimmers; lamp: only the on/off (or dimmer) state of a device; any: all
	 */
	private async enumStates(enumId: string, use: 'sensor' | 'lamp' | 'any' = 'any'): Promise<string[]> {
		if (!enumId) {
			return [];
		}
		const obj = await this.getForeignObjectAsync(enumId);
		const members = (obj?.common as ioBroker.EnumCommon | undefined)?.members || [];
		const out: string[] = [];
		// lamps, dimmers and colour settings are never alarm sensors (a mixed function "hall" with motion detector
		// and lamp would make the lamp a sensor); a lamp is switched by its on/off state, not by colour or effect
		const LAMPISH = /^(switch\.light|level\.(dimmer|brightness|color|temperature)|light|level\.color)/i;
		const SWITCH = /^(switch(\.light|\.lamp|\.power)?|light)$/i;
		const DIMMER = /^level\.(dimmer|brightness)$/i;
		for (const m of members) {
			const o = await this.getForeignObjectAsync(m);
			if (!o) {
				continue;
			}
			if (o.type === 'state') {
				const role = String((o.common as ioBroker.StateCommon | undefined)?.role || '');
				if (use === 'sensor' && LAMPISH.test(role)) {
					continue;
				}
				out.push(m);
			} else {
				const children = await this.getForeignObjectsAsync(`${m}.*`, 'state');
				const list = Object.entries(children).map(([id, child]) => [id, String(child.common?.role || '')]);
				if (use === 'lamp') {
					// the on/off state of the device, only without one its brightness
					const sw = list.filter(([, r]) => SWITCH.test(r));
					(sw.length ? sw : list.filter(([, r]) => DIMMER.test(r))).forEach(([id]) => out.push(id));
					continue;
				}
				for (const [id, role] of list) {
					if (use === 'sensor' && LAMPISH.test(role)) {
						continue;
					}
					if (/sensor|state|window|door|motion|switch|level|light/i.test(role)) {
						out.push(id);
					}
				}
			}
		}
		return out;
	}

	/**
	 * Name of a state: given name, description or name of the object
	 *
	 * @param id state ID
	 * @param given name from the settings
	 */
	private async nameOf(id: string, given?: string): Promise<string> {
		if (given) {
			return given;
		}
		const o = await this.getForeignObjectAsync(id);
		const desc =
			o?.common && typeof (o.common as { desc?: unknown }).desc === 'string'
				? (o.common as { desc: string }).desc
				: '';
		// "Manuell erzeugt" / "Manually created" is what ioBroker writes into states created by hand - no name
		if (desc && !/^(manuell erzeugt|manually created)$/i.test(desc.trim())) {
			return desc;
		}
		const name = o?.common?.name;
		if (name && typeof name === 'object') {
			return (
				(name as Record<string, string>)[this.T === texts('de') ? 'de' : 'en'] ||
				(name as Record<string, string>).en ||
				id
			);
		}
		return (name as string) || id;
	}

	/**
	 * The functions (enums) the settings use for automatic discovery
	 */
	private watchedEnums(): string[] {
		const c = this.config;
		return [
			c.autoFull && c.enumFull,
			c.autoPerimeter && c.enumPerimeter,
			c.autoFire && c.enumFire,
			c.autoReport && c.enumReport,
			c.presenceEnabled && c.presenceAuto && c.enumPresence,
			c.simAuto && c.enumSimLamps,
			c.simAuto && c.enumMorningLamps,
			c.lampsAuto && c.enumLamps,
		].filter((e): e is string => typeof e === 'string' && e.length > 0);
	}

	/**
	 * A function (enum) changed: collect sensors, persons and lamps again a few seconds later
	 *
	 * @param id object ID
	 */
	private onObjectChange(id: string): void {
		if (!this.watchedEnums().includes(id)) {
			return;
		}
		if (this.rescanTimer) {
			this.clearTimeout(this.rescanTimer);
		}
		this.rescanTimer = this.setTimeout(() => {
			this.rescanTimer = undefined;
			this.bg(this.rescan(id), 'rescan');
		}, 3000);
	}

	/**
	 * all foreign states the adapter listens to
	 */
	private foreignIds(): Set<string> {
		const c = this.config;
		return new Set(
			[
				...this.sensorIds,
				...this.presenceIds,
				...this.simLamps.map(l => l.id),
				...this.learnFrom.keys(),
				c.lockEnabled ? c.lockId : '',
				c.armEarlyId,
				c.simLuxId,
			].filter(Boolean),
		);
	}

	/**
	 * Collects sensors, persons and lamps again after a function changed
	 *
	 * @param enumId the changed function
	 */
	private async rescan(enumId: string): Promise<void> {
		try {
			const before = this.foreignIds();
			const wasHome = this.someoneHome();
			await this.setupSensors();
			this.presenceVals.clear();
			await this.setupPresence();
			this.simLampVals.clear();
			await this.setupSimLamps();
			this.updateEvening();
			// added or removed lamps take part in the running simulation at once, not only after the noon re-plan
			this.sim.replan();
			if (this.alarm.status().phase !== 'alarm') {
				await this.setupLamps();
			}
			const after = this.foreignIds();
			for (const id of before) {
				if (!after.has(id)) {
					await this.unsubscribeForeignStatesAsync(id);
				}
			}
			this.log.info(
				`${enumId} changed: ${this.sensorIds.size} sensors, ${this.presenceIds.length} presence states, ${this.simLamps.length} simulation lamps, ${this.lampOuts.length} alarm lamps`,
			);
			await this.onPresence(wasHome, this.someoneHome());
		} catch (e) {
			this.log.warn(`Rescan after ${enumId} failed: ${(e as Error).message}`);
		}
	}

	/**
	 * Collects the sensors from functions and the table
	 */
	private async setupSensors(): Promise<void> {
		const c = this.config;
		const found = new Map<string, SensorDef>();
		const add = async (id: string, circuit: SensorDef['circuit']): Promise<void> => {
			const prev = found.get(id);
			if (prev && (prev.circuit === 'perimeter' || prev.circuit === '24h')) {
				return; // perimeter wins over interior, 24h stays 24h
			}
			const o = await this.getForeignObjectAsync(id);
			const role = String(o?.common?.role || '');
			const motion = /motion|presence/i.test(role) || /BWM|Bewegung|motion/i.test(id);
			const hazard = circuit === '24h' ? c.hazardDefault || 'speech' : undefined;
			found.set(id, { id, name: await this.nameOf(id), circuit, delayed: false, invert: false, motion, hazard });
		};
		if (c.autoFull) {
			for (const id of await this.enumStates(c.enumFull, 'sensor')) {
				await add(id, 'interior');
			}
		}
		if (c.autoPerimeter) {
			for (const id of await this.enumStates(c.enumPerimeter, 'sensor')) {
				await add(id, 'perimeter');
			}
		}
		if (c.autoFire) {
			for (const id of await this.enumStates(c.enumFire, 'sensor')) {
				found.delete(id);
				await add(id, '24h');
			}
		}
		if (c.autoReport) {
			// report-only sensors (garden gate, letter box, shed); a sensor of another area keeps that area
			for (const id of await this.enumStates(c.enumReport, 'sensor')) {
				if (!found.has(id)) {
					await add(id, 'report');
				}
			}
		}
		// rows of the table add sensors or override the automatically found ones
		for (const row of c.sensors || []) {
			if (!row || !row.id) {
				continue;
			}
			if (row.enabled === false) {
				found.delete(row.id);
				continue;
			}
			found.set(row.id, {
				id: row.id,
				name: await this.nameOf(row.id, row.name),
				circuit: row.circuit || 'perimeter',
				delayed: !!row.delayed,
				invert: !!row.invert,
				motion: !!row.motion,
				hazard: (row.circuit || 'perimeter') === '24h' ? row.hazard || c.hazardDefault || 'speech' : undefined,
				tiltOk: (row.circuit || 'perimeter') === 'perimeter' && !!row.tiltOk,
			});
		}
		// outer-skin sensors you may open while at home (table column): only watched in full protection
		const homeIgnore = new Set(
			(c.sensors || []).filter(r => r?.id && r.enabled !== false && r.homeIgnore).map(r => r.id),
		);
		const ignored = new Set<string>();
		for (const s of found.values()) {
			if (s.circuit === 'perimeter' && homeIgnore.has(s.id)) {
				s.circuit = 'interior';
				ignored.add(s.id);
			}
		}
		const list = [...found.values()];
		const values: Record<string, unknown> = {};
		for (const s of list) {
			values[s.id] = (await this.getForeignStateAsync(s.id))?.val;
			await this.subscribeForeignStatesAsync(s.id);
		}
		this.sensorIds = new Set(list.map(s => s.id));
		this.homeIgnored = new Map(
			list
				.filter(s => ignored.has(s.id))
				.map(s => [s.id, { name: s.name, invert: s.invert, open: isOpenValue(values[s.id], s.invert) }]),
		);
		this.alarm.setSensors(list, values);
		// "several motion detectors must report": with fewer detectors than that, motion could never alarm
		const wanted = clamp(num(c.motionCount, 2), 1, 10);
		const detectors = list.filter(s => s.motion && s.circuit === 'interior').length;
		this.alarm.opts.motionCount = detectors > 0 ? Math.min(wanted, detectors) : wanted;
		if (detectors > 0 && wanted > detectors) {
			this.log.warn(
				`${wanted} motion detectors have to report for an alarm, but only ${detectors} are set up – ${detectors} are enough now`,
			);
		}
		await this.setStateAsync(
			'status.sensors',
			JSON.stringify(
				list.map(s => ({
					id: s.id,
					name: s.name,
					circuit: ignored.has(s.id) ? 'perimeter' : s.circuit,
					home: ignored.has(s.id) ? false : undefined,
					delayed: s.delayed,
					motion: s.motion,
				})),
			),
			true,
		);
	}

	/**
	 * Collects the presence states
	 */
	private async setupPresence(): Promise<void> {
		const c = this.config;
		const ids = new Set<string>();
		this.personOf.clear();
		if (!c.presenceEnabled) {
			this.presenceIds = [];
			await this.publishPresence();
			return;
		}
		if (c.presenceAuto) {
			(await this.enumStates(c.enumPresence)).forEach(id => ids.add(id));
		}
		// rows of the table add states, give states of the function a person, or leave them out
		for (const row of c.presence || []) {
			if (!row?.id) {
				continue;
			}
			if (row.enabled === false) {
				ids.delete(row.id);
				continue;
			}
			ids.add(row.id);
			if (row.name) {
				this.personOf.set(row.id, String(row.name).trim());
			}
		}
		this.presenceIds = [...ids];
		for (const id of this.presenceIds) {
			if (!this.personOf.has(id)) {
				this.personOf.set(id, await this.personName(id));
			}
			this.presenceVals.set(id, isOpenValue((await this.getForeignStateAsync(id))?.val));
			await this.subscribeForeignStatesAsync(id);
		}
		await this.publishPresence();
	}

	/**
	 * Name of the person of a presence state when the table gives none: the object name (or the last part of the
	 * ID) without endings like _GPS, _Ping or _WLAN - "David_GPS" and "David_Ping" both become "David"
	 *
	 * @param id state ID
	 */
	private async personName(id: string): Promise<string> {
		const o = await this.getForeignObjectAsync(id);
		const n = o?.common?.name;
		let name =
			typeof n === 'object' && n
				? (n as Record<string, string>)[this.T === texts('de') ? 'de' : 'en'] ||
					(n as Record<string, string>).en
				: (n as string) || '';
		// names like "state", "ON" or the whole ID say nothing about the person: take the last part of the ID
		if (!name || name.includes('.') || /^(state|value|presence|present|on|val)$/i.test(name)) {
			name = id.split('.').pop() || id;
		}
		const stripped = name
			.replace(
				/[\s_.-]*(gps|ping|wlan|wifi|lan|bt|ble|bluetooth|phone|handy|smartphone|presence|present|anwesend|anwesenheit|status|state|home|zuhause)$/i,
				'',
			)
			.trim();
		return stripped || name;
	}

	/** @returns the instance has settings of its own (set up before the assistant existed) */
	private looksConfigured(): boolean {
		const c = this.config;
		return (
			(c.sensors || []).length > 0 ||
			(c.simLamps || []).length > 0 ||
			(c.notify || []).length > 0 ||
			!!(c.enumFull || c.enumPerimeter || c.enumFire || c.enumSimLamps || c.enumPresence || c.lockId)
		);
	}

	/**
	 * Older versions had one type per lamp row; now a lamp has roles (evening, morning, visit, bedtime)
	 *
	 * @returns true when the configuration was changed (the instance restarts)
	 */
	private async migrateSimLamps(): Promise<boolean> {
		const rows = this.config.simLamps || [];
		if (!rows.some(r => r && r.type && r.type !== 'lamp' && r.type !== 'device')) {
			return false;
		}
		const simLamps = rows.map(r => {
			if (!r || !r.type || r.type === 'lamp' || r.type === 'device') {
				return r;
			}
			const role = r.type;
			return {
				...r,
				type: 'lamp' as const,
				evening: role === 'evening',
				morning: role === 'morning',
				visit: role === 'visit',
				bedtime: role === 'bedtime',
			};
		});
		this.log.info('Simulation lamps: the type of each row became roles (evening, morning, visits, bedtime)');
		await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, { native: { simLamps } });
		return true;
	}

	/**
	 * Collects the lamps of the presence simulation
	 */
	private async setupSimLamps(): Promise<void> {
		const c = this.config;
		// per state: its roles (a lamp can be evening and morning lamp) and the settings of its table row
		const lamps = new Map<string, { name: string; roles: Set<LampType>; row?: SimLampRow }>();
		this.learnFrom.clear();
		this.learnFromVals.clear();
		this.stopOff.clear();
		if (c.simAuto) {
			for (const [enumId, role] of [
				[c.enumSimLamps, 'evening'],
				[c.enumMorningLamps, 'morning'],
			] as [string, LampType][]) {
				for (const id of await this.enumStates(enumId, 'lamp')) {
					const l = lamps.get(id) ?? { name: await this.nameOf(id), roles: new Set<LampType>() };
					l.roles.add(role);
					lamps.set(id, l);
				}
			}
		}
		// a table row replaces what the functions found for the same state
		for (const row of c.simLamps || []) {
			if (!row?.id) {
				continue;
			}
			if (row.enabled === false) {
				lamps.delete(row.id);
				continue;
			}
			lamps.set(row.id, { name: await this.nameOf(row.id, row.name), roles: rowRoles(row), row });
			if (row.learnFrom) {
				this.learnFrom.set(String(row.learnFrom), row.id);
			}
			if (row.stopOff === 'off' || row.stopOff === 'keep') {
				this.stopOff.set(row.id, row.stopOff === 'off');
			}
		}
		// Echos that play radio in the simulation: a device whose "on" is the player state of the Echo
		this.echoSim.clear();
		const echoWindows = new Map<string, Partial<SimLamp>>();
		for (const row of c.echos || []) {
			if (!row?.device || row.enabled === false || !row.sim) {
				continue;
			}
			const id = `${row.device}.Player.currentState`;
			if (!(await this.getForeignObjectAsync(id))) {
				this.log.warn(`Echo ${row.device}: no player (only speech) - not used for the simulation`);
				continue;
			}
			this.echoSim.set(id, row);
			lamps.set(id, {
				name: row.name || (await this.nameOf(row.device)),
				roles: new Set<LampType>(['device']),
			});
			echoWindows.set(id, deviceWindow(row));
			if (row.learn) {
				this.learnFrom.set(id, id);
			}
		}
		// one entry per role - the plans work per type
		this.simLamps = [];
		for (const [id, l] of lamps) {
			for (const type of l.roles) {
				this.simLamps.push({
					id,
					name: l.name,
					type,
					valueOn: l.row?.valueOn ? String(l.row.valueOn) : undefined,
					valueOff: l.row?.valueOff ? String(l.row.valueOff) : undefined,
					learn: !!l.row?.learnFrom || (this.echoSim.has(id) && !!this.echoSim.get(id)?.learn),
					...(type === 'device' ? (echoWindows.get(id) ?? (l.row ? deviceWindow(l.row) : {})) : {}),
				});
			}
		}
		for (const id of lamps.keys()) {
			const v = isOpenValue((await this.getForeignStateAsync(id))?.val);
			this.simLampVals.set(id, v);
			this.confirmedVals.set(id, v);
			await this.subscribeForeignStatesAsync(id);
		}
		for (const src of this.learnFrom.keys()) {
			this.learnFromVals.set(src, isOpenValue((await this.getForeignStateAsync(src))?.val));
			await this.subscribeForeignStatesAsync(src);
		}
	}

	/**
	 * Collects the lamps switched on alarm
	 */
	private async setupLamps(): Promise<void> {
		const c = this.config;
		const ids = new Set<string>();
		if (c.lampsAuto) {
			(await this.enumStates(c.enumLamps, 'lamp')).forEach(id => ids.add(id));
		}
		for (const row of c.lamps || []) {
			if (row?.id && row.enabled !== false) {
				ids.add(row.id);
			}
		}
		this.lampOuts = [];
		for (const id of ids) {
			const { on, off } = await this.onOffValues(id);
			this.lampOuts.push({ id, prev: off, on, off });
		}
	}

	/**
	 * what "on" and "off" are for a state: true/false or max/0 for numbers
	 *
	 * @param id state ID
	 */
	private async onOffValues(id: string): Promise<{ on: ioBroker.StateValue; off: ioBroker.StateValue }> {
		const o = await this.getForeignObjectAsync(id);
		if (o?.common?.type === 'number') {
			const max = (o.common as ioBroker.StateCommon).max;
			return { on: typeof max === 'number' ? max : 100, off: 0 };
		}
		return { on: true, off: false };
	}

	// ======================================================================
	// state changes
	// ======================================================================

	/**
	 * A subscribed state changed
	 *
	 * @param id state ID
	 * @param state new state
	 */
	private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
		if (!state) {
			// a monitored sensor state was deleted: reported at once (not only at the next hourly sabotage check),
			// and the sensor counts as "no value" - it is reported when arming
			const s = this.sensorIds.has(id) ? this.alarm?.getSensors().find(x => x.id === id) : undefined;
			if (s && this.config.alarmEnabled) {
				this.alarm.lastSabotage = '';
				this.alarm.sensorChanged(id, null);
				this.sabotageKnown.add(id);
				this.log.warn(`Sensor state ${id} was deleted`);
				// reported once: the engine already did it when the system is armed
				if (this.alarm.lastSabotage !== id) {
					await this.onAlarmEvent('sabotage', { sensors: [s] });
				}
			}
			return;
		}
		const c = this.config;
		const own = id.startsWith(`${this.namespace}.`);
		if (own) {
			if (!state.ack) {
				await this.onControl(id.substring(this.namespace.length + 1), state);
			}
			return;
		}
		if (id.endsWith('.communicate.request') && this.tgInstances.has(id.slice(0, -'.communicate.request'.length))) {
			if (state.ack) {
				await this.onTelegram(id.slice(0, -'.communicate.request'.length), state.val);
			}
			return;
		}
		// a command (ack=false) is not a reading: only confirmed values count - except own states under 0_userdata,
		// which no adapter confirms (virtual sensors, test buttons)
		const confirmed = state.ack === true || id.startsWith('0_userdata.');
		if ((this.sensorIds.has(id) || id === c.armEarlyId) && confirmed) {
			if (c.alarmEnabled) {
				this.alarm.sensorChanged(id, state.val);
			}
			if (this.walk && !this.walk.seen.has(id)) {
				const s = this.alarm.getSensors().find(x => x.id === id);
				if (s && isOpenValue(state.val, s.invert)) {
					this.walk.seen.set(id, Date.now());
					this.bg(this.publishWalk(), 'publishWalk');
				}
			}
			const ign = this.homeIgnored.get(id);
			if (ign) {
				const open = isOpenValue(state.val, ign.invert);
				if (
					open &&
					!ign.open &&
					c.alarmEnabled &&
					(this.alarm.mode === 'perimeter' || this.alarm.mode === 'night')
				) {
					const mode = this.alarm.mode === 'night' ? 'night protection' : 'perimeter protection';
					this.log.info(`${ign.name} opened – ignored in ${mode} (allowed at home)`);
				}
				ign.open = open;
			}
		}
		if (c.lockEnabled && id === c.lockId && confirmed) {
			const values = String(c.lockValues || '')
				.split(/[,;\s]+/)
				.filter(Boolean);
			// only a change to "unlocked" disarms - a lock adapter that writes the same value again (polling)
			// must not disarm a system armed later
			const wasUnlocked = this.lockVal !== undefined && values.includes(String(this.lockVal));
			// only while armed or in the exit delay - never during an entry delay or an alarm: the inside thumb-turn
			// of a lock is reachable for whoever broke in
			const lockPhase = this.alarm.status().phase;
			if (
				values.includes(String(state.val)) &&
				!wasUnlocked &&
				this.alarm.mode !== 'off' &&
				(lockPhase === 'armed' || lockPhase === 'arming')
			) {
				if (lockPhase === 'arming') {
					// during the exit delay: somebody comes back in - the exit delay ends (back to the mode armed
					// before, or off), so nobody is armed in while inside
					this.alarm.cancelArming('lock');
				} else {
					this.alarm.disarm('lock');
				}
			}
			// walk test: the door lock is shown below the sensors with its current state
			this.lockVal = state.val;
			if (this.walk) {
				this.bg(this.publishWalk(), 'publishWalk');
			}
		}
		if (this.presenceVals.has(id) && confirmed) {
			const was = this.someoneHome();
			this.presenceVals.set(id, isOpenValue(state.val));
			await this.publishPresence();
			await this.onPresence(was, this.someoneHome());
		}
		if (this.simLampVals.has(id)) {
			// the lamp states are the switching (SET) states the simulation writes itself; many devices and aliases
			// never confirm them with ack=true, so the last written value is the best known one. Only confirmed
			// values are learned as real use (see "confirmed" below).
			const on = isOpenValue(state.val);
			const ts = state.ts || Date.now();
			this.simLampVals.set(id, on);
			if (!state.ack) {
				this.lastCmd.set(id, { from: state.from || '', on, ts });
			}
			// a change is judged against the last confirmed value: a command (e.g. from the dashboard) followed by
			// the device's confirmation is one switching, learned once - as the sender of the command
			const before = this.confirmedVals.get(id);
			if (confirmed) {
				this.confirmedVals.set(id, on);
			}
			const cmd = this.lastCmd.get(id);
			const byCmd = state.ack && !!cmd && cmd.on === on && ts - cmd.ts <= LEARN_CMD_WINDOW;
			const from = byCmd && cmd ? cmd.from : state.from || '';
			// learn: only switching that did not come from the adapter (nor, by default, from scripts and scenes)
			const ignored =
				c.simLearnDevicesOnly !== false
					? LEARN_IGNORE.test(from)
					: from.startsWith(`system.adapter.${this.namespace}`);
			// a lamp with its own learn source is learned from there, not from the state that is switched
			// an Echo is only learned through its own source, and only with "learn" ticked
			const hasSource = [...this.learnFrom.values()].includes(id) || this.echoSim.has(id);
			// switching on outside the learning window is not learned (switching off ends only what was learned)
			if (
				before !== on &&
				!hasSource &&
				!this.sim.active &&
				!ignored &&
				confirmed &&
				(!on || this.inLearnWindowFor(id, ts))
			) {
				if (this.learner.record(id, on, ts)) {
					this.saveLearnedSoon();
				}
			} else if (confirmed && !on && before !== on && ignored) {
				// switched off by the adapter (or a script): this use of the lamp is not learned - its start is
				// forgotten, so the next real switching on and off is measured right
				this.learner.forget(id);
			}
		}
		// learn source of a device (e.g. the real power state of the TV): learned under the device
		const target = this.learnFrom.get(id);
		if (target && confirmed) {
			const on = isOpenValue(state.val);
			const before = this.learnFromVals.get(id);
			this.learnFromVals.set(id, on);
			const ts = state.ts || Date.now();
			// the device follows a command of this adapter (evening/morning light): that is not the owner's use
			const cmd = this.lastCmd.get(target);
			const own =
				!!cmd &&
				cmd.on === on &&
				ts - cmd.ts <= LEARN_CMD_WINDOW &&
				cmd.from.startsWith(`system.adapter.${this.namespace}`);
			if (before !== on && !own && !this.sim.active && (!on || this.inLearnWindowFor(target, ts))) {
				// an Echo that only answered a question or played a short sound is no radio evening
				if (this.learner.record(target, on, ts, this.echoSim.has(target) ? 5 : 1)) {
					this.saveLearnedSoon();
				}
			}
		}
		// only a real number: null or false (sensor not reachable) is no darkness
		if (c.simLuxId && id === c.simLuxId && confirmed) {
			const v = state.val;
			const lux = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
			if (Number.isFinite(lux)) {
				this.onLux(lux);
			}
		}
	}

	/**
	 * Own control states written by the user
	 *
	 * @param rel ID without the namespace
	 * @param state new state
	 */
	private async onControl(rel: string, state: ioBroker.State): Promise<void> {
		const c = this.config;
		const val = state.val;
		const reset = async (v: ioBroker.StateValue): Promise<void> => {
			await this.setStateAsync(rel, v, true);
		};
		switch (rel) {
			case 'control.mode': {
				const mode = String(val) as Mode;
				if (!MODES.includes(mode)) {
					this.log.warn(`Unknown mode "${mode}" – use off, full, perimeter or night`);
					await this.setStateAsync('control.mode', this.alarm.mode, true);
					return;
				}
				await this.setModeChecked(mode, 'state');
				return;
			}
			case 'control.full':
			case 'control.perimeter':
			case 'control.night':
			case 'control.off':
				// strict: the text "false" or 0 must not arm
				if (val === true || val === 'true' || val === 1) {
					await this.setModeChecked(rel.split('.')[1] as Mode, 'state');
				}
				await reset(false);
				return;
			case 'control.cancel':
				if (val === true || val === 'true' || val === 1) {
					this.alarm.cancelArming('state');
				}
				await reset(false);
				return;
			case 'control.ack':
				if (val === true || val === 'true' || val === 1) {
					if (this.config.pin && this.config.pinForAck) {
						// a button carries no PIN: control.ackPin (PIN as value), the panel or message "ack" with pin
						this.log.warn(
							'Acknowledging by control.ack needs the PIN – write the PIN to control.ackPin instead (see settings)',
						);
					} else {
						await this.endTest();
						this.alarm.ack('state');
					}
				}
				await reset(false);
				return;
			case 'control.panic':
				if (val === true || val === 'true' || val === 1) {
					this.alarm.panic(this.T.by.panic);
				}
				await reset(false);
				return;
			case 'control.pin': {
				await reset('');
				if (val !== '' && val !== null) {
					this.checkPin(String(val), 'off', 'pin');
				}
				return;
			}
			case 'control.ackPin': {
				// PIN as value: only acknowledges (sirens, lights, Echos off) - the system stays armed
				await reset('');
				if (val !== '' && val !== null) {
					this.checkPin(String(val), 'ack', 'pin');
				}
				return;
			}
			case 'control.report':
				this.alarm.reportOn = !!val;
				await this.setStateAsync('control.report', this.alarm.reportOn, true);
				return;
			case 'control.eveningOn':
			case 'control.eveningOff':
			case 'control.morningOn':
			case 'control.morningOff': {
				const k = rel.slice('control.'.length) as LightSwitch;
				const was = this.lightSw[k];
				this.lightSw[k] = !!val;
				await this.setStateAsync(rel, this.lightSw[k], true);
				if (was !== this.lightSw[k]) {
					this.addLog(
						'light',
						`💡 ${this.T.lightSwitch[k]}: ${this.lightSw[k] ? this.T.switchedOn : this.T.switchedOff}`,
					);
					// nothing is caught up: whoever switches is at home and keeps the lamps as they are;
					// only the steps from now on run (e.g. switched on in the afternoon: on at dusk the same day)
					this.updateEvening();
					// lamps without evening/morning light belong to the simulation again (or no longer)
					if (this.sim.active) {
						this.sim.replan();
					}
				}
				return;
			}
			case 'control.walkTest':
				if (val) {
					const err = this.startWalk();
					if (err) {
						this.log.warn(err);
					}
				} else {
					this.endWalk();
				}
				await this.setStateAsync('control.walkTest', !!this.walk, true);
				return;
			case 'control.autoArm':
				this.autoArm = !!val;
				await this.setStateAsync('control.autoArm', this.autoArm, true);
				this.addLog('autoArm', this.autoArm ? this.T.autoOn : this.T.autoOff);
				return;
			default:
				if (c.alarmEnabled === false) {
					this.log.debug(`Ignored ${rel}`);
				}
		}
	}

	/**
	 * mode change from a state: disarming may need the PIN
	 *
	 * @param mode wanted mode
	 * @param source who changed the mode
	 */
	private async setModeChecked(mode: Mode, source: string): Promise<void> {
		const c = this.config;
		// a refused change: control.mode shows the real mode again (acknowledged)
		const refuse = async (why: string): Promise<void> => {
			this.log.warn(why);
			await this.setStateAsync('control.mode', this.alarm?.mode || 'off', true);
		};
		if (!c.alarmEnabled) {
			return refuse('The alarm system is switched off in the settings');
		}
		if (mode === 'off' && c.pin && c.pinForDisarmState) {
			return refuse('Disarming by state is only possible with the PIN (control.pin) – see settings');
		}
		if (mode !== 'off' && c.pin && c.pinForArm) {
			return refuse('Arming needs the PIN (message "arm" with pin) – see settings');
		}
		const r = this.alarm.arm(mode, source, { pinOk: !c.pin });
		if (r.reason === 'alarm') {
			return refuse('Arming is not possible while an alarm is running – acknowledge or disarm first');
		}
		if (r.reason === 'entry') {
			return refuse('Arming is not possible during the entry delay – disarm with the PIN');
		}
		if (r.reason === 'pin') {
			return refuse('Switching to a weaker mode needs the PIN (message "arm" with pin)');
		}
		await this.updateSimulation();
	}

	/**
	 * checks a PIN; correct: switch to the mode, wrong: count
	 *
	 * @param pin entered PIN
	 * @param mode mode to switch to when the PIN is right ('ack' = only acknowledge the alarm)
	 * @param source who entered the PIN
	 */
	private checkPin(pin: string, mode: Mode | 'ack' | 'silence', source: string): boolean {
		const c = this.config;
		if (c.pin && pin === '') {
			// no PIN given (e.g. a panel that does not know a PIN is needed yet): asked for, not counted as wrong
			this.pinError = 'pin required';
			return false;
		}
		const duress = !!c.pin && !!c.pinDuress && String(c.pinDuress) !== String(c.pin) && pin === String(c.pinDuress);
		if (c.pin && Date.now() < this.pinLockedUntil) {
			// too many wrong entries: no PIN is checked until the lock time is over (against trying out). The duress
			// PIN still works under threat - but only for as many tries as allowed before the lock, so it cannot be
			// found by trying during the lock
			this.lockTries++;
			if (!duress || this.lockTries > Math.max(1, num(c.maxWrongPin, 3))) {
				this.pinError = 'pin locked';
				this.log.warn('PIN entry is locked after too many wrong entries');
				return false;
			}
		}
		this.pinError = 'wrong pin';
		// looks like a normal PIN entry (no hint in the logbook or the panel), but sends a silent alarm - with what
		// really happened, so it is sent after the action
		const silentAlarm = (what: 'off' | 'ack' | 'arm' | 'armRefused'): void => {
			this.notifyAll(this.T.duress(what, this.src(source)), false, true, true);
			const log = { off: 'Disarmed', ack: 'Alarm acknowledged', arm: 'Armed', armRefused: 'Arming refused' }[
				what
			];
			// only at debug level: the normal log must not show a hint either
			this.log.debug(`${log} with the duress PIN - silent alarm sent to the messengers`);
		};
		if (!c.pin || pin === String(c.pin) || duress) {
			this.wrongPin = 0;
			this.bg(this.setStateAsync('status.wrongPin', 0, true), 'setStateAsync');
			if (mode === 'ack') {
				this.bg(this.endTest(), 'endTest');
				this.alarm.ack(source);
				if (duress) {
					silentAlarm('ack');
				}
				return true;
			}
			if (mode === 'silence') {
				this.silenceAlarm(source);
				if (duress) {
					silentAlarm('ack');
				}
				return true;
			}
			if (mode === 'off') {
				this.alarm.disarm(source);
				if (duress) {
					silentAlarm('off');
				}
			} else {
				const res = this.alarm.arm(mode, source, { pinOk: true });
				// the PIN was right, but arming can still be refused (open contacts, running alarm)
				this.pinArm = res;
				if (duress) {
					silentAlarm(res.ok ? 'arm' : 'armRefused');
				}
			}
			this.bg(this.updateSimulation(), 'updateSimulation');
			return true;
		}
		this.wrongPin++;
		this.bg(this.setStateAsync('status.wrongPin', this.wrongPin, true), 'setStateAsync');
		if (this.wrongPin >= Math.max(1, num(c.maxWrongPin, 3))) {
			const lockMin = clamp(num(c.pinLockMin, 5), 0, 120);
			if (lockMin > 0) {
				this.pinLockedUntil = Date.now() + lockMin * 60000;
				this.lockTries = 0;
				// kept over a restart: restarting the adapter must not end the lock early
				this.bg(this.setStateAsync('status.pinLockedUntil', this.pinLockedUntil, true), 'setStateAsync');
			}
			this.bg(this.onAlarmEvent('wrongPin', {}), 'onAlarmEvent');
		}
		return false;
	}

	// ======================================================================
	// cameras and Telegram
	// ======================================================================

	/**
	 * Encrypts camera passwords that are not encrypted yet (new or changed in the settings)
	 *
	 * @returns true when the settings were written - the instance restarts
	 */
	private async encryptCameraPasswords(): Promise<boolean> {
		const cams: CameraRow[] = Array.isArray(this.config.cameras) ? this.config.cameras : [];
		const plain = (r: CameraRow | null): boolean => !!r?.password && !String(r.password).startsWith(PASSWORD_MARK);
		if (!cams.some(plain)) {
			return false;
		}
		const next = cams.map(r =>
			plain(r) ? { ...r, password: PASSWORD_MARK + this.encrypt(String(r.password)) } : r,
		);
		this.log.info('Camera passwords are stored encrypted now – restarting');
		await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, { native: { cameras: next } });
		return true;
	}

	/** cameras of the settings that can be used */
	private allCameras(): CameraRow[] {
		return (Array.isArray(this.config.cameras) ? this.config.cameras : []).filter(
			r => r && r.enabled !== false && String(r.url || '').trim() && String(r.name || '').trim(),
		);
	}

	/**
	 * Cameras for a sensor: the ones chosen in its row, and those with "every alarm"
	 *
	 * @param sensorId triggering sensor
	 * @param withAlways also the cameras for every alarm
	 */
	private camerasFor(sensorId: string | undefined, withAlways: boolean): CameraRow[] {
		const row = (this.config.sensors || []).find(r => r && r.id === sensorId && r.enabled !== false);
		const names = new Set(
			String(row?.camera || '')
				.split(',')
				.map(t => t.trim())
				.filter(Boolean),
		);
		return this.allCameras().filter(c => names.has(String(c.name).trim()) || (withAlways && c.always));
	}

	/**
	 * One picture of a camera (at most 8 s)
	 *
	 * @param cam the camera
	 */
	private async snapshot(cam: CameraRow): Promise<Buffer> {
		const pw = String(cam.password || '');
		let pass = pw;
		if (pw.startsWith(PASSWORD_MARK)) {
			pass = this.decrypt(pw.slice(PASSWORD_MARK.length));
		}
		let timer: ioBroker.Timeout | undefined;
		const limit = new Promise<never>((_, reject) => {
			timer = this.setTimeout(() => reject(new Error('no picture within 8 s')), 8000);
		});
		try {
			return await Promise.race([fetchSnapshot(cam.url, String(cam.user || ''), pass, 6000), limit]);
		} finally {
			if (timer) {
				this.clearTimeout(timer);
			}
		}
	}

	/**
	 * pictures of several cameras at the same time; a failing camera is reported in the log and left out
	 *
	 * @param cams cameras
	 */
	private async snapshots(cams: CameraRow[]): Promise<{ cam: CameraRow; buf: Buffer }[]> {
		const res = await Promise.all(
			cams.map(async cam => {
				try {
					return { cam, buf: await this.snapshot(cam) };
				} catch (err) {
					this.log.warn(`Camera "${cam.name}": no picture – ${this.errText(err)}`);
					return null;
				}
			}),
		);
		return res.filter((r): r is { cam: CameraRow; buf: Buffer } => !!r);
	}

	/** active Telegram rows of the notification table */
	private telegramRows(): MessengerRow[] {
		return (this.config.notify || []).filter(
			r => r && r.enabled !== false && adapterOf(String(r.instance || '')) === 'telegram',
		);
	}

	/**
	 * recipient fields of a Telegram row
	 *
	 * @param row table row
	 */
	private tgTarget(row: MessengerRow): Record<string, string> {
		const t: Record<string, string> = {};
		if (String(row.user || '').trim()) {
			t.user = String(row.user).trim();
		}
		if (String(row.chatId || '').trim()) {
			t.chatId = String(row.chatId).trim();
		}
		return t;
	}

	/**
	 * Alarm to Telegram with camera pictures: the first picture carries the alarm text and the buttons, further
	 * rounds follow at the set interval while the alarm runs
	 *
	 * @param text alarm text
	 * @param cams cameras
	 * @param rounds number of pictures per camera (0 = setting)
	 */
	private async tgAlarm(text: string, cams: CameraRow[], rounds = 0): Promise<void> {
		const c = this.config;
		const rows = this.telegramRows();
		const T = tgTexts(this.sysLang === 'de' ? 'de' : 'en');
		const kb =
			this.tg && c.tgButtons !== false ? { reply_markup: { inline_keyboard: this.tg.alarmKeyboard() } } : {};
		const n = rounds || clamp(Math.round(num(c.tgPhotoCount, 1)), 1, 5);
		const gap = clamp(num(c.tgPhotoInterval, 3), 1, 60) * 1000;
		const photo = (row: MessengerRow, buf: Buffer, caption: string, extra: object = {}): void =>
			this.sendTo(row.instance, 'send', {
				...this.tgTarget(row),
				text: buf,
				type: 'photo',
				fileName: 'snapshot.jpg',
				caption: caption.slice(0, 1024),
				...extra,
			});
		const first = await this.snapshots(cams);
		for (const row of rows) {
			if (first.length) {
				photo(row, first[0].buf, text, kb);
				first.slice(1).forEach(s => photo(row, s.buf, T.camShot(s.cam.name, 1, n)));
			} else {
				this.sendTo(row.instance, 'send', { ...this.tgTarget(row), text, ...kb });
			}
		}
		for (let i = 2; i <= n; i++) {
			await new Promise<void>(resolve => this.setTimeout(resolve, gap));
			// acknowledged or switched off in between: no more pictures
			if (!this.alarm?.status().alarm && !this.test) {
				return;
			}
			const shots = await this.snapshots(cams);
			for (const row of rows) {
				shots.forEach(s => photo(row, s.buf, T.camShot(s.cam.name, i, n)));
			}
		}
	}

	/**
	 * Telegram: watch the chats of the Telegram instances of the notification table (buttons, menu)
	 */
	private async setupTelegram(): Promise<void> {
		const c = this.config;
		const rows = this.telegramRows();
		const buttons = c.tgButtons !== false;
		const menu = !!c.tgMenu;
		if (!c.alarmEnabled || !rows.length || (!buttons && !menu)) {
			return;
		}
		const lang = this.sysLang === 'de' ? 'de' : 'en';
		this.tg = new TelegramPanel({
			instNo: this.namespace.split('.').pop() || '0',
			lang,
			menu,
			send: (inst, payload) => this.sendTo(inst, 'send', payload),
			status: () => this.tgStatus(),
			run: (action, pin, who) => this.tgRun(action, pin, who),
			now: () => Date.now(),
		});
		for (const inst of new Set(rows.map(r => String(r.instance)))) {
			this.tgInstances.add(inst);
			await this.subscribeForeignStatesAsync(`${inst}.communicate.request`);
			// a hint only: with "store raw requests" the Telegram adapter keeps sent and received buttons together in
			// two states - the keypad codes stay safe in the chat and in communicate.request either way
			const tgObj = await this.getForeignObjectAsync(`system.adapter.${inst}`).catch(() => null);
			if (c.pin && tgObj?.native?.storeRawRequest) {
				this.log.info(
					`Note: ${inst} stores raw requests (communicate.requestRaw/botSendRaw). The PIN keypad in Telegram stays protected by random key codes; only whoever can read both raw states and their history could put the digits together. If you do not need the raw data, you can switch this option off in ${inst}.`,
				);
			}
		}
	}

	/** status for the Telegram panel */
	private tgStatus(): TgStatus {
		const s = this.alarm.status();
		const phase = this.T.phase[s.phase] || s.phase;
		const state = s.phase === 'disarmed' || s.mode === 'off' ? phase : `${this.modeName(s.mode)} – ${phase}`;
		return {
			state,
			phase: s.phase,
			countdown: s.countdown,
			open: s.openContacts.map(x => x.name),
			trigger: s.alarm ? s.lastTrigger : '',
			pinLength: this.config.pin ? String(this.config.pin).length : 0,
		};
	}

	/**
	 * May this Telegram user use the buttons? Only chats of the notification table: a row without user and chat
	 * ID means every user the Telegram instance accepts
	 *
	 * @param inst telegram instance
	 * @param user name in the request
	 * @param chatId chat of the request
	 */
	private tgAllowed(inst: string, user: string, chatId: string): boolean {
		const rows = this.telegramRows().filter(r => r.instance === inst);
		const list = (v: unknown): string[] =>
			(typeof v === 'string' || typeof v === 'number' ? String(v) : '')
				.split(/[,;\s]+/)
				.map(t => t.trim().toLowerCase())
				.filter(Boolean);
		return rows.some(r => {
			const users = list(r.user);
			const chats = list(r.chatId);
			return (
				(!users.length && !chats.length) || chats.includes(chatId) || users.includes(user.trim().toLowerCase())
			);
		});
	}

	/**
	 * A request of a watched Telegram instance: a pressed button of Home Guard or the key word of the menu
	 *
	 * @param inst telegram instance
	 * @param val value of communicate.request ("[user]text")
	 */
	private async onTelegram(inst: string, val: unknown): Promise<void> {
		const req = parseRequest(val);
		if (!req || !this.tg || !this.alarm) {
			return;
		}
		const c = this.config;
		const button = this.tg.isOurs(req.text);
		const menu = !button && !!c.tgMenu && isMenuWord(req.text, c.tgMenuWord || 'Alarm');
		if (!button && !menu) {
			return;
		}
		const chatId = String((await this.getForeignStateAsync(`${inst}.communicate.requestChatId`))?.val ?? '');
		if (!chatId) {
			return;
		}
		if (!this.tgAllowed(inst, req.user, chatId)) {
			this.log.warn(`Telegram: "${req.user}" (chat ${chatId}) is not in the notification table – ignored`);
			return;
		}
		const name = req.user.replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 30);
		const who = `Telegram${name ? ` ${name}` : ''}`;
		if (menu) {
			this.tg.sendPanel(inst, chatId);
			return;
		}
		const msgId = Number((await this.getForeignStateAsync(`${inst}.communicate.requestMessageId`))?.val) || null;
		await this.tg.onButton(inst, chatId, msgId, req.text, who);
	}

	/**
	 * An action of the Telegram panel, with the same PIN rules as the panel of the widget
	 *
	 * @param action what to do
	 * @param pin entered PIN, null = without (answers needPin when one is needed)
	 * @param who name for the logbook ("Telegram David")
	 */
	private async tgRun(action: TgAction, pin: string | null, who: string): Promise<TgResult> {
		const c = this.config;
		const T = tgTexts(this.sysLang === 'de' ? 'de' : 'en');
		const pinFail = (): TgResult => ({
			ok: false,
			text: this.pinError === 'pin locked' ? T.pinLocked : T.wrongPin,
		});
		const needPin: TgResult = { ok: false, needPin: true, text: '' };
		if (!c.alarmEnabled && action !== 'refresh') {
			return { ok: false, text: T.disabled };
		}
		const running = this.alarm.status().alarm || this.alarm.status().phase === 'alarm' || !!this.test;
		switch (action) {
			case 'full':
			case 'perimeter':
			case 'night': {
				let r: ArmResult | null;
				if (pin === null) {
					if (c.pin && c.pinForArm) {
						return needPin;
					}
					r = this.alarm.arm(action, who, { pinOk: !c.pin });
					if (r.reason === 'pin') {
						return needPin;
					}
				} else {
					this.pinArm = null;
					if (!this.checkPin(pin, action, who)) {
						return pinFail();
					}
					r = this.pinArm;
				}
				await this.updateSimulation();
				if (r && !r.ok) {
					const text =
						r.reason === 'alarm'
							? T.refusedAlarm
							: r.reason === 'entry'
								? T.refusedEntry
								: T.refusedOpen(r.open.map(x => x.name).join(', '));
					return { ok: false, text };
				}
				return { ok: true, text: T.armedNow(this.modeName(action)) };
			}
			case 'off':
				if (pin === null) {
					if (c.pin) {
						return needPin;
					}
					this.alarm.disarm(who);
				} else if (!this.checkPin(pin, 'off', who)) {
					return pinFail();
				}
				await this.updateSimulation();
				return { ok: true, text: T.disarmedNow };
			case 'ack':
			case 'falseAlarm':
			case 'silence': {
				if (!running) {
					return { ok: false, text: T.noAlarm };
				}
				const mode = action === 'silence' ? 'silence' : 'ack';
				if (pin === null) {
					if (c.pin && c.pinForAck) {
						return needPin;
					}
					if (mode === 'silence') {
						this.silenceAlarm(who);
					} else {
						await this.endTest();
						this.alarm.ack(who);
					}
				} else if (!this.checkPin(pin, mode, who)) {
					return pinFail();
				}
				if (action === 'falseAlarm') {
					this.addLog('alarmEnd', T.markedFalse(who));
				}
				return {
					ok: true,
					text: action === 'silence' ? T.silenced : action === 'falseAlarm' ? T.falseAlarm : T.acked,
				};
			}
			case 'cancel':
				this.alarm.cancelArming(who);
				return { ok: true, text: T.cancelledArming };
			default:
				return { ok: true, text: '' };
		}
	}

	/**
	 * Sirens, lamps and Echos off - the alarm goes on until it is acknowledged
	 *
	 * @param who who silenced it
	 */
	private silenceAlarm(who: string): void {
		if (this.test) {
			this.bg(this.endTest(), 'endTest');
		}
		if (this.alarm.silence()) {
			this.addLog('alarm', tgTexts(this.sysLang === 'de' ? 'de' : 'en').silencedLog(who));
		}
	}

	/**
	 * Button "Test picture" in the settings: loads a picture of the camera (saved settings) and sends it to Telegram
	 *
	 * @param name camera name ('' = the first one)
	 */
	private async cameraTest(name: string): Promise<{ result?: string; error?: string }> {
		const cams = this.allCameras();
		// nothing chosen in the list: the field sends "undefined" - then the first camera
		const want = ['', 'undefined', 'null'].includes(name.trim()) ? '' : name.trim();
		const cam = want ? cams.find(r => String(r.name).trim() === want) : cams[0];
		if (!cam) {
			return { error: this.tr('Save the camera first') };
		}
		try {
			const buf = await this.snapshot(cam);
			const rows = this.telegramRows();
			const T = tgTexts(this.sysLang === 'de' ? 'de' : 'en');
			for (const row of rows) {
				this.sendTo(row.instance, 'send', {
					...this.tgTarget(row),
					text: buf,
					type: 'photo',
					fileName: 'snapshot.jpg',
					caption: T.camTest(cam.name),
				});
			}
			const kb = Math.max(1, Math.round(buf.length / 1024));
			return {
				result: `${cam.name}: ${this.tr('picture loaded')} (${kb} KB)${rows.length ? ` – ${this.tr('sent to Telegram')}` : ''}`,
			};
		} catch (err) {
			return { error: `${cam.name}: ${this.errText(err)}` };
		}
	}

	/**
	 * Is at least one person at home?
	 */
	private someoneHome(): boolean {
		return [...this.presenceVals.values()].some(Boolean);
	}

	/**
	 * Presence changed: arm or disarm automatically
	 *
	 * @param wasHome somebody was at home before
	 * @param isHome somebody is at home now
	 */
	private async onPresence(wasHome: boolean, isHome: boolean): Promise<void> {
		const c = this.config;
		if (!this.presenceIds.length || wasHome === isHome) {
			await this.updateSimulation();
			return;
		}
		if (wasHome && !isHome) {
			this.setArrived(false); // somebody really left: the simulation may run again when nobody is at home
		}
		if (!this.autoArm) {
			await this.updateSimulation();
			return;
		}
		if (c.alarmEnabled && !isHome && c.presenceArm && c.presenceArm !== 'off' && this.alarm.mode === 'off') {
			this.alarm.arm(c.presenceArm, 'presence');
		}
		if (isHome) {
			this.presenceDisarm(true);
		}
		await this.updateSimulation();
	}

	/**
	 * Somebody of the household is at home: disarm full protection when set so
	 *
	 * @param arming true when somebody just came home: the exit delay is ended too. After a restart it is not -
	 * whoever is leaving is still at home then
	 * @returns true when it disarmed
	 */
	private presenceDisarm(arming: boolean): boolean {
		const c = this.config;
		if (!c.alarmEnabled || !c.presenceDisarm || this.alarm.mode !== 'full') {
			return false;
		}
		const phase = this.alarm.status().phase;
		// while armed (or in the exit delay) - an entry delay or alarm is ended with the PIN, unless set so
		if (phase === 'armed' || (arming && phase === 'arming')) {
			this.alarm.disarm('presence');
			return true;
		}
		if (c.presenceDisarmAlarm && this.alarm.presenceMayEnd()) {
			// set so: somebody of the household is back - an entry delay or a burglary alarm ends too
			this.log.info(`Somebody is at home during the ${phase === 'entry' ? 'entry delay' : 'alarm'} – disarming`);
			this.alarm.disarm('presence');
			return true;
		}
		return false;
	}

	// ======================================================================
	// messages (web component, scripts, admin)
	// ======================================================================

	/**
	 * Messages from the panel, scripts and the settings
	 *
	 * @param obj the message
	 */
	private async onMessage(obj: ioBroker.Message): Promise<void> {
		if (!obj || !obj.command) {
			return;
		}
		const msg = (typeof obj.message === 'object' && obj.message ? obj.message : {}) as Record<string, unknown>;
		const str = (v: unknown, d = ''): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : d);
		const reply = (data: unknown): void => {
			if (obj.callback) {
				this.sendTo(obj.from, obj.command, data, obj.callback);
			}
		};
		// a message during the start (before onReady built the engine) gets an answer instead of an exception without reply
		if (!this.alarm) {
			return reply({ ok: false, error: 'Home Guard is starting – please try again in a moment' });
		}
		const c = this.config;
		switch (obj.command) {
			case 'arm': {
				const mode = str(msg.mode, 'full') as Mode;
				if (!MODES.includes(mode) || mode === 'off') {
					return reply({ ok: false, error: 'unknown mode' });
				}
				if (!c.alarmEnabled) {
					return reply({ ok: false, error: 'alarm system disabled' });
				}
				// with the PIN: always when "PIN to arm" is set, or when a weaker mode is chosen while armed
				const withPin = async (): Promise<void> => {
					this.pinArm = null;
					const ok = this.checkPin(str(msg.pin), mode, 'pin');
					if (!ok) {
						return reply({ ok, error: this.pinError });
					}
					const a = this.pinArm as ArmResult | null;
					await this.updateSimulation();
					return reply({ ok: a ? a.ok : true, open: (a?.open || []).map(x => x.name), error: armError(a) });
				};
				if (c.pin && c.pinForArm) {
					return withPin();
				}
				const r = this.alarm.arm(mode, this.msgSource(msg.source), { pinOk: !c.pin });
				if (r.reason === 'pin') {
					return withPin();
				}
				await this.updateSimulation();
				return reply({ ok: r.ok, open: r.open.map(x => x.name), error: armError(r) });
			}
			case 'disarm': {
				if (c.pin) {
					const ok = this.checkPin(str(msg.pin), 'off', 'pin');
					return reply({ ok, error: ok ? undefined : this.pinError });
				}
				this.alarm.disarm(this.msgSource(msg.source));
				await this.updateSimulation();
				return reply({ ok: true });
			}
			case 'cancel':
				this.alarm.cancelArming('message');
				return reply({ ok: true });
			case 'ack': {
				if (c.pin && c.pinForAck) {
					const pin = str(msg.pin);
					if (!pin) {
						return reply({ ok: false, error: 'pin required' });
					}
					const ok = this.checkPin(pin, 'ack', 'pin');
					return reply({ ok, error: ok ? undefined : this.pinError });
				}
				await this.endTest();
				this.alarm.ack(this.msgSource(msg.source));
				return reply({ ok: true });
			}
			case 'testAlarm':
				return reply(await this.startTest(msg));
			case 'panic':
				this.alarm.panic(this.T.by.panic);
				return reply({ ok: true });
			case 'status':
				return reply({
					...this.alarm.status(),
					pinRequired: !!c.pin,
					pinForArm: !!(c.pin && c.pinForArm),
					pinForAck: !!(c.pin && c.pinForAck),
					// only the length, so the panel can accept a complete PIN without OK - never the PIN itself
					pinLength: c.pin ? String(c.pin).length : 0,
					autoArmAvailable:
						!!c.alarmEnabled &&
						this.presenceIds.length > 0 &&
						((!!c.presenceArm && c.presenceArm !== 'off') || !!c.presenceDisarm),
					simActive: this.sim.active,
					// which light switches the panel shows: only for an evening/morning light that is set up
					eveningAvailable: !!c.eveningLight && this.simLamps.some(l => l.type === 'evening'),
					morningAvailable: !!c.morningLight && this.simLamps.some(l => l.type === 'morning'),
					texts: { mode: this.T.mode, phase: this.T.phase },
					log: this.log_.slice(0, 20),
				});
			case 'getEnums': {
				const enums = await this.getForeignObjectsAsync('enum.functions.*', 'enum');
				const list = Object.entries(enums)
					.filter(([id]) => id.split('.').length === 3)
					.map(([id, o]) => {
						const n = o.common?.name;
						const name =
							typeof n === 'object'
								? (n as Record<string, string>)[this.sysLang] || (n as Record<string, string>).en
								: n;
						return { value: id, label: `${name || id} (${id})` };
					});
				return reply([{ value: '', label: '–' }, ...list]);
			}
			case 'walkStart': {
				const err = this.startWalk();
				return reply(
					err ? { error: this.tr(err) } : { result: this.tr('Walk test started – trigger every sensor now') },
				);
			}
			case 'echoTest':
				return reply(await this.echoTest(msg));
			case 'echoTestList':
				return reply(await this.echoTestList());
			case 'walkStatus':
				return reply({ result: this.walkText() });
			case 'walkStop':
				this.endWalk();
				return reply({ result: this.tr('Walk test stopped') });
			case 'nmStatus': {
				// box under "Alarm also to the ioBroker notifications": is the notification manager there and running?
				const nm = await this.getObjectViewAsync('system', 'instance', {
					startkey: 'system.adapter.notification-manager.',
					endkey: 'system.adapter.notification-manager.\u9999',
				});
				let alive = false;
				for (const r of nm.rows) {
					if ((await this.getForeignStateAsync(`${r.id}.alive`))?.val) {
						alive = true;
					}
				}
				const box = (text: string, color: string, bg: string): object => ({
					text,
					style: { color, background: bg, padding: '8px 12px', borderRadius: 4 },
				});
				if (!nm.rows.length) {
					return reply(box(this.tr(NM_MISSING), '#663c00', '#fff4e5'));
				}
				if (!alive) {
					return reply(box(this.tr(NM_STOPPED), '#663c00', '#fff4e5'));
				}
				return reply(box(this.tr(NM_OK), '#014361', '#e5f6fd'));
			}
			case 'getMessengers': {
				const inst = await this.getObjectViewAsync('system', 'instance', {
					startkey: 'system.adapter.',
					endkey: 'system.adapter.香',
				});
				// only the messengers this adapter knows (lib/messengers.ts), and only installed ones
				const list = listMessengers(inst.rows.map(r => r.id));
				return reply(list);
			}
			case 'test': {
				// directly here, so that a missing field (phone number, channel, ...) shows up at the button
				const errors: string[] = [];
				for (const row of this.config.notify || []) {
					if (row?.instance && row.enabled !== false) {
						await sendToMessenger(this, row, { title: 'Home Guard', text: this.T.test, alert: true }).catch(
							(e: Error) => errors.push(e.message),
						);
					}
				}
				this.log.info('Test notification sent');
				return reply(errors.length ? { error: errors.join('; ') } : { result: 'ok' });
			}
			// setup assistant: values of the form come as strings ("true", "undefined", …)
			case 'wizardNav':
				return reply({
					native: { wizStep: nextStep(Number(msg.step) || 0, Number(msg.dir) || 1, str(msg.need)) },
				});
			case 'wizardDefaults':
				return reply({ native: WIZARD_DEFAULTS[str(msg.step)] || {} });
			case 'wizardScan':
				return reply({ native: await this.wizardScan(msg) });
			case 'echoList':
				// player: only Echos that can play music (choice of the radio in the setup assistant)
				return reply(
					(await this.echoList())
						.filter(e => !msg.player || e.player)
						.map(e => ({ value: e.value, label: e.label })),
				);
			case 'wizardAlexa':
				return reply({ native: await this.wizardAlexa(msg) });
			case 'cameraList': {
				// names of the camera table: the unsaved ones of the form (jsonData) and the saved ones
				const given = Array.isArray(msg.names) ? msg.names.map(n => str(n).trim()) : [];
				const saved = this.allCameras().map(r => String(r.name).trim());
				const names = [...new Set([...given, ...saved].filter(Boolean))];
				return reply([{ value: '', label: '–' }, ...names.map(n => ({ value: n, label: n }))]);
			}
			case 'cameraTest':
				return reply(await this.cameraTest(str(msg.camera)));
			default:
				return reply({ error: `unknown command ${obj.command}` });
		}
	}

	/**
	 * Setup assistant: looks through the functions (and states) and suggests what fits - only for empty fields
	 *
	 * @param form current values of the form (strings; "undefined" when empty)
	 * @returns the settings to fill in, and a text with the result
	 */
	private async wizardScan(form: Record<string, unknown>): Promise<Record<string, unknown>> {
		const tr = this.tr;
		const empty = (k: string): boolean => {
			const v = form[k] ?? (this.config as unknown as Record<string, unknown>)[k];
			return v === undefined || v === null || v === '' || v === 'undefined' || v === 'null';
		};
		const out: Record<string, unknown> = {};
		const lines: string[] = [];
		// the open form wins over the saved settings: tables edited but not yet saved must not be replaced
		const cfg = <T>(k: string): T =>
			(form[k] !== undefined ? form[k] : (this.config as unknown as Record<string, unknown>)[k]) as T;
		// the functions with the roles of their states
		const enums = await this.getForeignObjectsAsync('enum.functions.*', 'enum');
		const infos: EnumInfo[] = [];
		for (const [id, o] of Object.entries(enums)) {
			if (id.split('.').length !== 3) {
				continue;
			}
			const n = o.common?.name;
			const name =
				typeof n === 'object'
					? (n as Record<string, string>)[this.sysLang] || (n as Record<string, string>).en
					: n;
			const roles: string[] = [];
			for (const sid of await this.enumStates(id)) {
				const so = await this.getForeignObjectAsync(sid);
				roles.push(String(so?.common?.role || ''));
			}
			infos.push({ id, name: String(name || id.split('.').pop()), roles });
		}
		const kinds: [ScanKind, string, string, string][] = [
			['perimeter', 'autoPerimeter', 'enumPerimeter', 'Doors and windows'],
			['full', 'autoFull', 'enumFull', 'Motion detectors'],
			['fire', 'autoFire', 'enumFire', 'Danger detectors'],
			['report', 'autoReport', 'enumReport', 'Report-only sensors'],
			['lamps', 'lampsAuto', 'enumLamps', 'Lamps on alarm'],
			['evening', 'simAuto', 'enumSimLamps', 'Evening light'],
			['morning', 'simAuto', 'enumMorningLamps', 'Morning light'],
			['presence', 'presenceAuto', 'enumPresence', 'Presence'],
		];
		for (const [kind, autoKey, enumKey, labelEn] of kinds) {
			const label = tr(labelEn);
			if (!empty(enumKey)) {
				lines.push(tr('%s: already chosen', label));
				continue;
			}
			const best = bestEnum(kind, infos);
			if (!best) {
				lines.push(tr('%s: nothing suitable found', label));
				continue;
			}
			out[autoKey] = true;
			out[enumKey] = best.id;
			if (kind === 'presence') {
				out.presenceEnabled = true;
			}
			lines.push(
				best.count === 1
					? tr('%s: "%s" (1 state)', label, best.name)
					: tr('%s: "%s" (%s states)', label, best.name, best.count),
			);
		}
		const view = await this.getObjectViewAsync('system', 'state', { startkey: '', endkey: '\u9999' });
		// sensors without functions - most people only have roles: by role, Homematic device type and the state
		// names of known adapters. They are listed unticked in the table; a tick takes them in
		const objects: Record<string, FinderObject> = {};
		for (const r of view.rows) {
			objects[r.id] = r.value;
		}
		for (const type of ['channel', 'device'] as const) {
			for (const r of (await this.getObjectViewAsync('system', type, { startkey: '', endkey: '\u9999' })).rows) {
				objects[r.id] = r.value;
			}
		}
		for (const [id, o] of Object.entries(await this.getForeignObjectsAsync('enum.rooms.*', 'enum'))) {
			objects[id] = o;
		}
		const instances: Record<string, boolean> = {};
		for (const r of (
			await this.getObjectViewAsync('system', 'instance', {
				startkey: 'system.adapter.',
				endkey: 'system.adapter.\u9999',
			})
		).rows) {
			instances[r.id.replace('system.adapter.', '')] = !!r.value?.common?.enabled;
		}
		const found = findSensors({ objects, instances, ownAdapter: this.name, lang: this.sysLang });
		const rows = [...(cfg<typeof this.config.sensors>('sensors') || [])].filter(r => r && r.id);
		const inTable = sameDevices(
			rows.map(r => r.id),
			objects,
		);
		const areas: [FoundCircuit, string, string, string][] = [
			['perimeter', 'enumPerimeter', 'autoPerimeter', 'Doors and windows'],
			['interior', 'enumFull', 'autoFull', 'Motion detectors'],
			['24h', 'enumFire', 'autoFire', 'Danger detectors'],
		];
		// a device in any chosen function is not offered again (also not as its alias or alias target)
		const inEnums = new Set<string>();
		for (const [, enumKey, autoKey] of areas) {
			const v = out[enumKey] ?? form[enumKey] ?? (this.config as unknown as Record<string, unknown>)[enumKey];
			const enumId = typeof v === 'string' && v !== 'undefined' && v !== 'null' ? v : '';
			const useEnum = out[autoKey] ?? cfg<unknown>(autoKey);
			if (enumId && useEnum !== false) {
				(await this.enumStates(enumId)).forEach(id => inEnums.add(id));
			}
		}
		const known = new Set([...inTable, ...sameDevices(inEnums, objects)]);
		const now = Date.now();
		let added = 0;
		for (const [circuit, enumKey, , labelEn] of areas) {
			const extra = found.filter(s => s.circuit === circuit && !known.has(s.id));
			if (!extra.length) {
				continue;
			}
			const states = await this.getForeignStatesAsync(extra.map(s => s.id));
			const noted = extra.map(s => ({ s, ...sensorNote(s, states[s.id], now, tr) }));
			// silent for a month or longer: at the end
			noted.sort((a, b) => Number(a.stale) - Number(b.stale));
			for (const { s, note } of noted) {
				rows.push({
					enabled: false,
					id: s.id,
					name: s.name,
					circuit,
					delayed: false,
					invert: s.invert,
					motion: s.motion,
					info: note,
					...(circuit === '24h'
						? { hazard: cfg<'alarm' | 'notify' | 'speech' | undefined>('hazardDefault') || 'speech' }
						: {}),
				});
				known.add(s.id);
			}
			added += extra.length;
			// unticked rows do not count as set up – tick the question, so that the page of the area is shown
			const flag = {
				perimeter: 'wizHasDoors',
				interior: 'wizHasMotion',
				'24h': 'wizHasFire',
				report: 'wizHasReport',
			}[circuit as string];
			if (flag && extra.length) {
				out[flag] = true;
			}
			const hasEnum = !empty(enumKey) || !!out[enumKey];
			lines.push(
				hasEnum
					? tr(
							'%s: %s more devices found – listed unticked in the sensor table, tick what should be watched',
							tr(labelEn),
							extra.length,
						)
					: tr(
							'%s: %s devices found – listed unticked in the sensor table, tick what should be watched',
							tr(labelEn),
							extra.length,
						),
			);
		}
		if (added) {
			out.sensors = rows;
		}
		// door lock: Nuki or a state with a lock role
		if (empty('lockId')) {
			// Nuki: not the Opener (its "lockState" means "ring to open active")
			const lock =
				view.rows.find(r => /^nuki[^.]*\.\d+\..*lockState$/i.test(r.id) && !/opener/i.test(r.id)) ||
				view.rows.find(r =>
					/^(value\.lock|switch\.lock(\.door)?|sensor\.lock)$/.test(String(r.value?.common?.role || '')),
				);
			if (lock) {
				out.lockEnabled = true;
				out.lockId = lock.id;
				// values that mean "unlocked": a number lock state (Nuki 3 unlocked, 5 unlatched, 6 lock'n'go), else
				// true - in ioBroker a lock switch is true = open (unlocked), false = locked
				out.lockValues = lock.value?.common?.type === 'number' ? '3,5,6' : 'true';
				lines.push(tr('Door lock: %s', lock.id));
			}
		}
		// messenger: the first instance that can send messages, Telegram first
		if (!(cfg<typeof this.config.notify>('notify') || []).some(r => r && r.instance)) {
			const inst = await this.getObjectViewAsync('system', 'instance', {
				startkey: 'system.adapter.',
				endkey: 'system.adapter.\u9999',
			});
			const ids = inst.rows
				.map(r => r.id.replace('system.adapter.', ''))
				// only messengers that work without further fields, Telegram first
				.filter(id => MESSENGERS[adapterOf(id)] && !MESSENGERS[adapterOf(id)].required)
				.sort(
					(a, b) =>
						Number(b.startsWith('telegram.')) - Number(a.startsWith('telegram.')) || a.localeCompare(b),
				);
			if (ids.length) {
				out.notify = [{ enabled: true, instance: ids[0], user: '', chatId: '' }];
				lines.push(tr('Messenger: %s', ids[0]));
			}
		}
		// only ticks on the page "What do you have?" - the state itself is chosen later on its page
		const insts = (
			await this.getObjectViewAsync('system', 'instance', {
				startkey: 'system.adapter.',
				endkey: 'system.adapter.\u9999',
			})
		).rows.map(r => r.id.replace('system.adapter.', ''));
		// Amazon Echo: offered on its own page (alarm and/or radio in the simulation)
		if (insts.some(id => /^alexa2\.\d+$/.test(id))) {
			const echos = await this.echoList();
			if (echos.length) {
				out.wizHasAlexa = true;
				if (!(cfg<typeof this.config.echos>('echos') || []).some(r => r && r.device)) {
					out.echos = echos.map(e => ({
						enabled: true,
						device: e.value,
						name: '',
						alarm: false,
						sim: false,
					}));
				}
				lines.push(
					`Alexa: ${echos.length} Echo${echos.length === 1 ? '' : 's'} (${echos.map(e => e.label).join(', ')})`,
				);
			}
		}
		const speaker = insts.find(id => /^(alexa2|sayit)\.\d+$/.test(id));
		if (speaker && empty('speechId')) {
			out.wizHasSpeaker = true;
			lines.push(tr('Speaker: %s', speaker));
		}
		// a real siren: role of a siren/alarm switch, or a writable state that is called "siren" itself
		// (not settings of other devices such as the acoustic alarm of a water detector)
		const siren = view.rows.find(
			r =>
				!r.id.startsWith(`${this.namespace}.`) &&
				r.value?.common?.write !== false &&
				(/^(switch\.alarm|switch\.siren|level\.siren)/.test(String(r.value?.common?.role || '')) ||
					/^(siren|sirene|alarm_?siren)$/i.test(r.id.split('.').pop() || '')),
		);
		if (siren && !(cfg<typeof this.config.sirens>('sirens') || []).some(r => r && r.id)) {
			out.wizHasSiren = true;
			lines.push(tr('Siren: %s', siren.id));
		}
		const lux = view.rows.filter(
			r => r.value?.common?.unit === 'lx' || r.value?.common?.role === 'value.brightness',
		);
		if (lux.length && empty('simLuxId')) {
			out.wizHasLux = true;
			lines.push(
				tr(
					'Brightness: %s state(s) with lux – whether one is outdoors, you check on the page "Light: evening"',
					lux.length,
				),
			);
		}
		out.wizScanInfo = lines.join('\n');
		return out;
	}

	/**
	 * Setup assistant, page "Alexa": takes the answers into the table of the Echos - the alarm settings for every
	 * Echo, the radio for the chosen Echo (or the first one with a player); rows of other Echos stay as they are
	 *
	 * @param form answers of the page (wizAlexa*, wizEcho*) and the current table (echos)
	 */
	private async wizardAlexa(form: Record<string, unknown>): Promise<Record<string, unknown>> {
		const found = await this.echoList();
		const yes = (v: unknown): boolean => v === true || v === 'true';
		const val = <T>(v: unknown, def: T): T => (v === undefined || v === null || v === '' ? def : (v as T));
		let rows = (Array.isArray(form.echos) ? (form.echos as EchoRow[]) : this.config.echos || []).filter(
			r => r?.device,
		);
		for (const e of found) {
			if (!rows.some(r => r.device === e.value)) {
				rows.push({ enabled: true, device: e.value, name: '' });
			}
		}
		const alarm = yes(form.wizAlexaAlarm);
		const sim = yes(form.wizAlexaSim);
		const simDevice =
			(typeof form.wizEchoSimDevice === 'string' && form.wizEchoSimDevice) ||
			found.find(e => e.player)?.value ||
			'';
		rows = rows.map(r => {
			const out: EchoRow = { ...r, alarm };
			if (alarm) {
				out.alarmVolume = val(form.wizEchoAlarmVolume, 100);
				out.alarmSound = String(val(form.wizEchoAlarmSound, 'siren'));
				out.alarmText = form.wizEchoAlarmText !== false && form.wizEchoAlarmText !== 'false';
			}
			out.sim = sim && r.device === simDevice;
			if (out.sim) {
				out.stations = String(val(form.wizEchoStations, ''));
				out.simVolume = val(form.wizEchoSimVolume, 40);
				out.window = val(form.wizEchoWindow, 'day');
				out.times = String(val(form.wizEchoTimes, ''));
				out.count = String(val(form.wizEchoCount, '1-3'));
				out.dur = String(val(form.wizEchoDur, '30-90'));
				out.learn = yes(form.wizEchoLearn);
			}
			return out;
		});
		return { echos: rows };
	}

	// ======================================================================
	// alarm events: notifications, actions, logbook
	// ======================================================================

	/**
	 * Name of a mode in the system language
	 *
	 * @param m mode
	 * @param T texts (system language by default)
	 */
	private modeName(m?: Mode, T: Texts = this.T): string {
		return T.mode[m || 'off'] || String(m);
	}

	/**
	 * Source of a message for notifications and the logbook: only known names
	 *
	 * @param v source given in the message
	 */
	private msgSource(v: unknown): string {
		// the source of a message is shown in notifications and the logbook - only known names, no free text
		const s = typeof v === 'string' ? v : '';
		return ['widget', 'message', 'state', 'schedule'].includes(s) ? s : 'message';
	}

	/**
	 * " (via ...)" text for a source
	 *
	 * @param s source
	 * @param T texts of the language
	 */
	private src(s?: string, T: Texts = this.T): string {
		return T.via(s ? (T.by[s] ?? s) : '');
	}

	/**
	 * An event of the alarm: notifications, speech, actions, logbook
	 *
	 * @param e event
	 * @param info details
	 */
	private async onAlarmEvent(e: AlarmEvent, info: EventInfo): Promise<void> {
		const c = this.config;
		// a sensor without a usable value (null, unknown text) is marked, it is not really "open"
		const names = (info.sensors || [])
			.map(s => (this.alarm?.isUnknown(s.id) ? `${s.name} (?)` : s.name))
			.join(', ');
		// disarmed: somebody comes home, even with an empty phone - the simulation (lamps, TV, Echo radio) stops at
		// once and stays off until the system is armed again or the presence detection sees somebody leave
		if (e === 'disarmed') {
			this.setArrived(true);
			this.startArrivedTimer();
		} else if (e === 'arming' || e === 'armedFull' || e === 'armedPerimeter' || e === 'armedNight') {
			this.setArrived(false);
		}
		// the text in a language: system language for messages, logbook and speech, English for the ioBroker log
		const textIn = (T: Texts): string => {
			switch (e) {
				case 'armedFull':
				case 'armedPerimeter':
				case 'armedNight':
					return T.armed(this.modeName(info.mode, T), this.src(info.source, T));
				case 'arming':
					return T.arming(
						this.modeName(info.mode, T),
						info.mode === 'full' ? num(c.exitDelayFull, 60) : num(c.exitDelayPerimeter, 0),
					);
				case 'disarmed':
					return T.disarmed(this.src(info.source, T));
				case 'armingFailed':
					return T.armingFailed(this.modeName(info.mode, T), names);
				case 'openWarning':
					return info.bypass
						? T.openBypass(this.modeName(info.mode, T), names)
						: T.openWarning(this.modeName(info.mode, T), names);
				case 'entry':
					return T.entry(info.sensor?.name || '', num(c.entryDelay, 30));
				case 'alarm':
					return info.panic ? T.panic(info.sensor?.name || '') : T.alarm(info.sensor?.name || '');
				case 'alarmMore':
					return T.alarmMore(info.sensor?.name || '', this.nameList(info.triggered, T));
				case 'alarmEnd':
					// acknowledged while armed: say clearly that it is not over - and whether a PIN was needed
					return info.acked && info.mode && info.mode !== 'off'
						? T.alarmAcked(this.src(info.source, T), !!c.pin && !c.pinForAck)
						: T.alarmEnd(this.src(info.source, T));
				case 'wrongPin':
					return T.wrongPin(this.wrongPin);
				case 'sabotage':
					return T.sabotage(names);
				case 'hazard':
					return T.hazard(info.sensor?.name || '');
				case 'report':
					return T.report(info.sensor?.name || '');
			}
			return '';
		};
		const text = textIn(this.T);
		let notify = false;
		let speech = false;
		switch (e) {
			case 'armedFull':
			case 'armedPerimeter':
			case 'armedNight':
				notify = c.notifyArmed;
				break;
			case 'arming':
				speech = c.speechArming;
				break;
			case 'disarmed':
				notify = c.notifyDisarmed;
				break;
			case 'armingFailed':
				notify = c.notifyArmingFailed;
				speech = c.speechArming;
				break;
			case 'openWarning':
				notify = c.notifyOpenWarning;
				speech = c.speechArming;
				break;
			case 'entry':
				notify = c.notifyEntry;
				speech = c.speechEntry;
				break;
			case 'alarm':
				notify = c.notifyAlarm;
				speech = c.speechAlarm;
				// the Echo text first (before any await): the Echo alarm starts at the same time and reads it;
				// a danger detector during a running alarm: the announcement names all sensors
				this.echoAlarmText =
					(info.triggered?.length ?? 0) > 1 ? this.T.alarm(this.nameList(info.triggered, this.T)) : text;
				// only while the alarm still runs: an acknowledge or disarm in the same moment must not leave
				// a repeat behind that sends "ALARM" every few minutes
				if (this.alarm.status().alarm) {
					this.startRepeat(this.echoAlarmText);
				}
				await this.setStateAsync('status.lastTrigger', info.sensor?.name || '', true);
				await this.setStateAsync('status.lastTriggerTime', Date.now(), true);
				if (c.notificationManager) {
					try {
						await this.registerNotification('home-guard', 'alarm', text);
					} catch (err) {
						this.log.debug(`Notification manager: ${(err as Error).message}`);
					}
				}
				break;
			case 'alarmMore': {
				// a further sensor during the alarm: message and logbook once per sensor, Echos and repeats name all
				notify = c.notifyAlarm;
				this.echoAlarmText = this.T.alarm(this.nameList(info.triggered, this.T));
				if (this.repeatTimer) {
					this.startRepeat(this.echoAlarmText);
				}
				break;
			}
			case 'alarmEnd':
				// acknowledged while armed: always told - it may have been somebody else at the panel
				notify = c.notifyAlarmEnd || (!!info.acked && !!info.mode && info.mode !== 'off');
				this.stopRepeat();
				break;
			case 'wrongPin':
				notify = c.notifyWrongPin;
				break;
			case 'sabotage':
				notify = c.notifySabotage;
				break;
			case 'report':
				notify = c.notifyReport !== false;
				break;
			case 'hazard':
				// danger detectors: message (and speech) per sensor, no sirens - those only with "full alarm"
				notify = c.notifyHazard !== false;
				speech = info.sensor?.hazard === 'speech';
				await this.setStateAsync('status.lastTrigger', info.sensor?.name || '', true);
				await this.setStateAsync('status.lastTriggerTime', Date.now(), true);
				if (c.notificationManager) {
					try {
						await this.registerNotification('home-guard', 'alarm', text);
					} catch (err) {
						this.log.debug(`Notification manager: ${(err as Error).message}`);
					}
				}
				break;
		}
		if (e === 'disarmed') {
			this.stopRepeat();
		}
		this.addLog(e, text);
		this.log.info(textIn(texts('en')));
		if (notify) {
			const isAlarm = e === 'alarm' || e === 'alarmMore';
			// camera pictures to Telegram: the cameras of the sensor (on the first alarm also those for every alarm)
			const cams = isAlarm && c.tgPhotos !== false ? this.camerasFor(info.sensor?.id, e === 'alarm') : [];
			const photos = cams.length > 0 && this.telegramRows().length > 0;
			this.notifyAll(text, false, isAlarm || e === 'entry' || e === 'sabotage' || e === 'hazard', false, {
				buttons: isAlarm,
				skipTelegram: photos,
			});
			if (photos) {
				this.bg(this.tgAlarm(text, cams), 'tgAlarm');
			}
		}
		if (speech && c.speechId) {
			// a failing speech output must not stop the actions (lock the door, shutters down, ...)
			try {
				await this.setForeignStateAsync(c.speechId, text.replace(/[^\p{L}\p{N}\s.,:–-]/gu, '').trim());
			} catch (err) {
				this.log.warn(`Speech output ${c.speechId} failed: ${this.errText(err)}`);
			}
		}
		await this.runActions(e);
	}

	/**
	 * Names of the sensors of an alarm for messages and announcements: the first four, then "and n more"
	 *
	 * @param names sensor names, the first one first
	 * @param T texts of the language
	 */
	private nameList(names: string[] | undefined, T: Texts): string {
		const list = (names || []).filter(Boolean);
		return list.slice(0, 4).join(', ') + (list.length > 4 ? T.andMore(list.length - 4) : '');
	}

	/**
	 * Repeats the alarm message until it is acknowledged
	 *
	 * @param text message
	 */
	private startRepeat(text: string): void {
		this.stopRepeat();
		const min = clamp(num(this.config.alarmRepeatMin, 0), 0, 120);
		if (min > 0 && this.config.notifyAlarm) {
			this.repeatTimer = this.setInterval(
				() => this.notifyAll(text, false, true, false, { buttons: true }),
				min * 60000,
			);
		}
	}

	/**
	 * Stops repeating the alarm message
	 */
	private stopRepeat(): void {
		if (this.repeatTimer) {
			this.clearInterval(this.repeatTimer);
			this.repeatTimer = undefined;
		}
	}

	/**
	 * sends a text to every configured messenger instance
	 *
	 * @param text message text
	 * @param test true for the test message of the settings
	 * @param alert true for alarms: severity "alert" for messengers that get the notification format
	 * @param quiet no warning in the log (silent duress alarm)
	 * @param opts Telegram: buttons under the message (alarm), leave Telegram out (it gets the camera pictures)
	 * @param opts.buttons buttons "acknowledge / siren off / false alarm" under the Telegram message
	 * @param opts.skipTelegram Telegram is left out here
	 */
	private notifyAll(
		text: string,
		test = false,
		alert = false,
		quiet = false,
		opts: { buttons?: boolean; skipTelegram?: boolean } = {},
	): void {
		for (const row of this.config.notify || []) {
			if (!row?.instance || row.enabled === false) {
				continue;
			}
			if (adapterOf(row.instance) === 'telegram') {
				if (opts.skipTelegram) {
					continue;
				}
				if (opts.buttons && this.tg && this.config.tgButtons !== false) {
					this.sendTo(row.instance, 'send', {
						...this.tgTarget(row),
						text,
						reply_markup: { inline_keyboard: this.tg.alarmKeyboard() },
					});
					continue;
				}
			}
			this.bg(this.notifyOne(row, text, alert, quiet), 'notifyOne');
		}
		if (test) {
			this.log.info('Test notification sent');
		}
	}

	/**
	 * Sends a text to one messenger instance in its own format (lib/messengers.ts)
	 *
	 * @param row row of the notification table
	 * @param text message
	 * @param alert true for alarms (higher priority where the messenger has one)
	 * @param quiet no warning in the log (silent duress alarm)
	 */
	private async notifyOne(row: MessengerRow, text: string, alert: boolean, quiet = false): Promise<void> {
		try {
			// a message to a stopped instance is lost without any error - at least say so in the log
			// (not for the silent duress alarm: nothing in the normal log may hint at it)
			if (alert && !quiet) {
				const alive = await this.getForeignStateAsync(`system.adapter.${row.instance}.alive`).catch(() => null);
				if (alive && alive.val !== true) {
					this.log.warn(`Messenger ${row.instance} is not running – this alarm message may not arrive`);
				}
			}
			await sendToMessenger(this, row, { title: 'Home Guard', text, alert });
		} catch (err) {
			this.log.warn(`Notification to ${row.instance} failed: ${(err as Error).message}`);
		}
	}

	/**
	 * Value from the settings: true, false, number or text
	 *
	 * @param v text
	 */
	private parseValue(v: string): ioBroker.StateValue {
		const s = String(v ?? '').trim();
		if (s === 'true') {
			return true;
		}
		if (s === 'false') {
			return false;
		}
		if (s !== '' && !isNaN(Number(s))) {
			return Number(s);
		}
		return s;
	}

	/**
	 * states written on an event (table "actions")
	 *
	 * @param e the event
	 */
	private async runActions(e: AlarmEvent | 'simStart' | 'simStop'): Promise<void> {
		for (const a of this.config.actions || []) {
			if (!a?.id || a.enabled === false) {
				continue;
			}
			const match =
				a.event === e ||
				(a.event === 'armed' && (e === 'armedFull' || e === 'armedPerimeter' || e === 'armedNight'));
			if (match) {
				// one failing device must not stop the other actions
				try {
					await this.setForeignStateAsync(a.id, this.parseValue(a.value), false);
				} catch (e) {
					this.log.warn(`Action ${a.id} failed: ${this.errText(e)}`);
				}
			}
		}
	}

	// ======================================================================
	// alarm outputs: lamps (on/blink) and sirens
	// ======================================================================

	/**
	 * Lamps and sirens on (or blink) and off again
	 *
	 * @param on on or off
	 */
	private async setOutputs(on: boolean): Promise<void> {
		const c = this.config;
		// a second trigger during the alarm must not take the blinking lamps as "before" or start a second blinker
		if (on === this.outputsOn) {
			return;
		}
		this.outputsOn = on;
		const gen = ++this.outputsGen;
		// still the current switch: an acknowledge or disarm during a slow "on" must not be overtaken by it
		const current = (): boolean => gen === this.outputsGen;
		if (on) {
			// a test alarm still running would take its own "on" values as "before" and switch the real sirens off
			// when its timer ends - a real alarm ends it first
			if (this.test) {
				await this.endTest(true);
				if (!current()) {
					return;
				}
			}
			// sirens first: lamps, Echos or a hanging adapter must never delay or stop them
			await this.sirens(true, current);
			if (!current()) {
				return;
			}
			this.lampsTouched.clear();
			for (const l of this.lampOuts) {
				if (!current()) {
					return;
				}
				try {
					const prev = (await this.getForeignStateAsync(l.id))?.val ?? l.off;
					if (!current()) {
						return;
					}
					l.prev = prev;
					this.lampsTouched.add(l.id);
					await this.setForeignStateAsync(l.id, l.on, false);
					if (!current()) {
						// an "off" overtook this lamp while it was being switched on: put it back here
						await this.setForeignStateAsync(l.id, c.lampsRestore !== false ? prev : l.on, false);
						return;
					}
					this.log.debug(`Alarm: lamp ${l.id} = ${JSON.stringify(l.on)} (before ${JSON.stringify(prev)})`);
				} catch (e) {
					this.log.warn(`Alarm lamp ${l.id} could not be switched on: ${this.errText(e)}`);
				}
			}
			if (current() && c.lampMode === 'blink' && this.lampsTouched.size) {
				this.blinkOn = true;
				const ms = clamp(num(c.blinkSec, 1), 0.5, 10) * 1000;
				this.blinkTimer = this.setInterval(() => {
					this.blinkOn = !this.blinkOn;
					for (const l of this.lampOuts) {
						if (this.lampsTouched.has(l.id)) {
							this.bg(
								this.setForeignStateAsync(l.id, this.blinkOn ? l.on : l.off, false),
								'setForeignStateAsync',
							);
						}
					}
				}, ms);
			}
			return;
		}
		if (this.blinkTimer) {
			this.clearInterval(this.blinkTimer);
			this.blinkTimer = undefined;
		}
		await this.sirens(false);
		for (const l of this.lampOuts) {
			if (!this.lampsTouched.has(l.id)) {
				continue; // not switched on by this alarm (yet) - leave it as it is
			}
			try {
				const back = c.lampsRestore !== false ? l.prev : l.on;
				await this.setForeignStateAsync(l.id, back, false);
				this.log.debug(`Alarm end: lamp ${l.id} back to ${JSON.stringify(back)}`);
			} catch (e) {
				this.log.warn(`Alarm lamp ${l.id} could not be switched back: ${this.errText(e)}`);
			}
		}
		this.lampsTouched.clear();
	}

	/**
	 * Sirens on or off. The real sirens are switched first and one by one (an error at one does not stop the
	 * others); the Echo alarm runs afterwards in the background, because alexa2 / the Amazon cloud can take long.
	 *
	 * @param on on or off
	 * @param current still the current switch of the outputs (stops a slow "on" overtaken by "off")
	 */
	private async sirens(on: boolean, current: () => boolean = () => true): Promise<void> {
		// own running times of single sirens end with the alarm
		for (const t of this.sirenTimers) {
			if (t) {
				this.clearTimeout(t);
			}
		}
		this.sirenTimers = [];
		const mode = this.alarm?.mode || 'off';
		for (const s of this.config.sirens || []) {
			if (!s?.id || s.enabled === false) {
				continue;
			}
			if (on && !current()) {
				return;
			}
			// "full" = outside siren only for full protection, "home" = inside siren only for perimeter/night;
			// an alarm while disarmed (danger detector, panic) sounds every siren
			const when = s.when || 'all';
			const runs =
				!on || mode === 'off' || when === 'all' || (when === 'full' ? mode === 'full' : mode !== 'full');
			if (!runs) {
				continue;
			}
			const off = this.parseValue(s.valueOff || 'false');
			try {
				await this.setForeignStateAsync(s.id, on ? this.parseValue(s.valueOn || 'true') : off, false);
				this.log.debug(`Siren ${s.id} ${on ? 'on' : 'off'}`);
			} catch (e) {
				this.log.warn(`Siren ${s.id} could not be switched ${on ? 'on' : 'off'}: ${this.errText(e)}`);
				continue;
			}
			const sec = clamp(num(s.durationSec, 0), 0, 3600);
			if (on && sec > 0) {
				this.sirenTimers.push(
					this.setTimeout(
						() => this.bg(this.setForeignStateAsync(s.id, off, false), 'setForeignStateAsync'),
						sec * 1000,
					),
				);
			}
		}
		if (on && !current()) {
			return;
		}
		this.bg(this.echoAlarm(on), 'echoAlarm');
	}

	// ======================================================================
	// test alarm: the chosen parts for a short time, marked as a test, without a real alarm
	// ======================================================================

	/**
	 * Starts a test alarm
	 *
	 * @param msg parts to test: notify, speech, lamps, sirens, actions (booleans) and duration (s)
	 */
	private async startTest(msg: Record<string, unknown>): Promise<{ result?: string; error?: string }> {
		const phase = this.alarm.status().phase;
		if (phase === 'alarm' || phase === 'entry' || this.outputsOn) {
			return { error: this.tr('A real alarm or an entry delay is running – no test possible') };
		}
		if (this.testStarting) {
			return { error: this.tr('A test alarm is just starting') };
		}
		this.testStarting = true;
		try {
			return await this.runTest(msg);
		} finally {
			this.testStarting = false;
		}
	}

	/**
	 * Switches the parts of a test alarm. The test is registered (with its end timer) before anything is switched,
	 * so whatever was switched is always put back - by the timer, an acknowledge or a real alarm.
	 *
	 * @param msg parts to test: notify, speech, lamps, sirens, actions (booleans) and duration (s)
	 */
	private async runTest(msg: Record<string, unknown>): Promise<{ result?: string; error?: string }> {
		const c = this.config;
		const T = this.T;
		await this.endTest();
		const on = (k: string, d: boolean): boolean =>
			msg[k] === undefined ? d : msg[k] === true || msg[k] === 'true';
		const duration = Math.min(300, Math.max(5, num(msg.duration, 15)));
		const text = `${T.testPrefix}${T.alarm(T.testTrigger)}`;
		const done: string[] = [];
		const sirenCount = (c.sirens || []).filter(x => x?.id && x.enabled !== false).length + this.alarmEchos().length;
		const actionCount = (c.actions || []).filter(a => a?.id && a.enabled !== false && a.event === 'alarm').length;
		const anything =
			(on('notify', true) && (c.notify || []).some(r => r?.instance && r.enabled !== false)) ||
			(on('speech', true) && !!c.speechId) ||
			(on('lamps', true) && this.lampOuts.length > 0) ||
			(on('sirens', false) && sirenCount > 0) ||
			(on('actions', false) && actionCount > 0);
		if (!anything) {
			return { result: this.tr('Nothing to test – nothing is set up for the ticked parts') };
		}
		this.addLog('test', text);
		this.log.info(`Test alarm for ${duration} s`);
		this.log.debug(
			`Test alarm: notify=${on('notify', true)} speech=${on('speech', true)} lamps=${on('lamps', true)} sirens=${on('sirens', false)} actions=${on('actions', false)}`,
		);
		if (on('notify', true) && (c.notify || []).some(r => r?.instance && r.enabled !== false)) {
			// the test shows every camera once, so each one can be checked
			const cams = c.tgPhotos !== false ? this.allCameras() : [];
			const photos = cams.length > 0 && this.telegramRows().length > 0;
			this.notifyAll(text, false, true, false, { buttons: true, skipTelegram: photos });
			if (photos) {
				this.bg(this.tgAlarm(text, cams, 1), 'tgAlarm');
			}
			this.log.debug('Test alarm: notifications sent');
			done.push(this.tr('notifications'));
		}
		const test: NonNullable<typeof this.test> = {
			timer: undefined,
			lamps: [],
			sirens: false,
			actions: false,
			actionPrev: new Map(),
		};
		test.timer = this.setTimeout(() => this.bg(this.endTest(), 'endTest'), duration * 1000);
		this.test = test;
		// still this test: an acknowledge or a real alarm during the start ends it - then nothing more is switched
		const alive = (): boolean => this.test === test;
		const aborted = { error: this.tr('The test alarm was ended') };
		if (on('speech', true) && c.speechId) {
			try {
				await this.setForeignStateAsync(c.speechId, text.replace(/[^\p{L}\p{N}\s.,:–-]/gu, '').trim());
				this.log.debug(`Test alarm: speech output to ${c.speechId}`);
				done.push(this.tr('speech output'));
			} catch (e) {
				this.log.warn(`Test alarm: speech output to ${c.speechId} failed: ${this.errText(e)}`);
			}
		}
		if (on('lamps', true) && this.lampOuts.length) {
			for (const l of this.lampOuts) {
				if (!alive()) {
					return aborted;
				}
				try {
					const prev = (await this.getForeignStateAsync(l.id))?.val ?? l.off;
					if (!alive()) {
						return aborted;
					}
					test.lamps.push({ ...l, prev });
					await this.setForeignStateAsync(l.id, l.on, false);
					this.log.debug(
						`Test alarm: lamp ${l.id} = ${JSON.stringify(l.on)} (before ${JSON.stringify(prev)})`,
					);
				} catch (e) {
					this.log.warn(`Test alarm: lamp ${l.id} could not be switched: ${this.errText(e)}`);
				}
			}
			if (!alive()) {
				return aborted;
			}
			if (c.lampMode === 'blink') {
				let lit = true;
				test.blink = this.setInterval(
					() => {
						lit = !lit;
						for (const l of test.lamps) {
							this.bg(this.setForeignStateAsync(l.id, lit ? l.on : l.off, false), 'setForeignStateAsync');
						}
					},
					clamp(num(c.blinkSec, 1), 0.5, 10) * 1000,
				);
			}
			done.push(test.lamps.length === 1 ? this.tr('1 lamp') : this.tr('%s lamps', test.lamps.length));
		}
		if (on('sirens', false) && sirenCount) {
			if (!alive()) {
				return aborted;
			}
			this.echoAlarmText = text;
			test.sirens = true;
			await this.sirens(true, alive);
			this.log.debug(`Test alarm: ${sirenCount} siren(s) on`);
			done.push(sirenCount === 1 ? this.tr('1 siren') : this.tr('%s sirens', sirenCount));
		}
		if (on('actions', false) && actionCount) {
			// remember what the "alarm" actions switch, so the end of the test can put it back
			// (before, devices without an own "alarm ended" action simply stayed on - issue #1)
			for (const a of c.actions || []) {
				if (a?.id && a.enabled !== false && a.event === 'alarm' && !test.actionPrev.has(a.id)) {
					const prev = (await this.getForeignStateAsync(a.id).catch(() => null))?.val ?? null;
					test.actionPrev.set(a.id, prev);
					this.log.debug(`Test alarm: action ${a.id} = ${a.value} (before ${JSON.stringify(prev)})`);
				}
			}
			if (!alive()) {
				return aborted;
			}
			test.actions = true;
			await this.runActions('alarm');
			done.push(actionCount === 1 ? this.tr('1 action') : this.tr('%s actions', actionCount));
		}
		return {
			result: done.length
				? this.tr('Test running for %s s: %s', duration, done.join(', '))
				: this.tr('Nothing to test – nothing is set up for the ticked parts'),
		};
	}

	/**
	 * Ends a running test alarm: lamps as before, sirens off, actions of "alarm ended"
	 *
	 * @param byAlarm ended by a real alarm (restores everything first; otherwise a real alarm that started meanwhile keeps its outputs)
	 */
	private async endTest(byAlarm = false): Promise<void> {
		const test = this.test;
		if (!test) {
			return;
		}
		this.test = null;
		if (test.timer) {
			this.clearTimeout(test.timer);
		}
		if (test.blink) {
			this.clearInterval(test.blink);
		}
		for (const l of test.lamps) {
			if (this.outputsOn && !byAlarm) {
				return; // a real alarm started meanwhile: its outputs stay as they are
			}
			try {
				await this.setForeignStateAsync(l.id, l.prev, false);
				this.log.debug(`Test end: lamp ${l.id} back to ${JSON.stringify(l.prev)}`);
			} catch (e) {
				this.log.warn(`Test end: lamp ${l.id} could not be switched back: ${this.errText(e)}`);
			}
		}
		if (this.outputsOn && !byAlarm) {
			return; // a real alarm started meanwhile: sirens and actions stay as they are
		}
		if (test.sirens) {
			await this.sirens(false);
			this.log.debug('Test end: sirens off');
		}
		if (test.actions && (byAlarm || !this.outputsOn)) {
			// own "alarm ended" actions run as configured; every other device switched by the test gets its old value back
			const endIds = new Set(
				(this.config.actions || [])
					.filter(a => a?.id && a.enabled !== false && a.event === 'alarmEnd')
					.map(a => a.id),
			);
			await this.runActions('alarmEnd');
			for (const [id, prev] of test.actionPrev) {
				if (endIds.has(id)) {
					this.log.debug(`Test end: action ${id} handled by its "alarm ended" action`);
				} else if (prev !== null) {
					try {
						await this.setForeignStateAsync(id, prev, false);
						this.log.debug(`Test end: action ${id} back to ${JSON.stringify(prev)}`);
					} catch (e) {
						this.log.warn(`Test end: action ${id} could not be switched back: ${this.errText(e)}`);
					}
				} else {
					this.log.debug(`Test end: action ${id} had no value before - left as it is`);
				}
			}
		}
		this.log.debug('Test alarm ended');
		this.addLog('test', this.T.testEnd);
	}

	// ======================================================================
	// status states
	// ======================================================================

	/**
	 * Writes the status states
	 *
	 * @param s status
	 */
	private async publishAlarm(s: AlarmStatus): Promise<void> {
		// while starting: setting up the sensors already publishes "off" - the status of the last run must stay
		// until it is restored, otherwise a stop in this moment would lose an armed state or a running alarm
		if (this.restoring) {
			return;
		}
		const json = JSON.stringify(s);
		const countdownOnly =
			this.lastStatusJson &&
			json.replace(/"countdown":\d+/, '') === this.lastStatusJson.replace(/"countdown":\d+/, '');
		this.lastStatusJson = json;
		await this.setStateChangedAsync('status.countdown', s.countdown, true);
		// arming ends a running walk test
		if (this.walk && s.mode !== 'off') {
			this.endWalk();
		}
		if (countdownOnly) {
			return;
		}
		await this.setStateChangedAsync('status.mode', s.mode, true);
		await this.setStateChangedAsync('control.mode', s.mode, true);
		await this.setStateChangedAsync('status.phase', s.phase, true);
		// kept for a restart during an exit delay: the mode armed before is not lost
		await this.setStateChangedAsync('status.armingFrom', s.armingFrom, true);
		// the sensor of an entry delay too: after a restart in the entry delay the right one is named
		if (s.phase === 'entry' && s.lastTrigger) {
			await this.setStateChangedAsync('status.lastTrigger', s.lastTrigger, true);
		}
		await this.setStateChangedAsync(
			'status.armed',
			s.phase === 'armed' || s.phase === 'entry' || s.phase === 'alarm',
			true,
		);
		await this.setStateChangedAsync('status.alarm', s.alarm, true);
		await this.setStateChangedAsync('status.entry', s.entry, true);
		const text =
			s.phase === 'disarmed' ? this.T.phase.disarmed : `${this.T.phase[s.phase]} – ${this.modeName(s.mode)}`;
		await this.setStateChangedAsync('status.text', text, true);
		await this.setStateChangedAsync('status.openContacts', JSON.stringify(s.openContacts.map(o => o.name)), true);
		await this.setStateChangedAsync('status.openCount', s.openContacts.length, true);
		await this.setStateChangedAsync('status.bypassed', JSON.stringify(s.bypassed.map(o => o.name)), true);
		await this.setStateChangedAsync('status.readyFull', s.readyFull, true);
		await this.setStateChangedAsync('status.readyPerimeter', s.readyPerimeter, true);
		await this.updateSimulation();
	}

	/**
	 * Writes the presence states
	 */
	private async publishPresence(): Promise<void> {
		// one person may have several states (GPS, ping, ...): at home when one of them says so
		const persons = new Map<string, boolean>();
		for (const id of this.presenceIds) {
			const name = this.personOf.get(id) || id;
			persons.set(name, persons.get(name) || false || !!this.presenceVals.get(id));
		}
		const list = [...persons.entries()]
			.map(([name, home]) => ({ name, home }))
			.sort((a, b) => a.name.localeCompare(b.name));
		const home = list.filter(p => p.home).length;
		await this.setStateChangedAsync('status.presentCount', home, true);
		await this.setStateChangedAsync('status.present', JSON.stringify(list), true);
		await this.setStateChangedAsync('status.someoneHome', home > 0 || !this.presenceIds.length, true);
	}

	/**
	 * Adds an entry to the logbook
	 *
	 * @param type event
	 * @param text text
	 */
	private addLog(type: string, text: string): void {
		this.log_.unshift({ ts: Date.now(), type, text });
		this.log_ = this.log_.slice(0, Math.max(10, num(this.config.logSize, 100)));
		this.bg(this.setStateAsync('status.log', JSON.stringify(this.log_), true), 'setStateAsync');
	}

	// ======================================================================
	// presence simulation
	// ======================================================================

	/** should the simulation run now? */
	private simWanted(): boolean {
		const c = this.config;
		if (!c.simEnabled || !this.simLamps.length) {
			return false;
		}
		const st = this.alarm?.status();
		const armedFull = !!st && st.mode === 'full' && st.phase !== 'disarmed';
		const away = this.presenceIds.length > 0 && !this.someoneHome() && !this.arrived;
		switch (c.simCoupling) {
			case 'alarm':
				return armedFull;
			case 'away':
				return away;
			case 'alarmOrAway':
				return armedFull || away;
			default:
				return false;
		}
	}

	/**
	 * Starts or stops the simulation as wanted
	 */
	private async updateSimulation(): Promise<void> {
		// not before the start is complete: lamps and presence must be known
		if (!this.sim || !this.started) {
			return;
		}
		const want = !!this.config.simEnabled && this.simLamps.length > 0 && this.simWanted();
		// first decision after a restart: a simulation that was running goes on without a new log entry or message
		const quiet = this.simRestoring;
		this.simRestoring = false;
		if (want === this.lastSimActive) {
			return;
		}
		this.lastSimActive = want;
		if (want) {
			this.learner.reset();
			this.sim.start();
			this.evening.replan(); // with the simulation the evening/morning light always switches off too
			if (quiet) {
				return;
			}
			if (this.config.notifySim) {
				this.notifyAll(this.T.simStart);
			}
			this.addLog('simStart', this.T.simStart);
			await this.runActions('simStart');
		} else {
			this.sim.stop();
			this.evening.replan();
			if (this.config.notifySim) {
				this.notifyAll(this.T.simStop);
			}
			this.addLog('simStop', this.T.simStop);
			await this.runActions('simStop');
		}
	}

	/**
	 * Plan of the current evening
	 *
	 * @param now current time
	 */
	private makePlan(now: number): PlanStep[] {
		// with the evening/morning light, those lamps belong to it and not to the simulation
		const lamps = this.simLamps.filter(
			// handed to the evening/morning light only when that really switches them on - with only "off"
			// switched on, the simulation still switches them on while nobody is at home
			l =>
				!(l.type === 'evening' && this.eveningOn() && this.lightSw.eveningOn) &&
				!(l.type === 'morning' && this.morningOn() && this.lightSw.morningOn),
		);
		// the current evening (until 12:00 the one before) and the next one, so there is always something ahead
		const first = eveningNoon(now);
		return [...this.planOne(first, now, lamps), ...this.planOne(atMinutes(first, 24 * 60), now, lamps)].sort(
			(a, b) => a.at - b.at,
		);
	}

	/**
	 * Plan of the evening light: only the evening lamps, at dusk on and at "lights out" off
	 *
	 * @param now current time
	 */
	private makeEveningPlan(now: number): PlanStep[] {
		const first = eveningNoon(now);
		// evening and morning planned on their own: one lamp can be both, and each has its own switches; while the
		// simulation runs (nobody at home) the lamps it switches on are always switched off again, even with only
		// "on" switched on - nobody else would
		const part = (type: LampType, on: boolean, off: boolean): PlanStep[] => {
			const lamps = this.simLamps.filter(l => l.type === type);
			return [
				...this.planOne(first, now, lamps, true),
				...this.planOne(atMinutes(first, 24 * 60), now, lamps, true),
			].filter(st => (st.on ? on : off || this.sim.active));
		};
		return [
			...(this.eveningOn() ? part('evening', this.lightSw.eveningOn, this.lightSw.eveningOff) : []),
			...(this.morningOn() ? part('morning', this.lightSw.morningOn, this.lightSw.morningOff) : []),
		].sort((a, b) => a.at - b.at);
	}

	/** @returns the evening light is switched on and has lamps - every evening, independent of the simulation */
	private eveningOn(): boolean {
		return (
			(this.lightSw.eveningOn || this.lightSw.eveningOff) &&
			!!this.config.eveningLight &&
			this.simLamps.some(l => l.type === 'evening')
		);
	}

	/** @returns the morning light is switched on and has lamps */
	private morningOn(): boolean {
		return (
			(this.lightSw.morningOn || this.lightSw.morningOff) &&
			!!this.config.morningLight &&
			this.simLamps.some(l => l.type === 'morning')
		);
	}

	/**
	 * Starts, re-plans or stops the evening and morning light after the settings or the lamps changed
	 * (never catches up: steps already due are not carried out)
	 */
	private updateEvening(): void {
		if (this.eveningOn() || this.morningOn()) {
			const lamps = this.simLamps.filter(
				l => (l.type === 'evening' && this.eveningOn()) || (l.type === 'morning' && this.morningOn()),
			).length;
			this.log.info(`Evening/morning light active for ${lamps} lamps`);
			if (this.evening.active) {
				this.evening.replan();
			} else {
				this.evening.start();
			}
		} else {
			const wasRunning = this.evening.active;
			this.evening.stop();
			// the evening light was switched off while nobody is at home: the lamps it switched on now belong to the
			// simulation, which switches them off with its plan (otherwise they would stay on all night)
			if (wasRunning && this.sim.active) {
				this.sim.adopt(this.simLamps.filter(l => l.type === 'evening' || l.type === 'morning').map(l => l.id));
				this.sim.replan();
			}
		}
	}

	/**
	 * Is a time inside the learning window of a lamp: a device with an own time window uses that window,
	 * everything else the window of the settings
	 *
	 * @param id state ID of the lamp or device
	 * @param ts time in ms
	 */
	private inLearnWindowFor(id: string, ts: number): boolean {
		// a device with its own time window (whole day, own times) is learned and replayed in that window
		const dev = this.simLamps.find(l => l.id === id && l.type === 'device' && l.window);
		if (!dev) {
			return this.inLearnWindow(ts);
		}
		const d = new Date(ts);
		const m = d.getHours() * 60 + d.getMinutes();
		const from =
			dev.window === 'day'
				? Math.max(0, hmMin(this.config.simWake) < 0 ? 390 : hmMin(this.config.simWake))
				: hmMin(dev.from);
		const to =
			dev.window === 'day' ? (hmMin(this.config.simEnd) < 0 ? 1350 : hmMin(this.config.simEnd)) : hmMin(dev.to);
		if (from < 0 || to < 0) {
			return true;
		}
		return from <= to ? m >= from && m < to : m >= from || m < to;
	}

	/**
	 * Is a time inside the learning window of the settings (always, only when dark, or between two times)?
	 *
	 * @param ts time in ms
	 */
	private inLearnWindow(ts: number): boolean {
		const c = this.config;
		const d = new Date(ts);
		if (c.simLearnWindow === 'times') {
			const m = d.getHours() * 60 + d.getMinutes();
			const hm = (v: string, f: number): number => {
				const x = /^(\d{1,2}):(\d{2})$/.exec(String(v || '').trim());
				return x ? Number(x[1]) * 60 + Number(x[2]) : f;
			};
			const from = hm(c.simLearnFrom, 15 * 60);
			const to = hm(c.simLearnTo, 2 * 60);
			return from <= to ? m >= from && m < to : m >= from || m < to;
		}
		if (c.simLearnWindow === 'dark') {
			const sun = sunTimes(d, this.lat, this.lon);
			if (!sun) {
				return polarState(d, this.lat) !== 'day'; // polar night: always dark, polar day: never
			}
			return ts >= sun.sunset - num(c.simLearnDarkOffset, 30) * 60000 || ts < sun.sunrise;
		}
		return true;
	}

	/**
	 * Plan of one evening
	 * Plan of one evening and the following morning
	 *
	 * @param noon 12:00 of the evening day
	 * @param now current time
	 * @param lamps lamps of this plan
	 * @param eveningLight true: plan of the evening light (dusk only, no visits)
	 */
	private planOne(noon: number, now: number, lamps: SimLamp[], eveningLight = false): PlanStep[] {
		const c = this.config;
		const sun = sunTimes(new Date(noon), this.lat, this.lon);
		const polar = sun ? null : polarState(new Date(noon), this.lat);
		// near the poles: in polar night it is dark all afternoon (lamps from 15:00), in polar day no lamp is needed
		let sunset = sun ? sun.sunset : polar === 'night' ? atMinutes(noon, 3 * 60) : noon + 6 * 3600000;
		if (polar === 'day') {
			lamps = lamps.filter(l => l.type !== 'evening' && l.type !== 'morning');
		}
		const next = sunTimes(new Date(atMinutes(noon, 24 * 60)), this.lat, this.lon);
		const nextPolar = next ? null : polarState(new Date(atMinutes(noon, 24 * 60)), this.lat);
		// lux below the threshold today: dusk starts then (if earlier)
		if (this.luxDuskTs && eveningKey(this.luxDuskTs) === eveningKey(noon) && eveningKey(noon) === eveningKey(now)) {
			sunset = Math.min(sunset, this.luxDuskTs - num(c.simStartOffset, -30) * 60000);
		}
		return planEvening(
			noon,
			sunset,
			lamps,
			{
				mode: eveningLight ? 'dusk' : c.simMode || 'dusk',
				startOffset: num(c.simStartOffset, -30),
				startRandom: num(c.simStartRandom, 20),
				end: c.simEnd || '22:30',
				endRandom: num(c.simEndRandom, 45),
				weekendLater: num(c.simWeekendLater, 45),
				visits: eveningLight ? 0 : num(c.simVisits, 4),
				visitMin: num(c.simVisitMin, 2),
				visitMax: num(c.simVisitMax, 15),
				learnDays: clamp(num(c.simLearnDays, 28), 1, 365),
				jitter: num(c.simJitter, 15),
				learnPick: c.simLearnPick === 'weekday' ? 'weekday' : 'kind',
				deviceMin: clamp(num(c.simDeviceMin, 60), 5, 600),
				deviceMax: clamp(num(c.simDeviceMax, 180), 5, 600),
				deviceCount: clamp(num(c.simDeviceCount, 1), 1, 5),
				wake: c.simWake || '06:30',
				wakeRandom: clamp(num(c.simWakeRandom, 20), 0, 120),
				wakeWeekendLater: clamp(num(c.simWakeWeekendLater, 60), 0, 240),
				// polar night: no sunrise - the morning lamps go off at noon at the latest (or the set time)
				sunriseNext: next ? next.sunrise : nextPolar === 'night' ? atMinutes(noon, 24 * 60) : undefined,
				morningOffOffset: clamp(num(c.simMorningOffOffset, 5), -120, 240),
				morningOffRandom: clamp(num(c.simMorningOffRandom, 25), 0, 120),
				morningOffTime: c.simMorningOffTime || '',
				morningBright:
					this.luxBrightTs && eveningKey(this.luxBrightTs) === eveningKey(noon)
						? this.luxBrightTs
						: undefined,
				learnFilter: (ts, id) => this.inLearnWindowFor(id, ts),
			},
			this.learner,
		);
	}

	/**
	 * Brightness changed: the evening may start earlier
	 *
	 * @param lux brightness
	 */
	private onLux(lux: number): void {
		const c = this.config;
		if (isNaN(lux)) {
			return;
		}
		const now = Date.now();
		const hour = new Date(now).getHours();
		// morning: bright enough outside - the morning lamps go off (once per morning)
		const above = num(c.simMorningLuxAbove, 0);
		if (
			above > 0 &&
			lux > above &&
			hour >= 4 &&
			hour < 12 &&
			(!this.luxBrightTs || new Date(this.luxBrightTs).toDateString() !== new Date(now).toDateString())
		) {
			this.luxBrightTs = now;
			const automatic = (this.morningOn() && this.lightSw.morningOff) || this.sim.active;
			if (automatic) {
				for (const id of new Set(this.simLamps.filter(l => l.type === 'morning').map(l => l.id))) {
					if (this.simLampVals.get(id)) {
						this.bg(this.switchLamp(id, false), 'switchLamp');
					}
				}
			}
			this.sim.replan();
			this.evening.replan();
		}
		if (!c.simLuxBelow) {
			return;
		}
		if (lux < c.simLuxBelow && hour >= 14 && (!this.luxDuskTs || eveningKey(this.luxDuskTs) !== eveningKey(now))) {
			this.luxDuskTs = now;
			this.sim.replan();
			this.evening.replan();
		}
	}

	/**
	 * Switches a simulation lamp
	 *
	 * @param id state ID
	 * @param on on or off
	 */
	private async switchLamp(id: string, on: boolean): Promise<void> {
		const echo = this.echoSim.get(id);
		if (echo) {
			return this.echoPlay(echo, on);
		}
		const { on: vOn, off } = await this.onOffValues(id);
		// own values of the row (e.g. a scene for the TV), otherwise true/false or maximum/0
		const lamp = this.simLamps.find(l => l.id === id);
		const own = on ? lamp?.valueOn : lamp?.valueOff;
		await this.setForeignStateAsync(id, own ? this.parseValue(own) : on ? vOn : off, false);
	}

	// ======================================================================
	// Amazon Echo (alexa2): radio in the simulation, sound and announcement on alarm
	// ======================================================================

	/**
	 * Radio on an Echo on or off
	 *
	 * @param row the Echo row
	 * @param on play (a station of the row, a random one of several) or pause
	 */
	private async echoPlay(row: EchoRow, on: boolean): Promise<void> {
		const dev = row.device;
		try {
			if (!on) {
				await this.setForeignStateAsync(`${dev}.Player.controlPause`, true, false);
				return;
			}
			const vol = Number(row.simVolume);
			if (row.simVolume !== '' && row.simVolume != null && vol >= 0 && vol <= 100) {
				await this.setForeignStateAsync(`${dev}.Player.volume`, Math.round(vol), false);
			}
			const list = String(row.stations || '')
				.split(',')
				.map(x => x.trim())
				.filter(Boolean);
			const station = list.length ? list[Math.floor(Math.random() * list.length)] : '';
			if (!station) {
				await this.setForeignStateAsync(`${dev}.Player.controlPlay`, true, false); // what played last
			} else if (/^[sp]\d+$/i.test(station)) {
				await this.setForeignStateAsync(`${dev}.Player.TuneIn-Station`, station, false);
			} else {
				// a station by its name: as if it was asked for by voice
				const say = this.sysLang === 'de' ? `spiele ${station}` : `play ${station}`;
				await this.setForeignStateAsync(`${dev}.Commands.textCommand`, say, false);
			}
		} catch (e) {
			this.log.warn(`Echo ${dev}: ${(e as Error).message}`);
		}
	}

	/** Echos used on alarm */
	private alarmEchos(): EchoRow[] {
		return (this.config.echos || []).filter(r => r?.device && r.enabled !== false && r.alarm);
	}

	/**
	 * Alarm on the Echos: volume, sound and (optionally) the alarm text, repeated while the alarm runs
	 *
	 * @param on alarm starts or ends
	 */
	private async echoAlarm(on: boolean): Promise<void> {
		if (this.echoAlarmTimer) {
			this.clearTimeout(this.echoAlarmTimer);
			this.echoAlarmTimer = undefined;
		}
		const echos = this.alarmEchos();
		if (!echos.length) {
			return;
		}
		if (!on) {
			this.echoAlarmRun++;
			if (this.echoAlarmUntil) {
				this.echoAlarmUntil = 0;
				for (const r of echos) {
					await this.setForeignStateAsync(`${r.device}.Commands.deviceStop`, true, false).catch(() => {});
					const before = this.echoVolBefore.get(r.device);
					if (before !== undefined) {
						await this.echoSequence(r.device, [{ command: 'volume', value: before }]);
					}
				}
				this.echoVolBefore.clear();
				this.echoAlarmSound.clear();
			}
			return;
		}
		// as the sirens: the alarm duration of the settings, 0 = until the alarm is acknowledged or disarmed
		const secs = clamp(num(this.config.alarmDuration, 180), 0, 3600);
		this.echoAlarmUntil = secs > 0 ? Date.now() + Math.max(20, secs) * 1000 : Number.MAX_SAFE_INTEGER;
		const run = ++this.echoAlarmRun;
		// still this alarm and not over: checked before every Echo, so an acknowledge in the middle of a round
		// does not let the remaining Echos play once more at alarm volume after their volume was set back
		const active = (): boolean =>
			run === this.echoAlarmRun && !!this.echoAlarmUntil && Date.now() < this.echoAlarmUntil;
		// remember the volume once per alarm, to set it back afterwards; check the sound once
		for (const r of echos) {
			if (!this.echoVolBefore.has(r.device)) {
				const st = await this.getForeignStateAsync(`${r.device}.Player.volume`).catch(() => null);
				const before = Number(st?.val);
				if (st && st.val !== null && Number.isFinite(before)) {
					this.echoVolBefore.set(r.device, before);
				}
			}
			if (!this.echoAlarmSound.has(r.device)) {
				this.echoAlarmSound.set(r.device, await this.echoSoundFor(r.device, r.alarmSound));
			}
		}
		// one round: sounds, text, sounds - the next round starts when the last one should be over
		const round = async (): Promise<void> => {
			this.echoAlarmTimer = undefined;
			if (!active()) {
				return;
			}
			const words = (this.echoAlarmText || this.T.phase.alarm || 'Alarm')
				.replace(/[^\p{L}\p{N}\s.,:–-]/gu, '')
				.trim()
				.replace(/[<>&]/g, ' ');
			let longest = 10;
			for (const r of echos) {
				if (!active()) {
					return;
				}
				const nodes = this.echoAlarmNodes(r, words, this.echoAlarmSound.get(r.device));
				longest = Math.max(longest, this.echoRoundSecs(nodes));
				try {
					await this.echoSequence(r.device, nodes);
				} catch (e) {
					this.log.warn(`Echo ${r.device}: ${(e as Error).message}`);
				}
			}
			if (active()) {
				this.echoAlarmTimer = this.setTimeout(() => this.bg(round(), 'echoAlarm'), longest * 1000);
			}
		};
		await round();
	}

	/**
	 * The sound to play on an Echo: the chosen one, if alexa2 still offers it, else a replacement
	 * (Amazon may rename or remove sounds - then the alarm must still sound)
	 *
	 * @param device device object
	 * @param choice siren, bell or horn from the table
	 * @returns sound id for alexa-remote, '' = none
	 */
	private async echoSoundFor(device: string, choice?: string | null): Promise<string> {
		const wanted = ECHO_SOUNDS[choice ?? 'siren'] ?? '';
		if (!wanted) {
			return '';
		}
		const obj = await this.getForeignObjectAsync(`${device}.Commands.sound`).catch(() => null);
		const states = obj?.common?.states;
		const offered = states && typeof states === 'object' && !Array.isArray(states) ? Object.keys(states) : [];
		if (!offered.length || offered.includes(wanted)) {
			// no list (older alexa2): try the chosen one
			return wanted;
		}
		const other = ECHO_SOUND_FALLBACK.find(id => offered.includes(id)) || offered[0];
		const key = `${device}|${wanted}`;
		if (!this.echoSoundWarned.has(key)) {
			this.echoSoundWarned.add(key);
			this.log.warn(
				`Echo ${device}: Amazon no longer offers the sound "${wanted}" - "${other}" is played instead. Please tell the developer.`,
			);
		}
		return other;
	}

	/**
	 * Estimated length of one alarm round in seconds
	 *
	 * @param nodes commands of the round
	 */
	private echoRoundSecs(nodes: { command: string; value: string | number }[]): number {
		let secs = 1;
		for (const n of nodes) {
			if (n.command === 'sound') {
				secs += ECHO_SOUND_SECS;
			} else if (n.command === 'speak') {
				secs += 1.5 + String(n.value).length * ECHO_SPEAK_SECS_PER_CHAR;
			}
		}
		return Math.ceil(secs);
	}

	/**
	 * One alarm round of an Echo row: volume, sounds, text, sounds - played one after the other
	 *
	 * @param r row of the Echo table (also unsaved values from the test button)
	 * @param words text to speak
	 * @param sound sound id (checked by echoSoundFor)
	 */
	private echoAlarmNodes(
		r: Pick<EchoRow, 'alarmVolume' | 'alarmText'>,
		words: string,
		sound?: string,
	): { command: string; value: string | number }[] {
		const v = Number(r.alarmVolume);
		const vol = r.alarmVolume !== '' && r.alarmVolume != null && v >= 0 && v <= 100 ? Math.round(v) : 100;
		const nodes: { command: string; value: string | number }[] = [{ command: 'volume', value: vol }];
		const sounds = (n: number): void => {
			for (let i = 0; sound && i < n; i++) {
				nodes.push({ command: 'sound', value: sound });
			}
		};
		sounds(ECHO_SOUNDS_BEFORE);
		if (r.alarmText !== false && words) {
			nodes.push({ command: 'speak', value: words });
		}
		sounds(ECHO_SOUNDS_AFTER);
		return nodes;
	}

	/**
	 * Name of an Echo: own name in the table, else the name in alexa2, else the object id
	 *
	 * @param device device object
	 * @param own own name from the table
	 */
	private async echoName(device: string, own?: string | null): Promise<string> {
		if (own) {
			return own;
		}
		const obj = await this.getForeignObjectAsync(device).catch(() => null);
		const n = obj?.common?.name;
		const name = typeof n === 'object' ? (n as Record<string, string>)[this.sysLang] || n.en : n;
		return name || device;
	}

	/**
	 * Test button in the settings: plays the alarm of one Echo once (with the values shown, even unsaved),
	 * then sets its volume back
	 *
	 * @param msg device and optionally volume, sound and text of the row
	 * @returns result or error for the settings page
	 */
	private async echoTest(msg: Record<string, unknown>): Promise<{ result?: string; error?: string }> {
		const device = typeof msg.device === 'string' ? msg.device : '';
		if (!/^alexa2\.\d+\.Echo-Devices\.[^.]+$/.test(device)) {
			return { error: this.tr('Choose an Echo first') };
		}
		const row = (this.config.echos || []).find(r => r?.device === device);
		// values of the row as shown in the settings (even unsaved); missing ones from the saved table
		const pick = (k: string): string | undefined => {
			const v = msg[k];
			if (typeof v === 'boolean' || typeof v === 'number') {
				return String(v);
			}
			return typeof v === 'string' && v !== '' && v !== 'undefined' && v !== 'null' ? v : undefined;
		};
		const settings = {
			alarmVolume: pick('volume') ?? row?.alarmVolume ?? 100,
			alarmText: (pick('text') ?? String(row?.alarmText ?? true)) !== 'false',
		};
		const sound = await this.echoSoundFor(device, pick('sound') ?? row?.alarmSound ?? 'siren');
		const st = await this.getForeignStateAsync(`${device}.Player.volume`).catch(() => null);
		const before = st && st.val !== null && Number.isFinite(Number(st.val)) ? Number(st.val) : undefined;
		const nodes = this.echoAlarmNodes(settings, this.tr('Home Guard test'), sound);
		await this.echoSequence(device, nodes);
		if (before !== undefined && !this.echoAlarmUntil) {
			// after the sounds - not during a real alarm, which sets the volume back itself
			this.setTimeout(
				() => {
					if (!this.echoAlarmUntil) {
						this.bg(this.echoSequence(device, [{ command: 'volume', value: before }]), 'echoTest');
					}
				},
				(this.echoRoundSecs(nodes) + 5) * 1000,
			);
		}
		const name = await this.echoName(device, row?.name);
		return { result: this.tr('Sent to %s – the sound should play in a few seconds', name) };
	}

	/**
	 * The Echos of the table, for the test selection in the tab "Actions & test"
	 */
	private async echoTestList(): Promise<{ value: string; label: string }[]> {
		const out: { value: string; label: string }[] = [];
		for (const r of this.config.echos || []) {
			if (!r?.device || r.enabled === false) {
				continue;
			}
			const name = await this.echoName(r.device, r.name);
			out.push({ value: r.device, label: r.alarm ? name : `${name} (${this.tr('not used for the alarm')})` });
		}
		return out;
	}

	/**
	 * Plays commands on an Echo as one routine (alexa2 message sendSequenceCommand), strictly one after the other.
	 * Older alexa2 without that message: the single command states (volume, sound, speak) as a fallback.
	 *
	 * @param device device object, e.g. alexa2.0.Echo-Devices.G090XX
	 * @param nodes commands of alexa-remote (volume, sound, speak …) with their values
	 */
	private async echoSequence(device: string, nodes: { command: string; value: string | number }[]): Promise<void> {
		const m = /^(alexa2\.\d+)\.Echo-Devices\.([^.]+)$/.exec(device);
		if (!m || !nodes.length) {
			return;
		}
		try {
			const res = (await this.sendToAsync(
				m[1],
				'sendSequenceCommand',
				{ deviceSerialNumber: m[2], sequenceNodes: nodes, sequenceType: 'SerialNode' },
				{ timeout: 15000 },
			)) as { error?: unknown } | undefined;
			if (res && res.error) {
				const err = res.error as { message?: string };
				throw new Error(typeof res.error === 'string' ? res.error : err.message || JSON.stringify(res.error));
			}
			return;
		} catch (e) {
			this.log.debug(`Echo ${device}: routine not possible (${(e as Error).message}) - single commands instead`);
		}
		for (const n of nodes) {
			const id = n.command === 'volume' ? `${device}.Player.volume` : `${device}.Commands.${n.command}`;
			await this.setForeignStateAsync(id, n.value, false).catch(() => {});
			if (n.command === 'sound') {
				await new Promise<void>(res => this.setTimeout(() => res(), 4000));
			}
		}
	}

	/**
	 * The Echos of all alexa2 instances, for the selection in the settings
	 *
	 * @returns value = device object, label = name (with a note when it can only speak)
	 */
	private async echoList(): Promise<{ value: string; label: string; player: boolean }[]> {
		const out: { value: string; label: string; player: boolean }[] = [];
		const devs = await this.getObjectViewAsync('system', 'device', {
			startkey: 'alexa2.',
			endkey: 'alexa2.\u9999',
		});
		for (const r of devs.rows) {
			if (!/^alexa2\.\d+\.Echo-Devices\.[^.]+$/.test(r.id)) {
				continue;
			}
			const speak = await this.getForeignObjectAsync(`${r.id}.Commands.ssml`);
			if (!speak) {
				continue; // no speaker
			}
			// the Alexa app on a phone is listed like an Echo - nobody would hear it at home
			const kind = await this.getForeignStateAsync(`${r.id}.Info.deviceTypeString`);
			if (String(kind?.val || '') === 'Apps') {
				continue;
			}
			const player = !!(await this.getForeignObjectAsync(`${r.id}.Player.currentState`));
			const n = r.value?.common?.name;
			const name = String(
				(typeof n === 'object'
					? (n as Record<string, string>)[this.sysLang] || (n as Record<string, string>).en
					: n) || r.id,
			);
			out.push({ value: r.id, label: player ? name : this.tr('%s (speech only)', name), player });
		}
		return out.sort((a, b) => a.label.localeCompare(b.label));
	}

	/**
	 * Writes the simulation states
	 *
	 * @param active running
	 * @param plan remaining steps
	 * @param next next step
	 */
	private async publishSim(active: boolean, plan: PlanStep[], next: PlanStep | null): Promise<void> {
		const name = (id: string): string => this.simLamps.find(l => l.id === id)?.name || id;
		const fmt = (ts: number): string =>
			new Date(ts).toLocaleTimeString(this.T === texts('de') ? 'de-DE' : 'en-GB', {
				hour: '2-digit',
				minute: '2-digit',
			});
		await this.setStateChangedAsync('simulation.active', active, true);
		await this.setStateChangedAsync(
			'simulation.next',
			next ? `${fmt(next.at)} ${name(next.id)} ${this.T.onOff[next.on ? 1 : 0]}` : '',
			true,
		);
		await this.setStateChangedAsync(
			'simulation.plan',
			JSON.stringify(plan.map(s => ({ at: s.at, time: fmt(s.at), lamp: name(s.id), on: s.on, why: s.why }))),
			true,
		);
	}

	/**
	 * Saves the learned days a few seconds later
	 */
	private saveLearnedSoon(): void {
		if (this.learnSaveTimer) {
			this.clearTimeout(this.learnSaveTimer);
		}
		this.learnSaveTimer = this.setTimeout(() => {
			this.learnSaveTimer = undefined;
			this.learner.prune(Date.now(), clamp(num(this.config.simLearnDays, 28), 1, 365));
			this.bg(this.setStateAsync('simulation.learned', JSON.stringify(this.learner.data), true), 'setStateAsync');
			this.bg(
				this.setStateAsync('simulation.learnedDays', Object.keys(this.learner.data.days).length, true),
				'setStateAsync',
			);
		}, 5000);
	}

	// ======================================================================
	// every minute: night mode, sabotage, daily simulation plan
	// ======================================================================

	/**
	 * Did a time of day ("HH:MM") come in the period after `from` up to and including `to`?
	 *
	 * @param hm time of day
	 * @param from start of the period (ms, excluded)
	 * @param to end of the period (ms, included)
	 */
	private timePassed(hm: string | undefined, from: number, to: number): boolean {
		const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || '').trim());
		if (!m || to - from > 24 * 3600000) {
			return false;
		}
		const at = new Date(to);
		at.setHours(Number(m[1]), Number(m[2]), 0, 0);
		if (at.getTime() > to) {
			at.setDate(at.getDate() - 1); // the time today is still ahead: the last one was yesterday
		}
		return at.getTime() > from && at.getTime() <= to;
	}

	/**
	 * Every minute: night mode, sabotage, new plan at noon
	 */
	private async everyMinute(): Promise<void> {
		const c = this.config;
		if (this.walk) {
			await this.publishWalk();
		}
		const now = new Date();
		const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
		if (hm === this.lastMinute) {
			return;
		}
		this.lastMinute = hm;
		// since the last check (at the start: the last 3 minutes, e.g. an update right at the start time - not more,
		// so a restart soon after disarming by hand does not arm again)
		const nowTs = now.getTime();
		const sinceTs = this.lastMinuteTs || nowTs - 3 * 60000;
		this.lastMinuteTs = nowTs;
		if (c.alarmEnabled && c.nightEnabled) {
			if (this.timePassed(c.nightStart, sinceTs, nowTs) && this.alarm.mode === 'off') {
				const r = this.alarm.arm('night', 'night');
				if (r.reason) {
					this.log.info(`Night mode not armed: ${armError(r)}`);
				}
			}
			// never during an entry delay or an alarm - the end of the night must not silence a break-in; it is
			// kept and done as soon as night mode is armed again (e.g. after acknowledging)
			const phase = this.alarm.status().phase;
			if (this.timePassed(c.nightEnd, sinceTs, nowTs) && this.alarm.mode === 'night') {
				this.nightEndPending = nowTs;
			}
			// a kept end of the night is only valid for this morning: not after 12 h, not once a new night began
			if (
				this.alarm.mode !== 'night' ||
				this.alarm.acknowledged ||
				(this.nightEndPending &&
					(nowTs - this.nightEndPending > 12 * 3600000 ||
						this.timePassed(c.nightStart, this.nightEndPending, nowTs)))
			) {
				this.nightEndPending = 0;
			} else if (this.nightEndPending && (phase === 'armed' || phase === 'arming')) {
				this.nightEndPending = 0;
				this.alarm.disarm('night');
			}
		}
		// a skipped minute (busy host) must not skip the daily new plan
		if (this.timePassed('12:05', sinceTs, nowTs)) {
			this.learner.prune(Date.now(), clamp(num(c.simLearnDays, 28), 1, 365));
			this.sim.replan();
			this.evening.replan();
		}
		if (now.getMinutes() === 7 || this.sabotageKnown.size === 0) {
			await this.checkSabotage();
		}
		await this.updateSimulation();
	}

	/**
	 * Reports sensors that did not report for too long
	 */
	private async checkSabotage(): Promise<void> {
		const hours = clamp(num(this.config.sabotageHours, 0), 0, 720);
		if (hours <= 0) {
			return;
		}
		const limit = Date.now() - hours * 3600000;
		const stale: SensorDef[] = [];
		for (const s of this.alarm.getSensors()) {
			const st = await this.getForeignStateAsync(s.id);
			if (!st || st.ts < limit) {
				stale.push(s);
			}
		}
		await this.setStateChangedAsync('status.sabotage', JSON.stringify(stale.map(s => s.name)), true);
		const fresh = stale.filter(s => !this.sabotageKnown.has(s.id));
		this.sabotageKnown = new Set(stale.map(s => s.id));
		this.sabotageKnown.add('#checked');
		if (fresh.length) {
			await this.onAlarmEvent('sabotage', { sensors: fresh });
		}
	}

	/**
	 * JSON of a state or the fallback
	 *
	 * @param v state value
	 * @param fallback used on errors
	 */
	private parseJson<T>(v: unknown, fallback: T): T {
		try {
			return typeof v === 'string' && v ? (JSON.parse(v) as T) : fallback;
		} catch {
			return fallback;
		}
	}
}

/**
 * Error code of a refused arming for the answer of the message "arm" (the panel translates it)
 *
 * @param r result of arming
 */
function armError(r: ArmResult | null): string | undefined {
	if (!r || r.ok) {
		return undefined;
	}
	return r.reason === 'alarm'
		? 'alarm running'
		: r.reason === 'entry'
			? 'entry delay running'
			: r.reason === 'pin'
				? 'pin required'
				: 'open contacts';
}

/**
 * A number limited to a range
 *
 * @param v value
 * @param min smallest value
 * @param max largest value
 */
function clamp(v: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, v));
}

/**
 * Number of a setting or the fallback
 *
 * @param v value
 * @param fallback used when empty or invalid
 */
function num(v: unknown, fallback: number): number {
	const n = Number(v);
	return v === '' || v === null || v === undefined || isNaN(n) ? fallback : n;
}

if (require.main !== module) {
	// Export the constructor in compact mode
	module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new HomeGuard(options);
} else {
	// otherwise start the instance directly
	(() => new HomeGuard())();
}
