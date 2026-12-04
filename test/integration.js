const path = require('path');
const { tests } = require('@iobroker/testing');

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
	defineAdditionalTests({ suite }) {
		suite('Test alarm', getHarness => {
			let harness;
			const DEV = '0_userdata.0.hgTest.device';
			const END = '0_userdata.0.hgTest.endDevice';
			before(async function () {
				this.timeout(60000);
				harness = getHarness();
				for (const id of [DEV, END]) {
					await harness.objects.setObjectAsync(id, {
						type: 'state',
						common: { name: id, type: 'boolean', role: 'switch', read: true, write: true },
						native: {},
					});
					await harness.states.setStateAsync(id, false, true);
				}
				await harness.changeAdapterConfig('home-guard', {
					native: {
						alarmEnabled: true,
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
					const r = await new Promise(resolve => harness.sendTo('home-guard.0', 'status', {}, resolve));
					if (r && r.ok !== false) break;
					await new Promise(r2 => setTimeout(r2, 500));
				}
			});

			it('switches the alarm actions and puts them back at the end (issue #1)', async function () {
				this.timeout(60000);
				const res = await new Promise(resolve =>
					harness.sendTo('home-guard.0', 'testAlarm', { notify: false, speech: false, lamps: false, actions: true, duration: 5 }, resolve),
				);
				if (!res || !res.result) {
					throw new Error(`no test started: ${JSON.stringify(res)}`);
				}
				await new Promise(r => setTimeout(r, 1500));
				const during = (await harness.states.getStateAsync(DEV)).val;
				const duringEnd = (await harness.states.getStateAsync(END)).val;
				if (during !== true || duringEnd !== true) {
					throw new Error(`during the test the devices should be on: ${during} / ${duringEnd}`);
				}
				await new Promise(r => setTimeout(r, 6000));
				const after = (await harness.states.getStateAsync(DEV)).val;
				const afterEnd = (await harness.states.getStateAsync(END)).val;
				if (after !== false) {
					throw new Error(`device without "alarm ended" action not restored: ${after}`);
				}
				if (afterEnd !== false) {
					throw new Error(`"alarm ended" action did not run: ${afterEnd}`);
				}
			});
		});
	},
});
