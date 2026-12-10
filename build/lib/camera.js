"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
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
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var camera_exports = {};
__export(camera_exports, {
  PASSWORD_MARK: () => PASSWORD_MARK,
  digestHeader: () => digestHeader,
  fetchSnapshot: () => fetchSnapshot,
  isPicture: () => isPicture,
  parseDigest: () => parseDigest
});
module.exports = __toCommonJS(camera_exports);
var import_node_crypto = require("node:crypto");
var import_node_http = __toESM(require("node:http"));
var import_node_https = __toESM(require("node:https"));
const PASSWORD_MARK = "$hg1$";
const MAX_BYTES = 10 * 1024 * 1024;
function get(url, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? import_node_https.default : import_node_http.default;
    const req = lib.request(url, { method: "GET", headers, timeout: timeoutMs, rejectUnauthorized: false }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > MAX_BYTES) {
          req.destroy(new Error("picture too large"));
          return;
        }
        chunks.push(c);
      });
      res.on(
        "end",
        () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) })
      );
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}
function parseDigest(header) {
  var _a, _b;
  const m = /^\s*Digest\s+(.*)$/i.exec(header);
  if (!m) {
    return null;
  }
  const out = {};
  const re = /([a-z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^,\s]*))/gi;
  let p;
  while (p = re.exec(m[1])) {
    out[p[1].toLowerCase()] = (_b = (_a = p[2]) != null ? _a : p[3]) != null ? _b : "";
  }
  return out;
}
function digestHeader(ch, user, pass, uri, cnonce) {
  const algo = (ch.algorithm || "MD5").toUpperCase();
  const hname = algo.startsWith("SHA-256") ? "sha256" : "md5";
  const h = (s) => (0, import_node_crypto.createHash)(hname).update(s).digest("hex");
  const cn = cnonce || (0, import_node_crypto.randomBytes)(8).toString("hex");
  const nc = "00000001";
  let ha1 = h(`${user}:${ch.realm || ""}:${pass}`);
  if (algo.endsWith("-SESS")) {
    ha1 = h(`${ha1}:${ch.nonce || ""}:${cn}`);
  }
  const ha2 = h(`GET:${uri}`);
  const qops = (ch.qop || "").split(",").map((q) => q.trim());
  const qop = qops.includes("auth") ? "auth" : "";
  const response = qop ? h(`${ha1}:${ch.nonce}:${nc}:${cn}:${qop}:${ha2}`) : h(`${ha1}:${ch.nonce}:${ha2}`);
  const parts = [
    `username="${user}"`,
    `realm="${ch.realm || ""}"`,
    `nonce="${ch.nonce || ""}"`,
    `uri="${uri}"`,
    `algorithm=${ch.algorithm || "MD5"}`,
    `response="${response}"`
  ];
  if (ch.opaque !== void 0) {
    parts.push(`opaque="${ch.opaque}"`);
  }
  if (qop) {
    parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cn}"`);
  }
  return `Digest ${parts.join(", ")}`;
}
function isPicture(b) {
  return b.length > 100 && (b[0] === 255 && b[1] === 216 || b[0] === 137 && b[1] === 80 && b[2] === 78 && b[3] === 71 || b.subarray(0, 4).toString("latin1") === "GIF8");
}
async function fetchSnapshot(rawUrl, user = "", pass = "", timeoutMs = 5e3) {
  const url = new URL(String(rawUrl || "").trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("only http and https addresses");
  }
  if (url.username && !user) {
    user = decodeURIComponent(url.username);
    pass = decodeURIComponent(url.password);
  }
  url.username = "";
  url.password = "";
  const headers = { "User-Agent": "ioBroker.home-guard", Accept: "image/*" };
  if (user) {
    headers.Authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  }
  let res = await get(url, headers, timeoutMs);
  if (res.status === 401 && user) {
    const raw = res.headers["www-authenticate"];
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const ch = list.map(parseDigest).find(Boolean);
    if (ch) {
      headers.Authorization = digestHeader(ch, user, pass, `${url.pathname}${url.search}`);
      res = await get(url, headers, timeoutMs);
    }
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(`login refused (HTTP ${res.status})`);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status}`);
  }
  if (!isPicture(res.body)) {
    throw new Error("the answer is no picture");
  }
  return res.body;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  PASSWORD_MARK,
  digestHeader,
  fetchSnapshot,
  isPicture,
  parseDigest
});
//# sourceMappingURL=camera.js.map
