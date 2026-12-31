import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	checkRateLimits,
	createMemoryRateLimitStore,
	DEFAULT_IP_RATE_LIMIT,
	DEFAULT_PHONE_RATE_LIMIT,
	extractClientIp,
	extractTurnstileToken,
	readTurnstileConfig,
	recordRateLimitHits,
	resolveRateLimitStore,
	sha256Hex,
	TURNSTILE_VERIFY_URL,
	verifyTurnstileToken,
} from '../src/lib/sms-demo-protection.mjs';
import { handleSmsDemoRequest } from '../src/lib/sms-lead.mjs';
import { handleTurnstileSiteKeyMiddleware } from '../functions/_middleware.js';
import { initTurnstileWidget, isLocalHostname } from '../src/lib/turnstile-client.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = join(__dirname, '..', 'dist');

const TEST_ENV = {
	SPEED_TO_LEAD_BASE_URL: 'https://leads.example.test',
	SPEED_TO_LEAD_TENANT_ID: 'truss-test',
	SPEED_TO_LEAD_WEBHOOK_SECRET: 'hmac-secret-for-protection-tests',
	TURNSTILE_SECRET_KEY: 'turnstile-secret-for-protection-tests',
};

const VALID_BODY = {
	fullName: 'Maya Alvarez',
	phone: '(212) 555-0199',
	email: 'maya@alvarezrealty.com',
	listingAddress: '142 Court St',
	notes: 'Testing protection flow.',
	smsConsent: true,
	idempotencyKey: 'prot-idem-1',
	turnstileToken: 'tok-valid-123',
	consentRef: 'https://trusslabs.org/sms-demo#tcpa-sms-opt-in-v1',
};

function makePost(body, headers = {}) {
	return new Request('https://trusslabs.org/api/sms-demo', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'cf-connecting-ip': '203.0.113.10',
			...headers,
		},
		body: JSON.stringify(body),
	});
}

function makeMockKv() {
	const map = new Map();
	const puts = [];
	return {
		map,
		puts,
		async get(key) {
			return map.has(key) ? map.get(key) : null;
		},
		async put(key, value, options) {
			map.set(key, value);
			puts.push({ key, value, options });
		},
	};
}

function makeMockCache() {
	const entries = new Map();
	const puts = [];
	return {
		entries,
		puts,
		async match(request) {
			const cached = entries.get(request.url);
			if (!cached) return undefined;
			return cached.clone();
		},
		async put(request, response) {
			entries.set(request.url, response.clone());
			puts.push({ url: request.url, cacheControl: response.headers.get('Cache-Control') });
		},
	};
}

function makeRoutingFetch({ turnstileResponse, upstreamResponse, onTurnstile, onUpstream } = {}) {
	return async (url, init) => {
		const target = String(url);
		if (target === TURNSTILE_VERIFY_URL) {
			if (onTurnstile) onTurnstile(target, init);
			if (typeof turnstileResponse === 'function') return turnstileResponse(target, init);
			return (
				turnstileResponse ??
				new Response(JSON.stringify({ success: true, hostname: 'trusslabs.org' }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				})
			);
		}
		if (onUpstream) onUpstream(target, init);
		if (typeof upstreamResponse === 'function') return upstreamResponse(target, init);
		return (
			upstreamResponse ??
			new Response(
				JSON.stringify({ ok: true, replayed: false, lead_id: 'lead_ok', job_id: 'job_ok' }),
				{ status: 202, headers: { 'Content-Type': 'application/json' } },
			)
		);
	};
}

describe('Turnstile config and token extraction', () => {
	it('reads required secret key and optional normalized hostname', () => {
		assert.deepEqual(readTurnstileConfig({}), {
			ok: false,
			missing: ['TURNSTILE_SECRET_KEY'],
		});
		assert.deepEqual(
			readTurnstileConfig({
				TURNSTILE_SECRET_KEY: '  sec-123  ',
				TURNSTILE_EXPECTED_HOSTNAME: '  TrussLabs.ORG ',
			}),
			{
				ok: true,
				config: {
					secretKey: 'sec-123',
					expectedHostname: 'trusslabs.org',
				},
			},
		);
	});

	it('extracts valid tokens from turnstileToken or cf-turnstile-response and rejects bad values', () => {
		assert.deepEqual(extractTurnstileToken({ turnstileToken: '  abc-123  ' }), {
			ok: true,
			token: 'abc-123',
		});
		assert.deepEqual(extractTurnstileToken({ 'cf-turnstile-response': 'cf-tok' }), {
			ok: true,
			token: 'cf-tok',
		});

		for (const bad of [{}, { turnstileToken: '' }, { turnstileToken: '   ' }, { turnstileToken: 42 }, { turnstileToken: 'x'.repeat(2049) }]) {
			const res = extractTurnstileToken(bad);
			assert.equal(res.ok, false);
		}
	});

	it('extracts normalized client IP following Cloudflare header priority', () => {
		assert.equal(
			extractClientIp(
				new Request('https://trusslabs.org/api/sms-demo', {
					headers: {
						'cf-connecting-ip': ' 2001:DB8::1 ',
						'x-forwarded-for': '198.51.100.1, 198.51.100.2',
						'x-real-ip': '192.0.2.5',
					},
				}),
			),
			'2001:db8::1',
		);
		assert.equal(
			extractClientIp(
				new Request('https://trusslabs.org/api/sms-demo', {
					headers: { 'x-forwarded-for': '198.51.100.1, 198.51.100.2' },
				}),
			),
			'198.51.100.1',
		);
		assert.equal(
			extractClientIp(
				new Request('https://trusslabs.org/api/sms-demo', {
					headers: { 'x-real-ip': '192.0.2.5' },
				}),
			),
			'192.0.2.5',
		);
		assert.equal(
			extractClientIp(new Request('https://trusslabs.org/api/sms-demo'), '127.0.0.1'),
			'127.0.0.1',
		);
		assert.equal(
			extractClientIp(new Request('https://trusslabs.org/api/sms-demo')),
			'unknown',
		);
	});
});

describe('verifyTurnstileToken', () => {
	it('sends secret, response, and remoteip and validates expected hostname', async () => {
		let captured = null;
		const res = await verifyTurnstileToken({
			token: 'tok-abc',
			secretKey: TEST_ENV.TURNSTILE_SECRET_KEY,
			remoteIp: '203.0.113.55',
			expectedHostname: 'trusslabs.org',
			fetchImpl: async (url, init) => {
				captured = { url: String(url), init };
				return new Response(
					JSON.stringify({ success: true, hostname: 'TrussLabs.org' }),
					{ status: 200 },
				);
			},
		});

		assert.deepEqual(res, { ok: true, hostname: 'trusslabs.org' });
		assert.equal(captured.url, TURNSTILE_VERIFY_URL);
		assert.equal(captured.init.method, 'POST');
		assert.deepEqual(JSON.parse(captured.init.body), {
			secret: TEST_ENV.TURNSTILE_SECRET_KEY,
			response: 'tok-abc',
			remoteip: '203.0.113.55',
		});
	});

	it('fails closed on rejected tokens, hostname mismatch, upstream errors, and timeouts', async () => {
		const rejected = await verifyTurnstileToken({
			token: 'bad-tok',
			secretKey: TEST_ENV.TURNSTILE_SECRET_KEY,
			fetchImpl: async () =>
				new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), {
					status: 200,
				}),
		});
		assert.equal(rejected.ok, false);
		assert.equal(rejected.status, 403);
		assert.equal(rejected.error.includes(TEST_ENV.TURNSTILE_SECRET_KEY), false);

		const mismatch = await verifyTurnstileToken({
			token: 'tok',
			secretKey: TEST_ENV.TURNSTILE_SECRET_KEY,
			expectedHostname: 'trusslabs.org',
			fetchImpl: async () =>
				new Response(JSON.stringify({ success: true, hostname: 'evil.example' }), { status: 200 }),
		});
		assert.equal(mismatch.ok, false);
		assert.equal(mismatch.status, 403);

		const httpErr = await verifyTurnstileToken({
			token: 'tok',
			secretKey: TEST_ENV.TURNSTILE_SECRET_KEY,
			fetchImpl: async () => new Response('down', { status: 500 }),
		});
		assert.equal(httpErr.ok, false);
		assert.equal(httpErr.status, 502);

		const badJson = await verifyTurnstileToken({
			token: 'tok',
			secretKey: TEST_ENV.TURNSTILE_SECRET_KEY,
			fetchImpl: async () => new Response('not-json', { status: 200 }),
		});
		assert.equal(badJson.ok, false);
		assert.equal(badJson.status, 502);

		const netErr = await verifyTurnstileToken({
			token: 'tok',
			secretKey: TEST_ENV.TURNSTILE_SECRET_KEY,
			fetchImpl: async () => {
				throw new Error(`network down secret=${TEST_ENV.TURNSTILE_SECRET_KEY}`);
			},
		});
		assert.equal(netErr.ok, false);
		assert.equal(netErr.status, 502);
		assert.equal(netErr.error.includes(TEST_ENV.TURNSTILE_SECRET_KEY), false);

		const timeout = await verifyTurnstileToken({
			token: 'tok',
			secretKey: TEST_ENV.TURNSTILE_SECRET_KEY,
			timeoutMs: 15,
			fetchImpl: async (_url, init) =>
				new Promise((_, reject) => {
					init.signal.addEventListener('abort', () => {
						const err = new Error('aborted');
						err.name = 'AbortError';
						reject(err);
					});
				}),
		});
		assert.equal(timeout.ok, false);
		assert.equal(timeout.status, 504);
	});
});

describe('handleSmsDemoRequest Turnstile gate order', () => {
	it('fails closed with 503 when TURNSTILE_SECRET_KEY is missing', async () => {
		let fetchCalls = 0;
		const res = await handleSmsDemoRequest(
			makePost(VALID_BODY),
			{
				SPEED_TO_LEAD_BASE_URL: TEST_ENV.SPEED_TO_LEAD_BASE_URL,
				SPEED_TO_LEAD_TENANT_ID: TEST_ENV.SPEED_TO_LEAD_TENANT_ID,
				SPEED_TO_LEAD_WEBHOOK_SECRET: TEST_ENV.SPEED_TO_LEAD_WEBHOOK_SECRET,
			},
			{
				fetchImpl: async () => {
					fetchCalls += 1;
					throw new Error('must not be called');
				},
			},
		);
		assert.equal(res.status, 503);
		assert.equal(fetchCalls, 0);
		const body = await res.json();
		assert.equal(
			body.error,
			'The live SMS demo is temporarily paused. Email contact@trusslabs.org to request a walkthrough.',
		);
		assert.equal(body.error.includes('Security verification is not configured'), false);
		assert.equal(body.error.includes('SMS demo service is not configured yet'), false);
	});

	it('rejects missing/malformed turnstileToken with 400 without calling siteverify or upstream', async () => {
		let fetchCalls = 0;
		const res = await handleSmsDemoRequest(
			makePost({ ...VALID_BODY, turnstileToken: '' }),
			TEST_ENV,
			{
				rateLimitStore: createMemoryRateLimitStore(),
				fetchImpl: async () => {
					fetchCalls += 1;
					throw new Error('must not be called');
				},
			},
		);
		assert.equal(res.status, 400);
		assert.equal(fetchCalls, 0);
		const body = await res.json();
		assert.equal(body.ok, false);
		assert.ok(body.fieldErrors.turnstileToken);
	});

	it('rejects failed Turnstile verification with 403 without calling upstream or consuming quota', async () => {
		const store = createMemoryRateLimitStore();
		let upstreamCalls = 0;

		const failRes = await handleSmsDemoRequest(makePost(VALID_BODY), TEST_ENV, {
			rateLimitStore: store,
			fetchImpl: makeRoutingFetch({
				turnstileResponse: new Response(JSON.stringify({ success: false }), { status: 200 }),
				onUpstream: () => {
					upstreamCalls += 1;
				},
			}),
		});
		assert.equal(failRes.status, 403);
		assert.equal(upstreamCalls, 0);
		const failText = await failRes.text();
		assert.equal(failText.includes(TEST_ENV.TURNSTILE_SECRET_KEY), false);

		// Verify quota was NOT consumed by the rejected Turnstile call: 2 valid calls still succeed.
		for (let i = 0; i < 2; i += 1) {
			const okRes = await handleSmsDemoRequest(makePost(VALID_BODY), TEST_ENV, {
				rateLimitStore: store,
				fetchImpl: makeRoutingFetch({
					onUpstream: () => {
						upstreamCalls += 1;
					},
				}),
			});
			assert.equal(okRes.status, 202);
		}
		assert.equal(upstreamCalls, 2);
	});

	it('fails closed with 502 on Turnstile outage without calling upstream or leaking secret', async () => {
		let upstreamCalls = 0;
		const res = await handleSmsDemoRequest(makePost(VALID_BODY), TEST_ENV, {
			rateLimitStore: createMemoryRateLimitStore(),
			fetchImpl: makeRoutingFetch({
				turnstileResponse: new Response(`error ${TEST_ENV.TURNSTILE_SECRET_KEY}`, { status: 503 }),
				onUpstream: () => {
					upstreamCalls += 1;
				},
			}),
		});
		assert.equal(res.status, 502);
		assert.equal(upstreamCalls, 0);
		const text = await res.text();
		assert.equal(text.includes(TEST_ENV.TURNSTILE_SECRET_KEY), false);
	});
});

describe('Per-phone and per-IP rate limiting across KV, Cache API, and Memory stores', () => {
	it('enforces 2/24h per normalized E.164 phone and slides window after 24 hours (Memory store)', async () => {
		const store = createMemoryRateLimitStore();
		const baseMs = Date.parse('2026-12-31T15:00:00.000Z');
		let upstreamCalls = 0;

		const submit = (phone, ip, offsetMs) =>
			handleSmsDemoRequest(
				makePost({ ...VALID_BODY, phone }, { 'cf-connecting-ip': ip }),
				TEST_ENV,
				{
					rateLimitStore: store,
					now: () => new Date(baseMs + offsetMs),
					fetchImpl: makeRoutingFetch({
						onUpstream: () => {
							upstreamCalls += 1;
						},
					}),
				},
			);

		// Different formatting, same E.164 number, different IPs -> still hits phone cap on 3rd.
		assert.equal((await submit('(212) 555-0199', '198.51.100.1', 0)).status, 202);
		assert.equal((await submit('+12125550199', '198.51.100.2', 10_000)).status, 202);

		const throttled = await submit('1-212-555-0199', '198.51.100.3', 60_000);
		assert.equal(throttled.status, 429);
		assert.ok(Number(throttled.headers.get('Retry-After')) > 0);
		assert.equal(upstreamCalls, 2);
		const body = await throttled.json();
		assert.equal(body.ok, false);
		assert.match(body.error, /daily SMS demo limit/i);

		// Once oldest hit falls out of the 24h window, one more request is allowed.
		const afterWindow = await submit('2125550199', '198.51.100.4', DEFAULT_PHONE_RATE_LIMIT.windowMs + 1000);
		assert.equal(afterWindow.status, 202);
		assert.equal(upstreamCalls, 3);
	});

	it('enforces 5/1h per client IP across distinct phone numbers (KV store with hashed keys)', async () => {
		const kv = makeMockKv();
		const baseMs = Date.parse('2026-12-31T16:00:00.000Z');
		let upstreamCalls = 0;

		for (let i = 0; i < DEFAULT_IP_RATE_LIMIT.maxRequests; i += 1) {
			const res = await handleSmsDemoRequest(
				makePost(
					{ ...VALID_BODY, phone: `+1212555010${i}` },
					{ 'cf-connecting-ip': '203.0.113.77' },
				),
				{ ...TEST_ENV, SMS_DEMO_RATE_LIMIT: kv },
				{
					now: () => new Date(baseMs + i * 1000),
					fetchImpl: makeRoutingFetch({
						onUpstream: () => {
							upstreamCalls += 1;
						},
					}),
				},
			);
			assert.equal(res.status, 202);
		}

		// 6th call from same IP with a brand-new phone is throttled.
		const blocked = await handleSmsDemoRequest(
			makePost(
				{ ...VALID_BODY, phone: '+12125550198' },
				{ 'cf-connecting-ip': '203.0.113.77' },
			),
			{ ...TEST_ENV, SMS_DEMO_RATE_LIMIT: kv },
			{
				now: () => new Date(baseMs + 10_000),
				fetchImpl: makeRoutingFetch({
					onUpstream: () => {
						upstreamCalls += 1;
					},
				}),
			},
		);
		assert.equal(blocked.status, 429);
		assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
		assert.equal(upstreamCalls, 5);

		// Confirm KV keys are SHA-256 hashes (no raw IP or phone stored in keys) and TTL >= 60.
		const expectedIpKey = `rl:ip:${await sha256Hex('203.0.113.77')}`;
		assert.equal(kv.map.has(expectedIpKey), true);
		for (const put of kv.puts) {
			assert.match(put.key, /^rl:(ip|phone):[0-9a-f]{64}$/);
			assert.equal(put.key.includes('203.0.113.77'), false);
			assert.equal(put.key.includes('212555'), false);
			assert.ok(put.options.expirationTtl >= 60);
		}
	});

	it('falls back to Cloudflare Cache API when SMS_DEMO_RATE_LIMIT KV binding is unset', async () => {
		const mockCache = makeMockCache();
		const prevCaches = globalThis.caches;
		Object.defineProperty(globalThis, 'caches', {
			value: { default: mockCache },
			configurable: true,
			writable: true,
		});

		try {
			const baseMs = Date.parse('2026-12-31T17:00:00.000Z');
			let upstreamCalls = 0;

			for (let i = 0; i < 2; i += 1) {
				const res = await handleSmsDemoRequest(
					makePost(
						{ ...VALID_BODY, phone: '+12125550888' },
						{ 'cf-connecting-ip': `198.51.100.2${i}` },
					),
					TEST_ENV,
					{
						now: () => new Date(baseMs + i * 1000),
						fetchImpl: makeRoutingFetch({
							onUpstream: () => {
								upstreamCalls += 1;
							},
						}),
					},
				);
				assert.equal(res.status, 202);
			}

			const blocked = await handleSmsDemoRequest(
				makePost(
					{ ...VALID_BODY, phone: '+12125550888' },
					{ 'cf-connecting-ip': '198.51.100.29' },
				),
				TEST_ENV,
				{
					now: () => new Date(baseMs + 5000),
					fetchImpl: makeRoutingFetch({
						onUpstream: () => {
							upstreamCalls += 1;
						},
					}),
				},
			);
			assert.equal(blocked.status, 429);
			assert.equal(upstreamCalls, 2);
			assert.ok(mockCache.puts.length >= 4);
			for (const put of mockCache.puts) {
				assert.match(put.cacheControl, /^public, max-age=\d+$/);
				assert.equal(put.url.includes('2125550888'), false);
			}
		} finally {
			if (prevCaches === undefined) {
				delete globalThis.caches;
			} else {
				Object.defineProperty(globalThis, 'caches', {
					value: prevCaches,
					configurable: true,
					writable: true,
				});
			}
		}
	});

	it('falls through to memory fallback if KV throws at runtime', async () => {
		const brokenKv = {
			async get() {
				throw new Error('KV unavailable');
			},
			async put() {
				throw new Error('KV unavailable');
			},
		};
		const store = resolveRateLimitStore({ SMS_DEMO_RATE_LIMIT: brokenKv });
		const phoneE164 = '+19175550123';
		const clientIp = '192.0.2.200';
		const nowMs = Date.now();

		const check = await checkRateLimits({ phoneE164, clientIp, store, nowMs });
		assert.equal(check.allowed, true);
		await recordRateLimitHits({ ...check, store, nowMs });
	});
});

describe('Cloudflare Pages _middleware.js runtime Turnstile site-key injection', () => {
	function makeFakeHtmlRewriter() {
		return class FakeHTMLRewriter {
			constructor() {
				this.handlers = [];
			}
			on(selector, handler) {
				this.handlers.push({ selector, handler });
				return this;
			}
			transform(response) {
				const self = this;
				return response.text().then((html) => {
					const updated = html.replace(
						/(<[^>]*\bdata-turnstile-widget\b[^>]*>)/gi,
						(tag) => {
							let nextTag = tag;
							for (const { handler } of self.handlers) {
								handler.element({
									setAttribute(name, value) {
										const attrRe = new RegExp(`\\s${name}(?:="[^"]*")?`, 'i');
										if (attrRe.test(nextTag)) {
											nextTag = nextTag.replace(attrRe, ` ${name}="${value}"`);
										} else {
											nextTag = nextTag.replace(/>$/, ` ${name}="${value}">`);
										}
									},
								});
							}
							return nextTag;
						},
					);
					return new Response(updated, {
						status: response.status,
						headers: response.headers,
					});
				});
			}
		};
	}

	it('injects TURNSTILE_SITE_KEY into /sms-demo and /speed-to-lead HTML GET responses', async () => {
		for (const path of ['/sms-demo', '/sms-demo/', '/speed-to-lead', '/speed-to-lead/']) {
			const res = await handleTurnstileSiteKeyMiddleware(
				{
					request: new Request(`https://trusslabs.org${path}`, { method: 'GET' }),
					env: {
						TURNSTILE_SITE_KEY: '0x4AAAAAA_PROD_KEY',
						PUBLIC_TURNSTILE_SITE_KEY: '0x4AAAAAA_FALLBACK_KEY',
					},
					next: async () =>
						new Response(
							'<div id="turnstile-widget" data-turnstile-widget data-turnstile-site-key=""></div>',
							{ status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
						),
				},
				{ HTMLRewriterImpl: makeFakeHtmlRewriter() },
			);
			const html = await res.text();
			assert.ok(html.includes('data-turnstile-site-key="0x4AAAAAA_PROD_KEY"'), `Failed on ${path}`);
		}
	});

	it('passes through non-GET, other routes, missing key, non-200, and non-HTML untouched', async () => {
		const untouchedHtml = '<div data-turnstile-widget data-turnstile-site-key=""></div>';
		const cases = [
			{
				req: new Request('https://trusslabs.org/sms-demo', { method: 'POST' }),
				env: { TURNSTILE_SITE_KEY: 'key' },
				res: new Response(untouchedHtml, { status: 200, headers: { 'Content-Type': 'text/html' } }),
			},
			{
				req: new Request('https://trusslabs.org/privacy', { method: 'GET' }),
				env: { TURNSTILE_SITE_KEY: 'key' },
				res: new Response(untouchedHtml, { status: 200, headers: { 'Content-Type': 'text/html' } }),
			},
			{
				req: new Request('https://trusslabs.org/sms-demo', { method: 'GET' }),
				env: {},
				res: new Response(untouchedHtml, { status: 200, headers: { 'Content-Type': 'text/html' } }),
			},
			{
				req: new Request('https://trusslabs.org/sms-demo', { method: 'GET' }),
				env: { TURNSTILE_SITE_KEY: 'key' },
				res: new Response(untouchedHtml, { status: 404, headers: { 'Content-Type': 'text/html' } }),
			},
			{
				req: new Request('https://trusslabs.org/sms-demo', { method: 'GET' }),
				env: { TURNSTILE_SITE_KEY: 'key' },
				res: new Response(untouchedHtml, { status: 200, headers: { 'Content-Type': 'application/json' } }),
			},
		];

		for (const c of cases) {
			const out = await handleTurnstileSiteKeyMiddleware(
				{ request: c.req, env: c.env, next: async () => c.res },
				{ HTMLRewriterImpl: makeFakeHtmlRewriter() },
			);
			assert.equal(await out.text(), untouchedHtml);
		}
	});
});

describe('turnstile-client helper and built HTML integration', () => {
	it('handles local dev fallback vs non-local missing-key blocking', () => {
		assert.equal(isLocalHostname('localhost'), true);
		assert.equal(isLocalHostname('127.0.0.1'), true);
		assert.equal(isLocalHostname('[::1]'), true);
		assert.equal(isLocalHostname('trusslabs.org'), false);

		const makeEl = (attrs = {}) => ({
			hidden: true,
			textContent: '',
			getAttribute: (name) => attrs[name] ?? '',
		});

		const localNotice = makeEl();
		const localErr = makeEl();
		const localCtrl = initTurnstileWidget({
			widgetEl: makeEl({ 'data-turnstile-site-key': '' }),
			noticeEl: localNotice,
			errorEl: localErr,
			win: { location: { hostname: 'localhost' } },
			doc: { querySelector: () => null },
		});
		assert.equal(localNotice.hidden, false);
		assert.equal(localErr.hidden, true);
		assert.deepEqual(localCtrl.validateBeforeSubmit(), { ok: true, token: '' });

		const prodNotice = makeEl();
		const prodErr = makeEl();
		const prodCtrl = initTurnstileWidget({
			widgetEl: makeEl({ 'data-turnstile-site-key': '' }),
			noticeEl: prodNotice,
			errorEl: prodErr,
			win: { location: { hostname: 'trusslabs.org' } },
			doc: { querySelector: () => null },
		});
		assert.equal(prodNotice.hidden, true);
		assert.equal(prodErr.hidden, false);
		assert.equal(
			prodErr.textContent,
			'The live SMS demo is temporarily paused. Email contact@trusslabs.org to request a walkthrough.',
		);
		assert.equal(prodErr.textContent.includes('Security verification is not configured'), false);
		const submitResult = prodCtrl.validateBeforeSubmit();
		assert.equal(submitResult.ok, false);
		assert.equal(
			submitResult.error,
			'The live SMS demo is temporarily paused. Email contact@trusslabs.org to request a walkthrough.',
		);
		assert.equal(submitResult.error.includes('Security verification is not configured'), false);
	});

	it('renders public Turnstile containers on both built /sms-demo and /speed-to-lead pages', () => {
		for (const rel of ['sms-demo/index.html', 'speed-to-lead/index.html']) {
			const full = join(DIST_DIR, rel);
			assert.equal(existsSync(full), true, `Missing built page: ${rel}`);
			const html = readFileSync(full, 'utf8');
			assert.match(html, /id="turnstile-widget"/);
			assert.match(html, /\bdata-turnstile-widget\b/);
			assert.match(html, /\bdata-turnstile-site-key(?:="[^"]*")?(?=[\s>])/);
			assert.match(html, /id="turnstile-notice"/);
			assert.match(html, /id="error-turnstile"/);
			assert.equal(/type="password"/i.test(html), false, `${rel} must remain publicly accessible`);

			const scriptSources = [html];
			for (const match of html.matchAll(/<script\b[^>]*\bsrc="(\/[^"]+)"/gi)) {
				const scriptPath = join(DIST_DIR, match[1].slice(1));
				assert.equal(existsSync(scriptPath), true, `Missing built script: ${match[1]}`);
				scriptSources.push(readFileSync(scriptPath, 'utf8'));
			}
			const combined = scriptSources.join('\n');
			assert.equal(
				combined.includes('The live SMS demo is temporarily paused. Email contact@trusslabs.org to request a walkthrough.'),
				true,
				`${rel} must include the calmer paused fallback message`,
			);
			assert.equal(
				combined.includes('Security verification is not configured'),
				false,
				`${rel} must not contain old unconfigured Turnstile copy`,
			);
			assert.equal(
				combined.includes('SMS demo service is not configured yet'),
				false,
				`${rel} must not contain old unconfigured SMS demo copy`,
			);
		}

		const stlHtml = readFileSync(join(DIST_DIR, 'speed-to-lead', 'index.html'), 'utf8');
		const consentIdx = stlHtml.indexOf('stl-consent-box');
		const turnstileIdx = stlHtml.indexOf('id="turnstile-container"');
		const quietIdx = stlHtml.indexOf('id="quiet-hours-notice"');
		assert.ok(consentIdx !== -1 && turnstileIdx !== -1 && quietIdx !== -1);
		assert.ok(consentIdx < turnstileIdx && turnstileIdx < quietIdx);
	});
});
