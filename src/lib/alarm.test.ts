import { expect } from 'chai';
import {
	AlarmEngine,
	isOpenValue,
	isUnknownValue,
	type AlarmEvent,
	type AlarmHost,
	type AlarmStatus,
	type EventInfo,
	type SensorDef,
} from './alarm';

/**
 * Fake host with a manual clock
 *
 * @param opts options to override
 */
function setup(opts: Partial<AlarmEngine['opts']> = {}): {
	engine: AlarmEngine;
	events: AlarmEvent[];
	infos: EventInfo[];
	outputs: boolean[];
	status: () => AlarmStatus;
	tick: (sec: number) => void;
} {
	let now = 1_000_000;
	let timers: { at: number; fn: () => void; id: number }[] = [];
	let nextId = 1;
	const events: AlarmEvent[] = [];
	const infos: EventInfo[] = [];
	const outputs: boolean[] = [];
	let last: AlarmStatus | null = null;
	const host: AlarmHost = {
		now: () => now,
		setTimer: (fn, ms) => {
			const t = { at: now + ms, fn, id: nextId++ };
			timers.push(t);
			return t.id;
		},
		clearTimer: id => {
			timers = timers.filter(t => t.id !== id);
		},
		publish: s => {
			last = s;
		},
		event: (e, info) => {
			events.push(e);
			infos.push(info);
		},
		outputs: on => outputs.push(on),
	};
	const engine = new AlarmEngine(host, {
		exitDelayFull: 60,
		exitDelayPerimeter: 0,
		armEarlyId: 'door',
		entryDelay: 30,
		openCheck: 'warn',
		alarmDuration: 180,
		motionCount: 2,
		motionWindowSec: 120,
		...opts,
	});
	const sensors: SensorDef[] = [
		{ id: 'door', name: 'Haustür', circuit: 'perimeter', delayed: true, invert: false, motion: false },
		{ id: 'win', name: 'Küchenfenster', circuit: 'perimeter', delayed: false, invert: false, motion: false },
		{ id: 'pir1', name: 'BWM Flur', circuit: 'interior', delayed: false, invert: false, motion: true },
		{ id: 'pir2', name: 'BWM Wohnzimmer', circuit: 'interior', delayed: false, invert: false, motion: true },
		{
			id: 'smoke',
			name: 'Rauchmelder',
			circuit: '24h',
			delayed: false,
			invert: false,
			motion: false,
			hazard: 'alarm',
		},
		{
			id: 'water',
			name: 'Wassermelder',
			circuit: '24h',
			delayed: false,
			invert: false,
			motion: false,
			hazard: 'notify',
		},
		{ id: 'gate', name: 'Gartentor', circuit: 'report', delayed: false, invert: false, motion: false },
	];
	engine.setSensors(sensors, {
		door: false,
		win: 0,
		pir1: false,
		pir2: false,
		smoke: false,
		water: false,
		gate: false,
	});
	const tick = (sec: number): void => {
		const end = now + sec * 1000;
		for (;;) {
			timers.sort((a, b) => a.at - b.at);
			const t = timers[0];
			if (!t || t.at > end) {
				break;
			}
			timers.shift();
			now = t.at;
			t.fn();
		}
		now = end;
	};
	return { engine, events, infos, outputs, status: () => last ?? engine.status(), tick };
}

describe('isOpenValue', () => {
	it('understands booleans, window states and texts', () => {
		expect(isOpenValue(true)).to.equal(true);
		expect(isOpenValue(false)).to.equal(false);
		expect(isOpenValue(0)).to.equal(false);
		expect(isOpenValue(1)).to.equal(true); // tilted
		expect(isOpenValue(2)).to.equal(true);
		expect(isOpenValue('open')).to.equal(true);
		expect(isOpenValue('closed')).to.equal(false);
		expect(isOpenValue(false, true)).to.equal(true);
	});
});

describe('AlarmEngine', () => {
	it('arms full protection after the exit delay, without alarm while leaving', () => {
		const t = setup();
		t.engine.arm('full', 'state');
		expect(t.status().phase).to.equal('arming');
		t.engine.sensorChanged('door', true); // walk out
		t.tick(30);
		expect(t.status().countdown).to.equal(30);
		t.engine.sensorChanged('door', false);
		// closing the front door arms at once
		expect(t.status().phase).to.equal('armed');
		expect(t.events).to.include('armedFull');
		expect(t.events).to.not.include('alarm');
	});

	it('entry delay for the front door, disarm in time: no alarm', () => {
		const t = setup({ exitDelayFull: 0 });
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('door', true);
		expect(t.status().phase).to.equal('entry');
		t.tick(20);
		t.engine.disarm('pin');
		t.tick(60);
		expect(t.events).to.not.include('alarm');
		expect(t.status().phase).to.equal('disarmed');
	});

	it('entry delay runs out: alarm, outputs on and off after the alarm duration', () => {
		const t = setup({ exitDelayFull: 0 });
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('door', true);
		t.tick(31);
		expect(t.status().phase).to.equal('alarm');
		expect(t.outputs).to.deep.equal([true]);
		t.tick(181);
		expect(t.outputs).to.deep.equal([true, false]);
		expect(t.status().alarm).to.equal(true); // stays until acknowledged
		t.engine.ack('state');
		expect(t.status().phase).to.equal('armed');
		expect(t.events).to.include('alarmEnd');
	});

	it('silence: outputs off, the alarm goes on until acknowledged; nothing to silence without an alarm', () => {
		const t = setup({ exitDelayFull: 0, retrigger: true });
		expect(t.engine.silence()).to.equal(false);
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('win', true);
		expect(t.engine.silence()).to.equal(true);
		expect(t.outputs).to.deep.equal([true, false]);
		expect(t.status().phase).to.equal('alarm');
		expect(t.status().alarm).to.equal(true);
		t.tick(200); // the old alarm duration must not switch anything later
		expect(t.outputs).to.deep.equal([true, false]);
		t.engine.sensorChanged('door', true); // "sound again": a further sensor sounds again
		expect(t.outputs).to.deep.equal([true, false, true]);
		t.engine.ack('widget');
		expect(t.status().phase).to.equal('armed');
	});

	it('acknowledged while armed: the delayed door alarms at once, after disarm/arm the entry delay is back', () => {
		const t = setup({ exitDelayFull: 0 });
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('win', true);
		expect(t.status().phase).to.equal('alarm');
		t.engine.ack('widget');
		expect(t.status().phase).to.equal('armed');
		t.engine.sensorChanged('door', true);
		expect(t.status().phase).to.equal('alarm'); // no entry delay within the same incident
		t.engine.disarm('pin');
		t.engine.sensorChanged('door', false);
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('door', true);
		expect(t.status().phase).to.equal('entry');
	});

	it('further sensors during the alarm are reported once each with the list, the alarm goes on', () => {
		const t = setup({ exitDelayFull: 0 });
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('win', 2);
		t.engine.sensorChanged('pir1', true); // one detector alone is enough during an alarm
		t.engine.sensorChanged('pir1', false);
		t.engine.sensorChanged('pir1', true); // the same sensor again: no second message
		t.engine.sensorChanged('door', true); // delayed door: no entry delay, just reported
		expect(t.events.filter(e => e === 'alarmMore')).to.have.length(2);
		expect(t.infos[t.infos.length - 1].triggered).to.deep.equal(['Küchenfenster', 'BWM Flur', 'Haustür']);
		expect(t.status().phase).to.equal('alarm');
		expect(t.outputs.filter(o => o)).to.have.length(1); // sirens were not started again
		// a new alarm after acknowledging starts a new list
		t.engine.ack('widget');
		t.engine.sensorChanged('pir2', true);
		t.engine.sensorChanged('pir1', false);
		t.engine.sensorChanged('pir1', true);
		const last = t.infos[t.events.lastIndexOf('alarm')];
		expect(last.triggered).to.deep.equal(['BWM Flur']);
	});

	it('retrigger: after the alarm duration further movement sounds again (same detector too) - only when set', () => {
		const t = setup({ exitDelayFull: 0, retrigger: true });
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('win', 2);
		t.engine.sensorChanged('pir1', true); // still sounding: only reported
		expect(t.outputs).to.deep.equal([true]);
		t.tick(181);
		expect(t.outputs).to.deep.equal([true, false]);
		t.engine.sensorChanged('pir2', true);
		expect(t.outputs).to.deep.equal([true, false, true]);
		t.tick(181);
		expect(t.outputs).to.deep.equal([true, false, true, false]);
		t.engine.sensorChanged('pir2', false);
		t.engine.sensorChanged('pir2', true); // the same detector sees movement again: sounds again
		expect(t.outputs).to.deep.equal([true, false, true, false, true]);
		expect(t.events.filter(e => e === 'alarmMore')).to.have.length(2); // but reported only once per sensor
		const off = setup({ exitDelayFull: 0 });
		off.engine.arm('full', 'state');
		off.engine.sensorChanged('win', 2);
		off.tick(181);
		off.engine.sensorChanged('pir1', true);
		expect(off.outputs).to.deep.equal([true, false]);
		expect(off.events).to.include('alarmMore');
	});

	it('window opens: immediate alarm; closing does not trigger', () => {
		const t = setup({ exitDelayFull: 0 });
		t.engine.arm('perimeter', 'state');
		t.engine.sensorChanged('win', 2);
		expect(t.status().phase).to.equal('alarm');
		const t2 = setup({ exitDelayFull: 0 });
		t2.engine.sensorChanged('win', 2); // open while disarmed
		t2.engine.arm('perimeter', 'state');
		t2.engine.sensorChanged('win', 0); // closing it
		expect(t2.events).to.not.include('alarm');
	});

	it('perimeter ignores motion detectors, full needs two different detectors', () => {
		const t = setup({ exitDelayFull: 0 });
		t.engine.arm('perimeter', 'state');
		t.engine.sensorChanged('pir1', true);
		t.engine.sensorChanged('pir2', true);
		expect(t.events).to.not.include('alarm');
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('pir1', false);
		t.engine.sensorChanged('pir1', true);
		expect(t.events).to.not.include('alarm');
		t.tick(10);
		t.engine.sensorChanged('pir2', false);
		t.engine.sensorChanged('pir2', true);
		expect(t.events).to.include('alarm');
	});

	it('one detector twice is no alarm; outside the time window it starts again', () => {
		const t = setup({ exitDelayFull: 0 });
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('pir1', true);
		t.engine.sensorChanged('pir1', false);
		t.engine.sensorChanged('pir1', true);
		t.tick(200);
		t.engine.sensorChanged('pir2', true);
		expect(t.events).to.not.include('alarm');
	});

	it('open window: warn and arm, or refuse', () => {
		const warn = setup({ exitDelayFull: 0 });
		warn.engine.sensorChanged('win', true);
		const r = warn.engine.arm('full', 'state');
		expect(r.ok).to.equal(true);
		expect(r.open.map(s => s.name)).to.deep.equal(['Küchenfenster']);
		expect(warn.events).to.include('openWarning');
		const refuse = setup({ exitDelayFull: 0, openCheck: 'refuse' });
		refuse.engine.sensorChanged('win', true);
		expect(refuse.engine.arm('full', 'state').ok).to.equal(false);
		expect(refuse.status().phase).to.equal('disarmed');
		expect(refuse.events).to.include('armingFailed');
		expect(refuse.status().readyFull).to.equal(false);
	});

	it('presence may end the entry delay and a burglary alarm, never a danger or panic alarm', () => {
		const t = setup({ exitDelayFull: 0 });
		expect(t.engine.presenceMayEnd()).to.equal(false); // disarmed
		t.engine.arm('full', 'state');
		expect(t.engine.presenceMayEnd()).to.equal(false); // armed: the normal presence disarm handles this
		t.engine.sensorChanged('door', true);
		expect(t.status().phase).to.equal('entry');
		expect(t.engine.presenceMayEnd()).to.equal(true);
		t.tick(31);
		expect(t.status().phase).to.equal('alarm');
		expect(t.engine.presenceMayEnd()).to.equal(true);
		t.engine.disarm('presence');
		expect(t.events).to.include('alarmEnd');
		expect(t.outputs).to.deep.equal([true, false]);
		expect(t.engine.presenceMayEnd()).to.equal(false);

		// smoke detector during a burglary alarm: the danger keeps the alarm
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('win', true);
		expect(t.engine.presenceMayEnd()).to.equal(true);
		t.engine.sensorChanged('smoke', true);
		expect(t.engine.presenceMayEnd()).to.equal(false);
		t.engine.disarm('pin');

		// panic button
		t.engine.arm('full', 'state');
		t.engine.panic('Panik-Taste');
		expect(t.engine.presenceMayEnd()).to.equal(false);
		t.engine.disarm('pin');

		// after a restart: a burglary alarm (armed mode) may end, a 24 h alarm (mode off) not
		t.engine.restoreAlarm('full', 'Garagentor');
		expect(t.engine.presenceMayEnd()).to.equal(true);
		t.engine.disarm('pin');
		t.engine.restoreAlarm('off', 'Rauchmelder');
		expect(t.engine.presenceMayEnd()).to.equal(false);
	});

	it('24 h sensor triggers even when disarmed; panic too', () => {
		const t = setup();
		t.engine.sensorChanged('smoke', true);
		expect(t.status().phase).to.equal('alarm');
		t.engine.disarm('pin');
		t.engine.panic('Panik-Taste');
		expect(t.status().lastTrigger).to.equal('Panik-Taste');
	});

	it('cancel during the exit delay, restore after restart', () => {
		const t = setup();
		t.engine.arm('full', 'state');
		t.engine.cancelArming('widget');
		expect(t.status().phase).to.equal('disarmed');
		t.tick(120);
		expect(t.events).to.not.include('armedFull');
		t.engine.restore('night');
		expect(t.status().phase).to.equal('armed');
		expect(t.status().mode).to.equal('night');
	});

	it('entry delay: motion detectors inside follow, a window still triggers', () => {
		const t = setup({ exitDelayFull: 0, motionCount: 1 });
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('door', true);
		t.engine.sensorChanged('pir1', true); // walking to the panel
		expect(t.status().phase).to.equal('entry');
		t.engine.sensorChanged('win', 2);
		expect(t.status().phase).to.equal('alarm');
	});

	it('arming during an alarm is refused - the alarm goes on (no way around an acknowledge PIN)', () => {
		const t = setup({ exitDelayFull: 0 });
		t.engine.arm('perimeter', 'state');
		t.engine.sensorChanged('win', 2);
		const r = t.engine.arm('full', 'state');
		expect(r.ok).to.equal(false);
		expect(r.reason).to.equal('alarm');
		expect(t.status().phase).to.equal('alarm');
		expect(t.events.filter(e => e === 'alarmEnd').length).to.equal(0);
		expect(t.outputs).to.deep.equal([true]);
		// acknowledging ends it; right after it a change of mode needs the PIN (the next sensor alarms at once)
		t.engine.ack('pin');
		expect(t.engine.arm('full', 'state').reason).to.equal('pin');
		expect(t.engine.arm('full', 'pin', { pinOk: true }).ok).to.equal(true);
	});

	it('an alarm restored after a restart stays until acknowledged', () => {
		const t = setup();
		t.engine.restoreAlarm('full', 'Küchenfenster');
		expect(t.status().phase).to.equal('alarm');
		expect(t.events).to.deep.equal([]);
		t.engine.ack('state');
		expect(t.status().phase).to.equal('armed');
	});

	it('a danger detector set to message only reports without alarm, also when disarmed', () => {
		const t = setup();
		t.engine.sensorChanged('water', true);
		expect(t.events).to.deep.equal(['hazard']);
		expect(t.status().phase).to.equal('disarmed');
		expect(t.outputs).to.deep.equal([]);
		expect(t.status().lastTrigger).to.equal('Wassermelder');
	});

	it('report-only sensor: message while armed (or always), never alarm, never blocks arming', () => {
		const t = setup({ exitDelayFull: 0 });
		t.engine.sensorChanged('gate', true); // disarmed: nothing
		expect(t.events).to.deep.equal([]);
		expect(t.engine.arm('perimeter', 'state').open).to.deep.equal([]); // open gate does not block
		t.engine.sensorChanged('gate', false);
		t.engine.sensorChanged('gate', true);
		expect(t.events.filter(e => e === 'report').length).to.equal(1);
		expect(t.status().phase).to.equal('armed');
		const always = setup({ reportWhen: 'always' });
		always.engine.sensorChanged('gate', true);
		expect(always.events).to.deep.equal(['report']);
		always.engine.reportOn = false; // switched off by state
		always.engine.sensorChanged('gate', false);
		always.engine.sensorChanged('gate', true);
		expect(always.events).to.deep.equal(['report']);
	});

	it('tilted is fine at home with "tiltOk": fully open still triggers, in full protection tilted counts as open', () => {
		const t = setup({ exitDelayFull: 0 });
		const bed: SensorDef = {
			id: 'bed',
			name: 'Schlafzimmerfenster',
			circuit: 'perimeter',
			delayed: false,
			invert: false,
			motion: false,
			tiltOk: true,
		};
		const closed = Object.fromEntries(t.engine.getSensors().map(s => [s.id, false]));
		t.engine.setSensors([...t.engine.getSensors(), bed], { ...closed, bed: 0 });
		t.engine.arm('night', 'state');
		t.engine.sensorChanged('bed', 1); // tilted: no alarm at night
		expect(t.status().phase).to.equal('armed');
		t.engine.sensorChanged('bed', 2); // fully opened: alarm
		expect(t.status().phase).to.equal('alarm');
		t.engine.disarm('pin');
		t.engine.sensorChanged('bed', 1);
		// full protection: the tilted window is an open contact when arming
		expect(t.engine.arm('full', 'state').open.map(s => s.id)).to.deep.equal(['bed']);
		t.engine.disarm('pin');
		t.engine.sensorChanged('bed', 0);
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('bed', 1); // tilting while away: alarm
		expect(t.status().phase).to.equal('alarm');
	});

	it('bypass: open contacts are left out at arming and watched again once closed', () => {
		const t = setup({ openCheck: 'bypass', exitDelayFull: 0 });
		t.engine.sensorChanged('win', 2);
		const r = t.engine.arm('perimeter', 'state');
		expect(r.ok).to.equal(true);
		expect(t.events).to.include('openWarning');
		expect(t.status().phase).to.equal('armed');
		expect(t.status().bypassed.map(s => s.id)).to.deep.equal(['win']);
		t.engine.sensorChanged('win', 0); // closed: watched again
		expect(t.status().bypassed).to.deep.equal([]);
		expect(t.status().phase).to.equal('armed');
		t.engine.sensorChanged('win', 2); // opened again: alarm
		expect(t.status().phase).to.equal('alarm');
		t.engine.disarm('pin');
		expect(t.status().bypassed).to.deep.equal([]);
	});

	it('a sensor without a value is neither open nor closed: no alarm, but reported when arming', () => {
		expect(isUnknownValue(null)).to.equal(true);
		expect(isUnknownValue('unavailable')).to.equal(true);
		expect(isUnknownValue('closed')).to.equal(false);
		expect(isOpenValue(null, true)).to.equal(false); // inverted: no value is not "open" either
		const t = setup({ exitDelayFull: 0, openCheck: 'refuse' });
		t.engine.sensorChanged('win', null);
		expect(t.status().phase).to.equal('disarmed');
		const r = t.engine.arm('perimeter', 'state');
		expect(r.ok).to.equal(false);
		expect(r.open.map(s => s.id)).to.deep.equal(['win']);
		t.engine.sensorChanged('win', 0);
		expect(t.engine.arm('perimeter', 'state').ok).to.equal(true);
	});

	it('a contact opened during the exit delay and left open is reported and bypassed at the end', () => {
		const t = setup({ exitDelayFull: 60 });
		t.engine.arm('full', 'state');
		expect(t.status().phase).to.equal('arming');
		t.engine.sensorChanged('win', 2); // opened while leaving
		t.tick(61);
		expect(t.status().phase).to.equal('armed');
		const i = t.events.lastIndexOf('openWarning');
		expect(i).to.be.greaterThan(-1);
		expect(t.infos[i].bypass).to.equal(true);
		expect(t.infos[i].sensors?.map(s => s.id)).to.deep.equal(['win']);
		// closed again: watched again, opening it now alarms
		t.engine.sensorChanged('win', 0);
		t.engine.sensorChanged('win', 2);
		expect(t.status().phase).to.equal('alarm');
	});

	it('a contact already open at the start of arming is not reported twice', () => {
		const t = setup({ exitDelayFull: 60, openCheck: 'warn' });
		t.engine.sensorChanged('win', 2);
		t.engine.arm('full', 'state');
		t.tick(61);
		expect(t.events.filter(e => e === 'openWarning').length).to.equal(1);
	});

	it('after a restart: an active danger detector and a contact opened while armed are noticed', () => {
		const t2 = setup();
		const closed = Object.fromEntries(t2.engine.getSensors().map(s => [s.id, false]));
		t2.engine.setSensors(t2.engine.getSensors(), { ...closed, smoke: true, win: 2 });
		t2.engine.restore('perimeter');
		t2.engine.checkAfterStart();
		expect(t2.events).to.include('alarm'); // smoke detector set to "full alarm"
		const i = t2.events.indexOf('openWarning');
		expect(i).to.be.greaterThan(-1);
		expect(t2.infos[i].sensors?.map(s => s.id)).to.deep.equal(['win']);
		expect(t2.infos[i].source).to.equal('restart');
	});

	it('no arming during the entry delay - the countdown cannot be stopped without the PIN', () => {
		const t = setup({ exitDelayFull: 0, entryDelay: 30 });
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('door', true);
		expect(t.status().phase).to.equal('entry');
		expect(t.engine.arm('night', 'widget').reason).to.equal('entry');
		expect(t.engine.arm('full', 'widget').reason).to.equal('entry');
		t.engine.cancelArming('widget');
		t.tick(31);
		expect(t.status().phase).to.equal('alarm');
	});

	it('a weaker mode while armed needs the PIN, a stronger one does not; cancelling goes back, never to off', () => {
		const t = setup({ exitDelayFull: 60 });
		t.engine.arm('perimeter', 'state');
		expect(t.status().phase).to.equal('armed');
		// stronger: full protection, with its exit delay - perimeter stays watched meanwhile
		expect(t.engine.arm('full', 'state').ok).to.equal(true);
		expect(t.status().phase).to.equal('arming');
		t.engine.cancelArming('state');
		expect(t.status().phase).to.equal('armed');
		expect(t.status().mode).to.equal('perimeter');
		// weaker without PIN: refused
		t.engine.arm('full', 'state');
		t.tick(61);
		expect(t.status().mode).to.equal('full');
		const r = t.engine.arm('night', 'state');
		expect(r.ok).to.equal(false);
		expect(r.reason).to.equal('pin');
		expect(t.status().mode).to.equal('full');
		expect(t.engine.arm('night', 'pin', { pinOk: true }).ok).to.equal(true);
		expect(t.status().mode).to.equal('night');
	});

	it('during the exit delay of a change to full protection the old mode keeps watching', () => {
		const t = setup({ exitDelayFull: 60 });
		t.engine.arm('perimeter', 'state');
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('win', 2);
		expect(t.status().phase).to.equal('alarm');
	});

	it('cancelling a fresh exit delay disarms (nothing was armed before); arming twice changes nothing', () => {
		const t = setup({ exitDelayFull: 60 });
		t.engine.arm('full', 'state');
		const n = t.events.length;
		t.engine.arm('full', 'state'); // double tap
		expect(t.events.length).to.equal(n);
		t.engine.cancelArming('state');
		expect(t.status().phase).to.equal('disarmed');
	});

	it('a second trigger during the alarm does not leave an old running time behind', () => {
		const t = setup({ exitDelayFull: 0, alarmDuration: 180 });
		t.engine.arm('perimeter', 'state');
		t.engine.sensorChanged('win', 2);
		t.tick(10);
		t.engine.panic('panic');
		t.tick(10);
		t.engine.ack('pin');
		t.tick(10);
		t.engine.sensorChanged('win', 0);
		t.engine.sensorChanged('win', 2); // new alarm at t=30
		t.outputs.length = 0;
		t.tick(160); // t=190: the first running time (from t=0) would have ended here
		expect(t.outputs).to.deep.equal([]);
		t.tick(30); // t=220 > 30+180
		expect(t.outputs).to.deep.equal([false]);
	});

	it('acknowledging an alarm from the exit delay starts the exit delay again', () => {
		const t = setup({ exitDelayFull: 60 });
		t.engine.arm('full', 'state');
		t.engine.panic('panic');
		t.engine.ack('state');
		expect(t.status().phase).to.equal('arming');
		t.engine.sensorChanged('pir1', true); // still inside: no alarm during the exit delay
		t.engine.sensorChanged('pir2', true);
		expect(t.status().phase).to.equal('arming');
		t.tick(61);
		expect(t.status().phase).to.equal('armed');
	});

	it('a watched sensor losing its value while armed is reported as sabotage', () => {
		const t = setup({ exitDelayFull: 0 });
		t.engine.arm('perimeter', 'state');
		t.engine.sensorChanged('win', null);
		expect(t.events).to.include('sabotage');
		expect(t.status().phase).to.equal('armed');
	});

	it('the early-arming contact need not be a monitored sensor - only a real closing arms early', () => {
		const t = setup({ exitDelayFull: 60, armEarlyId: 'frontLock' });
		t.engine.sensorChanged('frontLock', false); // value at the start
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('frontLock', false); // the same value again (polling): owner still inside
		expect(t.status().phase).to.equal('arming');
		t.engine.sensorChanged('frontLock', true); // door opened ...
		t.engine.sensorChanged('frontLock', false); // ... and closed
		expect(t.status().phase).to.equal('armed');
	});

	it('a restart during the entry delay starts it again and ends in the alarm', () => {
		const t = setup({ entryDelay: 30 });
		t.engine.restoreEntry('full', 'Haustür');
		expect(t.status().phase).to.equal('entry');
		t.tick(31);
		expect(t.status().phase).to.equal('alarm');
	});

	it('leaving after a change to full protection: the delayed front door is free during the exit delay', () => {
		const t = setup({ exitDelayFull: 60, entryDelay: 30 });
		t.engine.arm('perimeter', 'state');
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('door', true); // the owner leaves
		expect(t.status().phase).to.equal('arming');
		t.engine.sensorChanged('door', false); // door closed: armed at once (early arming)
		expect(t.status().phase).to.equal('armed');
		expect(t.status().mode).to.equal('full');
		expect(t.events).to.not.include('entry');
		expect(t.events).to.not.include('alarm');
	});

	it('a change to a weaker mode (with PIN) watches only the weaker mode during its exit delay', () => {
		const t = setup({ exitDelayFull: 0, exitDelayPerimeter: 60, motionCount: 1 });
		t.engine.arm('full', 'state');
		t.engine.arm('perimeter', 'pin', { pinOk: true });
		expect(t.status().phase).to.equal('arming');
		t.engine.sensorChanged('pir1', true); // somebody inside, as perimeter protection allows
		expect(t.status().phase).to.equal('arming');
		t.engine.sensorChanged('win', 2); // a window is still watched
		expect(t.status().phase).to.equal('alarm');
	});

	it('during an exit delay from off another mode can be chosen without the PIN', () => {
		const t = setup({ exitDelayFull: 60 });
		t.engine.arm('full', 'state');
		expect(t.engine.arm('night', 'state').ok).to.equal(true);
		expect(t.status().mode).to.equal('night');
	});

	it('a restart during a change of mode keeps the mode armed before', () => {
		const t = setup({ exitDelayFull: 60 });
		t.engine.restoreArming('full', 'night');
		expect(t.status().phase).to.equal('arming');
		expect(t.status().armingFrom).to.equal('night');
		t.engine.cancelArming('state');
		expect(t.status().phase).to.equal('armed');
		expect(t.status().mode).to.equal('night');
	});

	it('back to the mode armed before during a change: at once, and a restart never leaves it unwatched', () => {
		const t = setup({ exitDelayFull: 0, exitDelayPerimeter: 60 });
		t.engine.arm('full', 'state');
		t.engine.arm('perimeter', 'pin', { pinOk: true });
		expect(t.status().phase).to.equal('arming');
		t.engine.arm('full', 'state'); // changed the mind: full again
		expect(t.status().phase).to.equal('armed');
		expect(t.status().mode).to.equal('full');
		const r = setup({ exitDelayFull: 60 });
		r.engine.restoreArming('full', 'full');
		expect(r.status().phase).to.equal('armed');
	});

	it('a tilted window with "tilted is fine" alarms when fully opened during a change to full protection', () => {
		const t = setup({ exitDelayFull: 60 });
		const bed: SensorDef = {
			id: 'bed',
			name: 'Schlafzimmer',
			circuit: 'perimeter',
			delayed: false,
			invert: false,
			motion: false,
			tiltOk: true,
		};
		const closed = Object.fromEntries(t.engine.getSensors().map(s => [s.id, false]));
		t.engine.setSensors([...t.engine.getSensors(), bed], { ...closed, bed: 1 });
		t.engine.arm('perimeter', 'state');
		t.engine.arm('full', 'state');
		t.engine.sensorChanged('bed', 2);
		expect(t.status().phase).to.equal('alarm');
	});
});
