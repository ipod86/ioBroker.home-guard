import { expect } from 'chai';
import { TelegramPanel, isMenuWord, parseRequest, type TgAction, type TgHost, type TgStatus } from './telegram';

interface Sent {
	inst: string;
	payload: Record<string, any>;
}

/**
 * fake adapter: PIN 1234, records sent messages and actions
 *
 * @param opts menu on/off, phase
 * @param opts.menu panel with mode buttons
 * @param opts.phase phase of the alarm
 * @param opts.pinFor actions that need the PIN
 */
function fake(opts: { menu?: boolean; phase?: TgStatus['phase']; pinFor?: TgAction[] } = {}): {
	host: TgHost;
	sent: Sent[];
	runs: { action: TgAction; pin: string | null; who: string }[];
} {
	const sent: Sent[] = [];
	const runs: { action: TgAction; pin: string | null; who: string }[] = [];
	const pinFor = opts.pinFor ?? ['off', 'ack', 'falseAlarm', 'silence'];
	const host: TgHost = {
		instNo: '0',
		lang: 'de',
		menu: opts.menu ?? true,
		send: (inst, payload) => sent.push({ inst, payload }),
		status: () => ({
			state: 'Aus',
			phase: opts.phase ?? 'disarmed',
			countdown: 0,
			open: [],
			trigger: '',
			pinLength: 4,
		}),
		run: (action, pin, who) => {
			runs.push({ action, pin, who });
			if (pin === null && pinFor.includes(action)) {
				return Promise.resolve({ ok: false, needPin: true, text: '' });
			}
			if (pin !== null && pin !== '1234') {
				return Promise.resolve({ ok: false, text: 'falsch' });
			}
			return Promise.resolve({ ok: true, text: 'ok' });
		},
		now: () => 1_000_000,
	};
	return { host, sent, runs };
}

/**
 * the inline keyboard of a payload as flat list
 *
 * @param p payload
 */
function keys(p: Record<string, any>): { text: string; callback_data: string }[] {
	const kb = p.reply_markup?.inline_keyboard ?? p.editMessageText?.options?.reply_markup?.inline_keyboard ?? [];
	return kb.flat();
}

describe('telegram panel', () => {
	it('parses requests and the key word', () => {
		expect(parseRequest('[David]Alarm')).to.deep.equal({ user: 'David', text: 'Alarm' });
		expect(parseRequest('nothing')).to.equal(null);
		expect(isMenuWord('alarm', 'Alarm')).to.equal(true);
		expect(isMenuWord('/Alarm', 'Alarm')).to.equal(true);
		expect(isMenuWord('/alarm@MyBot', 'Alarm')).to.equal(true);
		expect(isMenuWord('Alarmanlage', 'Alarm')).to.equal(false);
		expect(isMenuWord('x', '')).to.equal(false);
	});

	it('menu shows the mode buttons, the alarm the alarm buttons', () => {
		const { host, sent } = fake();
		const p = new TelegramPanel(host);
		p.sendPanel('telegram.0', '42');
		expect(keys(sent[0].payload).map(k => k.callback_data)).to.include.members([
			'hg0:m:full',
			'hg0:m:perimeter',
			'hg0:m:night',
			'hg0:m:off',
		]);
		expect(
			p
				.alarmKeyboard()
				.flat()
				.map(k => k.callback_data),
		).to.deep.equal(['hg0:a:ack', 'hg0:a:silence', 'hg0:a:falseAlarm']);
	});

	it('arms without PIN and edits the panel message', async () => {
		const { host, sent, runs } = fake();
		const p = new TelegramPanel(host);
		await p.onButton('telegram.0', '42', 7, 'hg0:m:full', 'Telegram David');
		expect(runs).to.deep.equal([{ action: 'full', pin: null, who: 'Telegram David' }]);
		const edit = sent.find(s => s.payload.editMessageText);
		expect(edit?.payload.editMessageText.options.message_id).to.equal(7);
		expect(edit?.payload.text).to.contain('ok');
		// the spinning clock of the button is stopped
		expect(sent.some(s => s.payload.answerCallbackQuery)).to.equal(true);
	});

	it('PIN keypad: random codes, never the digit, submits after the last digit', async () => {
		const { host, sent, runs } = fake();
		const p = new TelegramPanel(host);
		await p.onButton('telegram.0', '42', 7, 'hg0:m:off', 'Telegram David');
		const press = async (digit: string): Promise<void> => {
			const last = [...sent].reverse().find(s => keys(s.payload).length)!;
			const k = keys(last.payload).find(b => b.text === digit)!;
			expect(k.callback_data).to.match(/^hg0:k:[\w-]{8}$/);
			expect(k.callback_data.slice('hg0:k:'.length)).not.to.equal(digit);
			await p.onButton('telegram.0', '42', 7, k.callback_data, 'Telegram David');
		};
		const before = keys(sent[sent.length - 1].payload).find(b => b.text === '1')!.callback_data;
		await press('1');
		const after = keys(sent[sent.length - 1].payload).find(b => b.text === '1')!.callback_data;
		expect(after).not.to.equal(before); // new codes with every keystroke
		await press('2');
		await press('3');
		await press('4');
		expect(runs[runs.length - 1]).to.deep.equal({ action: 'off', pin: '1234', who: 'Telegram David' });
	});

	it('an old key code does nothing', async () => {
		const { host, runs, sent } = fake();
		const p = new TelegramPanel(host);
		await p.onButton('telegram.0', '42', 7, 'hg0:m:off', 'x');
		const old = keys(sent[sent.length - 1].payload).find(b => b.text === '5')!.callback_data;
		await p.onButton('telegram.0', '42', 7, old, 'x'); // valid
		await p.onButton('telegram.0', '42', 7, old, 'x'); // replayed: code is gone
		expect(runs.length).to.equal(1);
		expect(sent[sent.length - 1].payload.text).to.contain('abgelaufen');
	});

	it('alarm button with PIN: keypad as new message, buttons of the alarm message removed when done', async () => {
		const { host, sent } = fake({ phase: 'alarm' });
		const p = new TelegramPanel(host);
		await p.onButton('telegram.0', '42', 99, 'hg0:a:ack', 'x');
		const pad = sent[sent.length - 1];
		expect(pad.payload.editMessageText).to.equal(undefined); // the alarm message may be a picture
		for (const d of '1234') {
			const last = [...sent].reverse().find(s => keys(s.payload).some(b => b.text === d))!;
			await p.onButton('telegram.0', '42', 100, keys(last.payload).find(b => b.text === d)!.callback_data, 'x');
		}
		const drop = sent.find(s => s.payload.editMessageReplyMarkup);
		expect(drop?.payload.editMessageReplyMarkup.options.message_id).to.equal(99);
	});

	it('menu off: mode buttons are ignored, alarm buttons work', async () => {
		const { host, runs } = fake({ menu: false, pinFor: [] });
		const p = new TelegramPanel(host);
		await p.onButton('telegram.0', '42', 7, 'hg0:m:off', 'x');
		expect(runs.length).to.equal(0);
		await p.onButton('telegram.0', '42', 7, 'hg0:a:ack', 'x');
		expect(runs.length).to.equal(1);
	});

	it('ignores buttons of another instance', () => {
		const { host } = fake();
		const p = new TelegramPanel(host);
		expect(p.isOurs('hg1:m:off')).to.equal(false);
		expect(p.isOurs('hg0:m:off')).to.equal(true);
	});
});
