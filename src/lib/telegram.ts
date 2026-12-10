/**
 * Telegram: buttons under the alarm message and the alarm panel as a menu in the chat (on a key word),
 * with a PIN keypad of inline buttons.
 *
 * The PIN never appears in plain text: every key carries a random code that changes with every keystroke, so
 * neither the chat, nor the state telegram.x.communicate.request, nor its history shows which digits were pressed.
 */
import { randomBytes } from 'node:crypto';
import type { Lang } from './texts';

/** what a button does */
export type TgAction = 'full' | 'perimeter' | 'night' | 'off' | 'ack' | 'silence' | 'falseAlarm' | 'cancel' | 'refresh';

export const TG_ACTIONS: TgAction[] = [
	'full',
	'perimeter',
	'night',
	'off',
	'ack',
	'silence',
	'falseAlarm',
	'cancel',
	'refresh',
];

/** result of an action */
export interface TgResult {
	ok: boolean;
	/** the action needs the PIN - nothing happened yet */
	needPin?: boolean;
	/** line shown above the status */
	text: string;
}

/** what the panel shows */
export interface TgStatus {
	/** e.g. "Vollschutz – Scharf" */
	state: string;
	phase: 'disarmed' | 'arming' | 'armed' | 'entry' | 'alarm';
	countdown: number;
	/** names of open doors and windows */
	open: string[];
	/** last trigger, during an alarm */
	trigger: string;
	/** number of digits of the PIN (0 = no PIN) */
	pinLength: number;
}

/** what the panel needs from the adapter */
export interface TgHost {
	/** instance number of this adapter (callback data of the buttons) */
	instNo: string;
	lang: Lang;
	/** the panel with the mode buttons is switched on (otherwise only the alarm buttons) */
	menu: boolean;
	send(inst: string, payload: Record<string, unknown>): void;
	status(): TgStatus;
	/** runs an action; pin null = without PIN (answers needPin when one is needed) */
	run(action: TgAction, pin: string | null, who: string): Promise<TgResult>;
	now(): number;
}

type Button = { text: string; callback_data: string };
type Keyboard = Button[][];

const TEXTS = {
	de: {
		title: '🛡️ Home Guard',
		state: 'Zustand',
		open: 'Offen',
		trigger: 'Ausgelöst',
		countdown: (s: number) => `noch ${s} s`,
		stand: 'Stand',
		buttons: {
			full: '🛡️ Vollschutz',
			perimeter: '🏠 Hüllschutz',
			night: '🌙 Nachtschutz',
			off: '🔓 Aus',
			ack: '✅ Quittieren',
			silence: '🔕 Sirene aus',
			falseAlarm: '❌ Fehlalarm',
			cancel: '✖️ Abbrechen',
			refresh: '🔄 Aktualisieren',
		} as Record<TgAction, string>,
		pinFor: (what: string) => `🔢 PIN für „${what}“ eingeben`,
		pinCancel: '✖️ Abbrechen',
		cancelled: 'Abgebrochen',
		expired: '⌛ Die PIN-Eingabe ist abgelaufen – bitte erneut wählen',
		del: '⌫',
		ok: '✔️',
		done: '✅ Erledigt',
		armedNow: (m: string) => `✅ ${m} eingeschaltet`,
		disarmedNow: '✅ Alarmanlage ausgeschaltet',
		acked: '✅ Alarm quittiert – die Anlage bleibt scharf',
		falseAlarm: '✅ Als Fehlalarm quittiert – die Anlage bleibt scharf',
		silenced: '🔕 Sirenen, Lampen und Echos aus – der Alarm läuft weiter, bis er quittiert wird',
		cancelledArming: '✅ Scharfschalten abgebrochen',
		noAlarm: 'ℹ️ Es läuft kein Alarm',
		disabled: 'ℹ️ Die Alarmanlage ist in den Einstellungen ausgeschaltet',
		wrongPin: '⛔ Falsche PIN',
		pinLocked: '⛔ PIN-Eingabe gesperrt – zu viele falsche Versuche',
		refusedAlarm: '⛔ Nicht möglich, solange ein Alarm läuft – erst quittieren oder ausschalten',
		refusedEntry: '⛔ Nicht möglich während der Eingangsverzögerung – mit PIN ausschalten',
		refusedOpen: (list: string) => `⚠️ Nicht scharf geschaltet – offen: ${list}`,
		markedFalse: (who: string) => `❌ Alarm als Fehlalarm markiert (${who})`,
		silencedLog: (who: string) => `🔕 Sirenen ausgeschaltet, Alarm läuft weiter (${who})`,
		camTest: (name: string) => `📷 Testbild: ${name}`,
		camShot: (name: string, i: number, n: number) => `📷 ${name}${n > 1 ? ` (${i}/${n})` : ''}`,
	},
	en: {
		title: '🛡️ Home Guard',
		state: 'State',
		open: 'Open',
		trigger: 'Triggered',
		countdown: (s: number) => `${s} s left`,
		stand: 'As of',
		buttons: {
			full: '🛡️ Full',
			perimeter: '🏠 Perimeter',
			night: '🌙 Night',
			off: '🔓 Off',
			ack: '✅ Acknowledge',
			silence: '🔕 Siren off',
			falseAlarm: '❌ False alarm',
			cancel: '✖️ Cancel',
			refresh: '🔄 Refresh',
		} as Record<TgAction, string>,
		pinFor: (what: string) => `🔢 Enter the PIN for "${what}"`,
		pinCancel: '✖️ Cancel',
		cancelled: 'Cancelled',
		expired: '⌛ The PIN entry has expired – please choose again',
		del: '⌫',
		ok: '✔️',
		done: '✅ Done',
		armedNow: (m: string) => `✅ ${m} switched on`,
		disarmedNow: '✅ Alarm system switched off',
		acked: '✅ Alarm acknowledged – the system stays armed',
		falseAlarm: '✅ Acknowledged as a false alarm – the system stays armed',
		silenced: '🔕 Sirens, lamps and Echos off – the alarm goes on until it is acknowledged',
		cancelledArming: '✅ Arming cancelled',
		noAlarm: 'ℹ️ No alarm is running',
		disabled: 'ℹ️ The alarm system is switched off in the settings',
		wrongPin: '⛔ Wrong PIN',
		pinLocked: '⛔ PIN entry locked – too many wrong tries',
		refusedAlarm: '⛔ Not possible while an alarm is running – acknowledge or switch off first',
		refusedEntry: '⛔ Not possible during the entry delay – switch off with the PIN',
		refusedOpen: (list: string) => `⚠️ Not armed – open: ${list}`,
		markedFalse: (who: string) => `❌ Alarm marked as a false alarm (${who})`,
		silencedLog: (who: string) => `🔕 Sirens switched off, the alarm goes on (${who})`,
		camTest: (name: string) => `📷 Test picture: ${name}`,
		camShot: (name: string, i: number, n: number) => `📷 ${name}${n > 1 ? ` (${i}/${n})` : ''}`,
	},
};

/** texts of the Telegram panel and its results */
export type TgTexts = (typeof TEXTS)['de'];

/**
 * Texts in a language (German or English)
 *
 * @param lang language
 */
export function tgTexts(lang: Lang): TgTexts {
	return TEXTS[lang] || TEXTS.en;
}

/** how long a PIN entry stays open */
const SESSION_MS = 2 * 60 * 1000;

interface Session {
	action: TgAction;
	digits: string;
	/** random code of every key -> digit, "del", "ok" or "x" (cancel) */
	keys: Map<string, string>;
	expires: number;
	/** the alarm message the action came from: its buttons are removed when done */
	alarmMsg?: number;
}

/**
 * Parses "[user]text" of telegram.x.communicate.request
 *
 * @param val value of the state
 */
export function parseRequest(val: unknown): { user: string; text: string } | null {
	const m = /^\[([^\]]*)\]([\s\S]*)$/.exec(typeof val === 'string' ? val : '');
	return m ? { user: m[1], text: m[2].trim() } : null;
}

/**
 * Is the text the key word for the menu? Case does not matter, a leading "/" is allowed (Telegram command)
 *
 * @param text message
 * @param word key word of the settings
 */
export function isMenuWord(text: string, word: string): boolean {
	const w = String(word || '')
		.trim()
		.toLowerCase();
	const t = String(text || '')
		.trim()
		.toLowerCase()
		.replace(/^\//, '')
		.replace(/@\S+$/, '');
	return !!w && t === w.replace(/^\//, '');
}

/** a random key code (8 characters) */
function code(): string {
	return randomBytes(6).toString('base64url');
}

/** Alarm panel in Telegram */
export class TelegramPanel {
	private sessions = new Map<string, Session>();
	private readonly T: TgTexts;

	/**
	 * @param host the adapter
	 */
	constructor(private host: TgHost) {
		this.T = tgTexts(host.lang);
	}

	/** prefix of the callback data of this instance */
	private get prefix(): string {
		return `hg${this.host.instNo}:`;
	}

	/**
	 * The buttons under an alarm message
	 */
	alarmKeyboard(): Keyboard {
		const b = (a: TgAction): Button => ({ text: this.T.buttons[a], callback_data: `${this.prefix}a:${a}` });
		return [[b('ack'), b('silence'), b('falseAlarm')]];
	}

	/**
	 * The buttons of the panel for the current state
	 *
	 * @param s status
	 */
	panelKeyboard(s: TgStatus): Keyboard {
		if (!this.host.menu) {
			// only the alarm buttons: they stay while the alarm runs
			return s.phase === 'alarm' ? this.alarmKeyboard() : [];
		}
		const b = (a: TgAction): Button => ({ text: this.T.buttons[a], callback_data: `${this.prefix}m:${a}` });
		switch (s.phase) {
			case 'alarm':
				return [[b('ack'), b('silence')], [b('falseAlarm'), b('off')], [b('refresh')]];
			case 'arming':
				return [[b('cancel'), b('off')], [b('refresh')]];
			case 'entry':
				return [[b('off')], [b('refresh')]];
			default:
				return [[b('full'), b('perimeter')], [b('night'), b('off')], [b('refresh')]];
		}
	}

	/**
	 * The text of the panel
	 *
	 * @param s status
	 * @param result result line of the last action
	 */
	panelText(s: TgStatus, result = ''): string {
		const lines = [this.T.title, ''];
		if (result) {
			lines.push(result, '');
		}
		lines.push(`${this.T.state}: ${s.state}${s.countdown > 0 ? ` (${this.T.countdown(s.countdown)})` : ''}`);
		if (s.phase === 'alarm' && s.trigger) {
			lines.push(`${this.T.trigger}: ${s.trigger}`);
		}
		if (s.open.length) {
			lines.push(`${this.T.open}: ${s.open.join(', ')}`);
		}
		const d = new Date(this.host.now());
		const hms = [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
		lines.push('', `${this.T.stand} ${hms}`);
		return lines.join('\n');
	}

	/**
	 * The keypad: digits in the usual order, every key with a new random code
	 *
	 * @param sess the PIN entry
	 */
	private keypad(sess: Session): Keyboard {
		sess.keys.clear();
		const key = (label: string, value: string): Button => {
			let c = code();
			while (sess.keys.has(c)) {
				c = code();
			}
			sess.keys.set(c, value);
			return { text: label, callback_data: `${this.prefix}k:${c}` };
		};
		const d = (n: string): Button => key(n, n);
		const rows: Keyboard = [
			[d('1'), d('2'), d('3')],
			[d('4'), d('5'), d('6')],
			[d('7'), d('8'), d('9')],
			[key(this.T.del, 'del'), d('0'), key(this.T.ok, 'ok')],
			[key(this.T.pinCancel, 'x')],
		];
		return rows;
	}

	/**
	 * text above the keypad
	 *
	 * @param sess the PIN entry
	 */
	private keypadText(sess: Session): string {
		const len = this.host.status().pinLength;
		const dots =
			len > 0 && sess.digits.length <= len
				? '●'.repeat(sess.digits.length) + '○'.repeat(len - sess.digits.length)
				: '●'.repeat(sess.digits.length) || '–';
		return `${this.T.title}\n\n${this.T.pinFor(this.T.buttons[sess.action].replace(/^\S+\s/, ''))}\n\n${dots}`;
	}

	/**
	 * Sends the panel as a new message
	 *
	 * @param inst telegram instance
	 * @param chatId chat
	 * @param result result line
	 */
	sendPanel(inst: string, chatId: string, result = ''): void {
		const s = this.host.status();
		this.host.send(inst, {
			chatId,
			text: this.panelText(s, result),
			reply_markup: { inline_keyboard: this.panelKeyboard(s) },
		});
	}

	/**
	 * Shows the panel in an existing message (or a new one when the message is not known)
	 *
	 * @param inst telegram instance
	 * @param chatId chat
	 * @param msgId message to replace
	 * @param result result line
	 */
	private showPanel(inst: string, chatId: string, msgId: number | null, result = ''): void {
		if (!msgId) {
			return this.sendPanel(inst, chatId, result);
		}
		const s = this.host.status();
		this.edit(inst, chatId, msgId, this.panelText(s, result), this.panelKeyboard(s));
	}

	/**
	 * replaces text and buttons of a message
	 *
	 * @param inst telegram instance
	 * @param chatId chat
	 * @param msgId message
	 * @param text new text
	 * @param kb new buttons
	 */
	private edit(inst: string, chatId: string, msgId: number, text: string, kb: Keyboard): void {
		this.host.send(inst, {
			chatId,
			text,
			editMessageText: { options: { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: kb } } },
		});
	}

	/**
	 * removes the buttons of a message (the alarm message, when it is done)
	 *
	 * @param inst telegram instance
	 * @param chatId chat
	 * @param msgId message
	 */
	private dropButtons(inst: string, chatId: string, msgId: number): void {
		this.host.send(inst, {
			chatId,
			text: '',
			editMessageReplyMarkup: {
				options: { chat_id: chatId, message_id: msgId },
				reply_markup: { inline_keyboard: [] },
			},
		});
	}

	/**
	 * the spinning clock of a pressed button stops (optionally with a short note)
	 *
	 * @param inst telegram instance
	 * @param chatId chat
	 * @param text note
	 */
	private answer(inst: string, chatId: string, text = ''): void {
		this.host.send(inst, { chatId, text: '', answerCallbackQuery: { text, showAlert: false } });
	}

	/**
	 * Is this a button of this instance?
	 *
	 * @param text text of the request
	 */
	isOurs(text: string): boolean {
		return text.startsWith(this.prefix);
	}

	/**
	 * A pressed button (callback data of this instance)
	 *
	 * @param inst telegram instance
	 * @param chatId chat
	 * @param msgId the message with the button
	 * @param data callback data
	 * @param who name for the logbook
	 */
	async onButton(inst: string, chatId: string, msgId: number | null, data: string, who: string): Promise<void> {
		const key = `${inst}/${chatId}`;
		const payload = data.slice(this.prefix.length);
		const [kind, value] = [payload.slice(0, 1), payload.slice(2)];
		this.answer(inst, chatId);
		if (kind === 'k') {
			return this.onKey(inst, chatId, msgId, key, value, who);
		}
		const action = value as TgAction;
		if ((kind !== 'm' && kind !== 'a') || !TG_ACTIONS.includes(action) || (kind === 'm' && !this.host.menu)) {
			return;
		}
		// a new choice ends a PIN entry that is still open in this chat
		this.sessions.delete(key);
		// the alarm message can be a picture - the panel comes as a new message below it
		const target = kind === 'm' ? msgId : null;
		if (action === 'refresh') {
			return this.showPanel(inst, chatId, target);
		}
		const res = await this.host.run(action, null, who);
		if (res.needPin) {
			const sess: Session = {
				action,
				digits: '',
				keys: new Map(),
				expires: this.host.now() + SESSION_MS,
				alarmMsg: kind === 'a' && msgId ? msgId : undefined,
			};
			this.sessions.set(key, sess);
			const kb = this.keypad(sess);
			if (target) {
				this.edit(inst, chatId, target, this.keypadText(sess), kb);
			} else {
				this.host.send(inst, { chatId, text: this.keypadText(sess), reply_markup: { inline_keyboard: kb } });
			}
			return;
		}
		if (res.ok && kind === 'a' && msgId && action !== 'silence') {
			this.dropButtons(inst, chatId, msgId);
		}
		this.showPanel(inst, chatId, target, res.text);
	}

	/**
	 * A key of the keypad
	 *
	 * @param inst telegram instance
	 * @param chatId chat
	 * @param msgId message of the keypad
	 * @param key session key
	 * @param codeVal random code of the key
	 * @param who name for the logbook
	 */
	private async onKey(
		inst: string,
		chatId: string,
		msgId: number | null,
		key: string,
		codeVal: string,
		who: string,
	): Promise<void> {
		const sess = this.sessions.get(key);
		const value = sess?.keys.get(codeVal);
		if (!sess || value === undefined || this.host.now() > sess.expires) {
			this.sessions.delete(key);
			return this.showPanel(inst, chatId, msgId, this.T.expired);
		}
		if (value === 'x') {
			this.sessions.delete(key);
			return this.showPanel(inst, chatId, msgId, this.T.cancelled);
		}
		if (value === 'del') {
			sess.digits = sess.digits.slice(0, -1);
		} else if (/^\d$/.test(value) && sess.digits.length < 12) {
			sess.digits += value;
		}
		const len = this.host.status().pinLength;
		if (value === 'ok' || (len > 0 && sess.digits.length >= len)) {
			this.sessions.delete(key);
			const res = await this.host.run(sess.action, sess.digits, who);
			if (res.ok && sess.alarmMsg && sess.action !== 'silence') {
				this.dropButtons(inst, chatId, sess.alarmMsg);
			}
			return this.showPanel(inst, chatId, msgId, res.text);
		}
		sess.expires = this.host.now() + SESSION_MS;
		if (msgId) {
			this.edit(inst, chatId, msgId, this.keypadText(sess), this.keypad(sess));
		}
	}

	/** forget all PIN entries (unload) */
	clear(): void {
		this.sessions.clear();
	}
}
