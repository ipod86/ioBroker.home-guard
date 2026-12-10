import { expect } from 'chai';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { digestHeader, fetchSnapshot, isPicture, parseDigest } from './camera';

const md5 = (s: string): string => createHash('md5').update(s).digest('hex');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1)]);

describe('camera', () => {
	it('parses a digest challenge', () => {
		const ch = parseDigest('Digest realm="cam", qop="auth,auth-int", nonce="abc", opaque="xyz", algorithm=MD5');
		expect(ch).to.deep.equal({ realm: 'cam', qop: 'auth,auth-int', nonce: 'abc', opaque: 'xyz', algorithm: 'MD5' });
		expect(parseDigest('Basic realm="x"')).to.equal(null);
	});

	it('computes the digest response (RFC 2617 example)', () => {
		const h = digestHeader(
			{
				realm: 'testrealm@host.com',
				qop: 'auth,auth-int',
				nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093',
				opaque: '5ccc069c403ebaf9f0171e9517f40e41',
			},
			'Mufasa',
			'Circle Of Life',
			'/dir/index.html',
			'0a4f113b',
		);
		expect(h).to.contain('response="6629fae49393a05397450978507c4ef1"');
	});

	it('recognises pictures', () => {
		expect(isPicture(JPEG)).to.equal(true);
		expect(isPicture(Buffer.from('<html>login</html>'.padEnd(200)))).to.equal(false);
	});

	it('loads a picture with digest login', async () => {
		const server = http.createServer((req, res) => {
			const auth = String(req.headers.authorization || '');
			if (!auth.startsWith('Digest ')) {
				res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="cam", qop="auth", nonce="n1"' });
				return res.end();
			}
			const f = parseDigest(auth)!;
			const ha1 = md5(`admin:cam:secret`);
			const ha2 = md5(`GET:${f.uri}`);
			const ok = f.response === md5(`${ha1}:n1:${f.nc}:${f.cnonce}:auth:${ha2}`);
			res.writeHead(ok ? 200 : 401, { 'Content-Type': 'image/jpeg' });
			res.end(ok ? JPEG : undefined);
		});
		await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
		const port = (server.address() as AddressInfo).port;
		try {
			const buf = await fetchSnapshot(`http://127.0.0.1:${port}/snap.jpg?x=1`, 'admin', 'secret');
			expect(buf.equals(JPEG)).to.equal(true);
			let err = '';
			await fetchSnapshot(`http://127.0.0.1:${port}/snap.jpg`, 'admin', 'wrong').catch(
				(e: Error) => (err = e.message),
			);
			expect(err).to.contain('401');
		} finally {
			server.close();
		}
	});
});
