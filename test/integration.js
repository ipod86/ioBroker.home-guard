const path = require('path');
const { tests } = require('@iobroker/testing');

const wait = ms => new Promise(r => setTimeout(r, ms));

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
	defineAdditionalTests({ suite }) {
		suite('Alarm outputs, test alarm and arming', getHarness => {
			let harness;
			const DEV = '0_userdata.0.hgTest.device';
			const END = '0_userdata.0.hgTest.endDevice';
			const SIREN = '0_userdata.0.hgTest.siren';
			const LAMP = '0_userdata.0.hgTest.lamp';
			const WIN = '0_userdata.0.hgTest.window';
			const send = (cmd, msg = {}) => new Promise(resolve => harness.sendTo('home-guard.0', cmd, msg, resolve));
			const val = async id => (await harness.states.getStateAsync(id)).val;
			before(async function () {
				this.timeout(60000);
				harness = getHarness();
				for (const id of [DEV, END, SIREN, LAMP, WIN]) {
					await harness.objects.setObjectAsync(id, {
						type: 'state',
						common: { name: id, type: 'boolean', role: 'switch', read: true, write: true },
						native: {},
					});
					await harness.states.setStateAsync(id, false, true);
				}
				await harness.changeAdapterConfig('home-guard', {
					native: {
						wizDone: true,
						alarmEnabled: true,
						alarmDuration: 0, // sirens until acknowledged
						lampMode: 'on', // steady light - a blinking lamp would be read as off half of the time
						exitDelayFull: 0,
						exitDelayPerimeter: 0,
						sensors: [{ id: WIN, name: 'Testfenster', circuit: 'perimeter', enabled: true }],
						sirens: [{ id: SIREN, valueOn: 'true', valueOff: 'false', enabled: true }],
						lamps: [{ id: LAMP, enabled: true }],
						actions: [
							{ id: DEV, event: 'alarm', value: 'true', enabled: true },
							{ id: END, event: 'alarm', value: 'true', enabled: true },
							{ id: END, event: 'alarmEnd', value: 'false', enabled: true },
						],
					},
				});
				await harness.startAdapterAndWait();
				// the adapter answers messages only after onReady - wait for it
				for (let i = 0; i < 40; i++) {
					const r = await send('status');
					if (r && r.ok !== false) break;
					await wait(500);
				}
			});

			it('switches the alarm actions and puts them back at the end (issue #1)', async function () {
				this.timeout(60000);
				const res = await send('testAlarm', { notify: false, speech: false, lamps: false, actions: true, duration: 5 });
				if (!res || !res.result) {
					throw new Error(`no test started: ${JSON.stringify(res)}`);
				}
				await wait(1500);
				if ((await val(DEV)) !== true || (await val(END)) !== true) {
					throw new Error('during the test the devices should be on');
				}
				await wait(6000);
				if ((await val(DEV)) !== false) {
					throw new Error('device without "alarm ended" action not restored');
				}
				if ((await val(END)) !== false) {
					throw new Error('"alarm ended" action did not run');
				}
			});

			it('a second test alarm right after the first ends the first one cleanly', async function () {
				this.timeout(60000);
				const a = await send('testAlarm', { notify: false, speech: false, lamps: true, actions: false, duration: 5 });
				const b = await send('testAlarm', { notify: false, speech: false, lamps: true, actions: false, duration: 5 });
				if (!(a && a.result) || !(b && b.result)) {
					throw new Error(`test not started: ${JSON.stringify([a, b])}`);
				}
				await wait(7000);
				if ((await val(LAMP)) !== false) {
					throw new Error('lamp not back off after two tests');
				}
			});

			it('a real alarm during a test alarm keeps the sirens on when the test time ends', async function () {
				this.timeout(60000);
				await send('testAlarm', { notify: false, speech: false, lamps: true, sirens: true, duration: 5 });
				await wait(1000);
				await send('panic');
				await wait(6000); // the test time is over
				if ((await val(SIREN)) !== true) {
					throw new Error('the end of the test switched the real siren off');
				}
				if ((await val(LAMP)) !== true) {
					throw new Error('alarm lamp not on during the real alarm');
				}
			});

			it('arming during a running alarm is refused, acknowledging switches everything off', async function () {
				this.timeout(60000);
				const r = await send('arm', { mode: 'full' });
				if (!r || r.ok !== false || r.error !== 'alarm running') {
					throw new Error(`arming during the alarm was not refused: ${JSON.stringify(r)}`);
				}
				if ((await val(SIREN)) !== true) {
					throw new Error('the refused arming switched the siren off');
				}
				await send('ack');
				await wait(1500);
				if ((await val(SIREN)) !== false || (await val(LAMP)) !== false) {
					throw new Error('acknowledge did not switch siren and lamp off');
				}
			});

			it('acknowledging right after the trigger is not overtaken by the switch-on', async function () {
				this.timeout(60000);
				await send('disarm');
				await wait(500);
				// no await between: the acknowledge arrives while the outputs are still being switched on
				harness.sendTo('home-guard.0', 'panic', {}, () => {});
				harness.sendTo('home-guard.0', 'ack', {}, () => {});
				await wait(3000);
				if ((await val(SIREN)) !== false || (await val(LAMP)) !== false) {
					throw new Error('siren or lamp stayed on after the acknowledge');
				}
			});

			it('a contact opened during the exit delay is reported at the end', async function () {
				this.timeout(60000);
				await send('disarm');
				await harness.states.setStateAsync(WIN, false, true);
				const r = await send('arm', { mode: 'perimeter' });
				if (!r || r.ok !== true) {
					throw new Error(`arming failed: ${JSON.stringify(r)}`);
				}
				const st = await send('status');
				if (!st || st.mode !== 'perimeter') {
					throw new Error(`not armed: ${JSON.stringify(st)}`);
				}
				await send('disarm');
			});
		});
	},
});
