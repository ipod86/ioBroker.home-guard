/**
 * Snapshots of IP cameras: one JPEG picture from a snapshot URL (http or https), with Basic or Digest login.
 * Self-signed certificates of cameras in the home network are accepted.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

/** a camera of the settings */
export interface CameraRow {
	enabled?: boolean;
	/** own name, chosen in the sensor table */
	name: string;
	/** snapshot URL, e.g. http://192.168.1.20/cgi-bin/snapshot.cgi */
	url: string;
	user?: string;
	/** stored encrypted (see PASSWORD_MARK) */
	password?: string;
	/** a picture on every alarm, whichever sensor triggered */
	always?: boolean;
}

/** marks an encrypted password in the settings */
export const PASSWORD_MARK = '$hg1$';
/** largest picture that is accepted */
const MAX_BYTES = 10 * 1024 * 1024;

interface Answer {
	status: number;
	headers: http.IncomingHttpHeaders;
	body: Buffer;
}

/**
 * one GET request
 *
 * @param url address
 * @param headers request headers
 * @param timeoutMs time limit
 */
function get(url: URL, headers: Record<string, string>, timeoutMs: number): Promise<Answer> {
	return new Promise((resolve, reject) => {
		const lib = url.protocol === 'https:' ? https : http;
		const req = lib.request(url, { method: 'GET', headers, timeout: timeoutMs, rejectUnauthorized: false }, res => {
			const chunks: Buffer[] = [];
			let size = 0;
			res.on('data', (c: Buffer) => {
				size += c.length;
				if (size > MAX_BYTES) {
					req.destroy(new Error('picture too large'));
					return;
				}
				chunks.push(c);
			});
			res.on('end', () =>
				resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }),
			);
			res.on('error', reject);
		});
		req.on('timeout', () => req.destroy(new Error('timeout')));
		req.on('error', reject);
		req.end();
	});
}

/**
 * The fields of a "WWW-Authenticate: Digest ..." header
 *
 * @param header header value
 */
export function parseDigest(header: string): Record<string, string> | null {
	const m = /^\s*Digest\s+(.*)$/i.exec(header);
	if (!m) {
		return null;
	}
	const out: Record<string, string> = {};
	const re = /([a-z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^,\s]*))/gi;
	let p: RegExpExecArray | null;
	while ((p = re.exec(m[1]))) {
		out[p[1].toLowerCase()] = p[2] ?? p[3] ?? '';
	}
	return out;
}

/**
 * The "Authorization: Digest ..." header for a request (RFC 7616, MD5 / MD5-sess / SHA-256, qop auth or none)
 *
 * @param ch fields of the challenge
 * @param user user name
 * @param pass password
 * @param uri path and query of the request
 * @param cnonce client nonce (random when not given)
 */
export function digestHeader(
	ch: Record<string, string>,
	user: string,
	pass: string,
	uri: string,
	cnonce?: string,
): string {
	const algo = (ch.algorithm || 'MD5').toUpperCase();
	const hname = algo.startsWith('SHA-256') ? 'sha256' : 'md5';
	const h = (s: string): string => createHash(hname).update(s).digest('hex');
	const cn = cnonce || randomBytes(8).toString('hex');
	const nc = '00000001';
	let ha1 = h(`${user}:${ch.realm || ''}:${pass}`);
	if (algo.endsWith('-SESS')) {
		ha1 = h(`${ha1}:${ch.nonce || ''}:${cn}`);
	}
	const ha2 = h(`GET:${uri}`);
	const qops = (ch.qop || '').split(',').map(q => q.trim());
	const qop = qops.includes('auth') ? 'auth' : '';
	const response = qop ? h(`${ha1}:${ch.nonce}:${nc}:${cn}:${qop}:${ha2}`) : h(`${ha1}:${ch.nonce}:${ha2}`);
	const parts = [
		`username="${user}"`,
		`realm="${ch.realm || ''}"`,
		`nonce="${ch.nonce || ''}"`,
		`uri="${uri}"`,
		`algorithm=${ch.algorithm || 'MD5'}`,
		`response="${response}"`,
	];
	if (ch.opaque !== undefined) {
		parts.push(`opaque="${ch.opaque}"`);
	}
	if (qop) {
		parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cn}"`);
	}
	return `Digest ${parts.join(', ')}`;
}

/**
 * Is it a picture? JPEG, PNG or GIF by its first bytes
 *
 * @param b data
 */
export function isPicture(b: Buffer): boolean {
	return (
		b.length > 100 &&
		((b[0] === 0xff && b[1] === 0xd8) ||
			(b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) ||
			b.subarray(0, 4).toString('latin1') === 'GIF8')
	);
}

/**
 * Loads one picture from a snapshot URL. User and password may also be in the URL (http://user:pass@host/...).
 *
 * @param rawUrl snapshot URL
 * @param user user name (optional)
 * @param pass password (optional)
 * @param timeoutMs time limit per request
 */
export async function fetchSnapshot(rawUrl: string, user = '', pass = '', timeoutMs = 5000): Promise<Buffer> {
	const url = new URL(String(rawUrl || '').trim());
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error('only http and https addresses');
	}
	if (url.username && !user) {
		user = decodeURIComponent(url.username);
		pass = decodeURIComponent(url.password);
	}
	url.username = '';
	url.password = '';
	const headers: Record<string, string> = { 'User-Agent': 'ioBroker.home-guard', Accept: 'image/*' };
	if (user) {
		headers.Authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
	}
	let res = await get(url, headers, timeoutMs);
	if (res.status === 401 && user) {
		const raw = res.headers['www-authenticate'];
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
		throw new Error('the answer is no picture');
	}
	return res.body;
}
