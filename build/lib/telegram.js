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
var telegram_exports = {};
__export(telegram_exports, {
  TG_ACTIONS: () => TG_ACTIONS,
  TelegramPanel: () => TelegramPanel,
  isMenuWord: () => isMenuWord,
  parseRequest: () => parseRequest,
  tgTexts: () => tgTexts
});
module.exports = __toCommonJS(telegram_exports);
var import_node_crypto = require("node:crypto");
const TG_ACTIONS = [
  "full",
  "perimeter",
  "night",
  "off",
  "ack",
  "silence",
  "falseAlarm",
  "cancel",
  "refresh"
];
const TEXTS = {
  de: {
    title: "\u{1F6E1}\uFE0F Home Guard",
    state: "Zustand",
    open: "Offen",
    trigger: "Ausgel\xF6st",
    countdown: (s) => `noch ${s} s`,
    stand: "Stand",
    buttons: {
      full: "\u{1F6E1}\uFE0F Vollschutz",
      perimeter: "\u{1F3E0} H\xFCllschutz",
      night: "\u{1F319} Nachtschutz",
      off: "\u{1F513} Aus",
      ack: "\u2705 Quittieren",
      silence: "\u{1F515} Sirene aus",
      falseAlarm: "\u274C Fehlalarm",
      cancel: "\u2716\uFE0F Abbrechen",
      refresh: "\u{1F504} Aktualisieren"
    },
    pinFor: (what) => `\u{1F522} PIN f\xFCr \u201E${what}\u201C eingeben`,
    pinCancel: "\u2716\uFE0F Abbrechen",
    cancelled: "Abgebrochen",
    expired: "\u231B Die PIN-Eingabe ist abgelaufen \u2013 bitte erneut w\xE4hlen",
    del: "\u232B",
    ok: "\u2714\uFE0F",
    done: "\u2705 Erledigt",
    armedNow: (m) => `\u2705 ${m} eingeschaltet`,
    disarmedNow: "\u2705 Alarmanlage ausgeschaltet",
    acked: "\u2705 Alarm quittiert \u2013 die Anlage bleibt scharf",
    falseAlarm: "\u2705 Als Fehlalarm quittiert \u2013 die Anlage bleibt scharf",
    silenced: "\u{1F515} Sirenen, Lampen und Echos aus \u2013 der Alarm l\xE4uft weiter, bis er quittiert wird",
    cancelledArming: "\u2705 Scharfschalten abgebrochen",
    noAlarm: "\u2139\uFE0F Es l\xE4uft kein Alarm",
    disabled: "\u2139\uFE0F Die Alarmanlage ist in den Einstellungen ausgeschaltet",
    wrongPin: "\u26D4 Falsche PIN",
    pinLocked: "\u26D4 PIN-Eingabe gesperrt \u2013 zu viele falsche Versuche",
    refusedAlarm: "\u26D4 Nicht m\xF6glich, solange ein Alarm l\xE4uft \u2013 erst quittieren oder ausschalten",
    refusedEntry: "\u26D4 Nicht m\xF6glich w\xE4hrend der Eingangsverz\xF6gerung \u2013 mit PIN ausschalten",
    refusedOpen: (list) => `\u26A0\uFE0F Nicht scharf geschaltet \u2013 offen: ${list}`,
    markedFalse: (who) => `\u274C Alarm als Fehlalarm markiert (${who})`,
    silencedLog: (who) => `\u{1F515} Sirenen ausgeschaltet, Alarm l\xE4uft weiter (${who})`,
    camTest: (name) => `\u{1F4F7} Testbild: ${name}`,
    camShot: (name, i, n) => `\u{1F4F7} ${name}${n > 1 ? ` (${i}/${n})` : ""}`
  },
  en: {
    title: "\u{1F6E1}\uFE0F Home Guard",
    state: "State",
    open: "Open",
    trigger: "Triggered",
    countdown: (s) => `${s} s left`,
    stand: "As of",
    buttons: {
      full: "\u{1F6E1}\uFE0F Full",
      perimeter: "\u{1F3E0} Perimeter",
      night: "\u{1F319} Night",
      off: "\u{1F513} Off",
      ack: "\u2705 Acknowledge",
      silence: "\u{1F515} Siren off",
      falseAlarm: "\u274C False alarm",
      cancel: "\u2716\uFE0F Cancel",
      refresh: "\u{1F504} Refresh"
    },
    pinFor: (what) => `\u{1F522} Enter the PIN for "${what}"`,
    pinCancel: "\u2716\uFE0F Cancel",
    cancelled: "Cancelled",
    expired: "\u231B The PIN entry has expired \u2013 please choose again",
    del: "\u232B",
    ok: "\u2714\uFE0F",
    done: "\u2705 Done",
    armedNow: (m) => `\u2705 ${m} switched on`,
    disarmedNow: "\u2705 Alarm system switched off",
    acked: "\u2705 Alarm acknowledged \u2013 the system stays armed",
    falseAlarm: "\u2705 Acknowledged as a false alarm \u2013 the system stays armed",
    silenced: "\u{1F515} Sirens, lamps and Echos off \u2013 the alarm goes on until it is acknowledged",
    cancelledArming: "\u2705 Arming cancelled",
    noAlarm: "\u2139\uFE0F No alarm is running",
    disabled: "\u2139\uFE0F The alarm system is switched off in the settings",
    wrongPin: "\u26D4 Wrong PIN",
    pinLocked: "\u26D4 PIN entry locked \u2013 too many wrong tries",
    refusedAlarm: "\u26D4 Not possible while an alarm is running \u2013 acknowledge or switch off first",
    refusedEntry: "\u26D4 Not possible during the entry delay \u2013 switch off with the PIN",
    refusedOpen: (list) => `\u26A0\uFE0F Not armed \u2013 open: ${list}`,
    markedFalse: (who) => `\u274C Alarm marked as a false alarm (${who})`,
    silencedLog: (who) => `\u{1F515} Sirens switched off, the alarm goes on (${who})`,
    camTest: (name) => `\u{1F4F7} Test picture: ${name}`,
    camShot: (name, i, n) => `\u{1F4F7} ${name}${n > 1 ? ` (${i}/${n})` : ""}`
  }
};
function tgTexts(lang) {
  return TEXTS[lang] || TEXTS.en;
}
const SESSION_MS = 2 * 60 * 1e3;
function parseRequest(val) {
  const m = /^\[([^\]]*)\]([\s\S]*)$/.exec(typeof val === "string" ? val : "");
  return m ? { user: m[1], text: m[2].trim() } : null;
}
function isMenuWord(text, word) {
  const w = String(word || "").trim().toLowerCase();
  const t = String(text || "").trim().toLowerCase().replace(/^\//, "").replace(/@\S+$/, "");
  return !!w && t === w.replace(/^\//, "");
}
function code() {
  return (0, import_node_crypto.randomBytes)(6).toString("base64url");
}
class TelegramPanel {
  /**
   * @param host the adapter
   */
  constructor(host) {
    this.host = host;
    this.T = tgTexts(host.lang);
  }
  sessions = /* @__PURE__ */ new Map();
  T;
  /** prefix of the callback data of this instance */
  get prefix() {
    return `hg${this.host.instNo}:`;
  }
  /**
   * The buttons under an alarm message
   */
  alarmKeyboard() {
    const b = (a) => ({ text: this.T.buttons[a], callback_data: `${this.prefix}a:${a}` });
    return [[b("ack"), b("silence"), b("falseAlarm")]];
  }
  /**
   * The buttons of the panel for the current state
   *
   * @param s status
   */
  panelKeyboard(s) {
    if (!this.host.menu) {
      return s.phase === "alarm" ? this.alarmKeyboard() : [];
    }
    const b = (a) => ({ text: this.T.buttons[a], callback_data: `${this.prefix}m:${a}` });
    switch (s.phase) {
      case "alarm":
        return [[b("ack"), b("silence")], [b("falseAlarm"), b("off")], [b("refresh")]];
      case "arming":
        return [[b("cancel"), b("off")], [b("refresh")]];
      case "entry":
        return [[b("off")], [b("refresh")]];
      default:
        return [[b("full"), b("perimeter")], [b("night"), b("off")], [b("refresh")]];
    }
  }
  /**
   * The text of the panel
   *
   * @param s status
   * @param result result line of the last action
   */
  panelText(s, result = "") {
    const lines = [this.T.title, ""];
    if (result) {
      lines.push(result, "");
    }
    lines.push(`${this.T.state}: ${s.state}${s.countdown > 0 ? ` (${this.T.countdown(s.countdown)})` : ""}`);
    if (s.phase === "alarm" && s.trigger) {
      lines.push(`${this.T.trigger}: ${s.trigger}`);
    }
    if (s.open.length) {
      lines.push(`${this.T.open}: ${s.open.join(", ")}`);
    }
    const d = new Date(this.host.now());
    const hms = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
    lines.push("", `${this.T.stand} ${hms}`);
    return lines.join("\n");
  }
  /**
   * The keypad: digits in the usual order, every key with a new random code
   *
   * @param sess the PIN entry
   */
  keypad(sess) {
    sess.keys.clear();
    const key = (label, value) => {
      let c = code();
      while (sess.keys.has(c)) {
        c = code();
      }
      sess.keys.set(c, value);
      return { text: label, callback_data: `${this.prefix}k:${c}` };
    };
    const d = (n) => key(n, n);
    const rows = [
      [d("1"), d("2"), d("3")],
      [d("4"), d("5"), d("6")],
      [d("7"), d("8"), d("9")],
      [key(this.T.del, "del"), d("0"), key(this.T.ok, "ok")],
      [key(this.T.pinCancel, "x")]
    ];
    return rows;
  }
  /**
   * text above the keypad
   *
   * @param sess the PIN entry
   */
  keypadText(sess) {
    const len = this.host.status().pinLength;
    const dots = len > 0 && sess.digits.length <= len ? "\u25CF".repeat(sess.digits.length) + "\u25CB".repeat(len - sess.digits.length) : "\u25CF".repeat(sess.digits.length) || "\u2013";
    return `${this.T.title}

${this.T.pinFor(this.T.buttons[sess.action].replace(/^\S+\s/, ""))}

${dots}`;
  }
  /**
   * Sends the panel as a new message
   *
   * @param inst telegram instance
   * @param chatId chat
   * @param result result line
   */
  sendPanel(inst, chatId, result = "") {
    const s = this.host.status();
    this.host.send(inst, {
      chatId,
      text: this.panelText(s, result),
      reply_markup: { inline_keyboard: this.panelKeyboard(s) }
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
  showPanel(inst, chatId, msgId, result = "") {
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
  edit(inst, chatId, msgId, text, kb) {
    this.host.send(inst, {
      chatId,
      text,
      editMessageText: { options: { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: kb } } }
    });
  }
  /**
   * removes the buttons of a message (the alarm message, when it is done)
   *
   * @param inst telegram instance
   * @param chatId chat
   * @param msgId message
   */
  dropButtons(inst, chatId, msgId) {
    this.host.send(inst, {
      chatId,
      text: "",
      editMessageReplyMarkup: {
        options: { chat_id: chatId, message_id: msgId },
        reply_markup: { inline_keyboard: [] }
      }
    });
  }
  /**
   * the spinning clock of a pressed button stops (optionally with a short note)
   *
   * @param inst telegram instance
   * @param chatId chat
   * @param text note
   */
  answer(inst, chatId, text = "") {
    this.host.send(inst, { chatId, text: "", answerCallbackQuery: { text, showAlert: false } });
  }
  /**
   * Is this a button of this instance?
   *
   * @param text text of the request
   */
  isOurs(text) {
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
  async onButton(inst, chatId, msgId, data, who) {
    const key = `${inst}/${chatId}`;
    const payload = data.slice(this.prefix.length);
    const [kind, value] = [payload.slice(0, 1), payload.slice(2)];
    this.answer(inst, chatId);
    if (kind === "k") {
      return this.onKey(inst, chatId, msgId, key, value, who);
    }
    const action = value;
    if (kind !== "m" && kind !== "a" || !TG_ACTIONS.includes(action) || kind === "m" && !this.host.menu) {
      return;
    }
    this.sessions.delete(key);
    const target = kind === "m" ? msgId : null;
    if (action === "refresh") {
      return this.showPanel(inst, chatId, target);
    }
    const res = await this.host.run(action, null, who);
    if (res.needPin) {
      const sess = {
        action,
        digits: "",
        keys: /* @__PURE__ */ new Map(),
        expires: this.host.now() + SESSION_MS,
        alarmMsg: kind === "a" && msgId ? msgId : void 0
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
    if (res.ok && kind === "a" && msgId && action !== "silence") {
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
  async onKey(inst, chatId, msgId, key, codeVal, who) {
    const sess = this.sessions.get(key);
    const value = sess == null ? void 0 : sess.keys.get(codeVal);
    if (!sess || value === void 0 || this.host.now() > sess.expires) {
      this.sessions.delete(key);
      return this.showPanel(inst, chatId, msgId, this.T.expired);
    }
    if (value === "x") {
      this.sessions.delete(key);
      return this.showPanel(inst, chatId, msgId, this.T.cancelled);
    }
    if (value === "del") {
      sess.digits = sess.digits.slice(0, -1);
    } else if (/^\d$/.test(value) && sess.digits.length < 12) {
      sess.digits += value;
    }
    const len = this.host.status().pinLength;
    if (value === "ok" || len > 0 && sess.digits.length >= len) {
      this.sessions.delete(key);
      const res = await this.host.run(sess.action, sess.digits, who);
      if (res.ok && sess.alarmMsg && sess.action !== "silence") {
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
  clear() {
    this.sessions.clear();
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  TG_ACTIONS,
  TelegramPanel,
  isMenuWord,
  parseRequest,
  tgTexts
});
//# sourceMappingURL=telegram.js.map
