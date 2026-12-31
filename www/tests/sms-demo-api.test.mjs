import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preview as astroPreview } from 'astro';
import {
	buildSpeedToLeadPayload,
	computeLeadSignature,
	CONSENT_SOURCE,
	DEFAULT_CONSENT_REF,
	handleSmsDemoRequest,
	normalizePhoneToE164,
	readSpeedToLeadConfig,
	validateSmsDemoSubmission,
} from '../src/lib/sms-lead.mjs';
import {
	createMemoryRateLimitStore,
	TURNSTILE_VERIFY_URL,
} from '../src/lib/sms-demo-protection.mjs';
import { onRequest, onRequestPost } from '../functions/api/sms-demo.js';

const TEST_ENV = {
	SPEED_TO_LEAD_BASE_URL: 'https://leads.example.test///',
	SPEED_TO_LEAD_TENANT_ID: 'tenant truss/01',
	SPEED_TO_LEAD_WEBHOOK_SECRET: 'super-secret-hmac-key-987654321',
	TURNSTILE_SECRET_KEY: 'super-secret-turnstile-key-123456',
};

const VALID_SUBMISSION = {
	fullName: 'Jane Doe',
	phone: '(212) 555-0199',
	email: 'jane@example.com',
	listingAddress: '123 Bedford Ave, Brooklyn, NY 11211',
	notes: 'Looking for a live walkthrough tomorrow afternoon.',
	smsConsent: true,
	idempotencyKey: 'idem-abc-123',
	turnstileToken: 'valid-turnstile-token-abc',
	consentRef: 'https://trusslabs.org/sms-demo#tcpa-sms-opt-in-v1',
};

function makeFetchWithTurnstile(upstreamHandler, turnstileHandler) {
	return async (url, init) => {
		if (String(url) === TURNSTILE_VERIFY_URL) {
			if (turnstileHandler) return turnstileHandler(url, init);
			return new Response(
				JSON.stringify({ success: true, hostname: 'trusslabs.org' }),
				{ status: 200, headers: { 'Content-Type': 'application/json' } },
			);
		}
		return upstreamHandler(url, init);
	};
}

function makePostRequest(body, headers = {}) {
	return new Request('https://trusslabs.org/api/sms-demo', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...headers,
		},
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
}

function assertNoSecretLeak(text, env = TEST_ENV) {
	assert.equal(
		text.includes(env.SPEED_TO_LEAD_WEBHOOK_SECRET),
		false,
		'Response leaked webhook secret',
	);
	assert.equal(
		text.includes(env.TURNSTILE_SECRET_KEY),
		false,
		'Response leaked Turnstile secret',
	);
	assert.equal(
		text.includes('leads.example.test'),
		false,
		'Response leaked upstream base URL',
	);
	assert.equal(
		text.includes(env.SPEED_TO_LEAD_TENANT_ID),
		false,
		'Response leaked tenant ID',
	);
	assert.equal(
		text.includes(encodeURIComponent(env.SPEED_TO_LEAD_TENANT_ID)),
		false,
		'Response leaked encoded tenant ID',
	);
}

describe('normalizePhoneToE164', () => {
	it('normalizes 10-digit and 11-digit US phone numbers', () => {
		assert.equal(normalizePhoneToE164('2125550199'), '+12125550199');
		assert.equal(normalizePhoneToE164('(212) 555-0199'), '+12125550199');
		assert.equal(normalizePhoneToE164('212.555.0199'), '+12125550199');
		assert.equal(normalizePhoneToE164('1-212-555-0199'), '+12125550199');
		assert.equal(normalizePhoneToE164('12125550199'), '+12125550199');
		assert.equal(normalizePhoneToE164('+1 (212) 555-0199'), '+12125550199');
	});

	it('normalizes valid international E.164 phone numbers', () => {
		assert.equal(normalizePhoneToE164('+44 20 7946 0958'), '+442079460958');
		assert.equal(normalizePhoneToE164('+90 (532) 123-4567'), '+905321234567');
		assert.equal(normalizePhoneToE164('+61 2 9374 4000'), '+61293744000');
		assert.equal(normalizePhoneToE164('+1234567'), '+1234567');
	});

	it('rejects malformed or out-of-range inputs', () => {
		for (
			const bad of [
				'',
				'   ',
				null,
				undefined,
				1234567890,
				'555-1234',
				'21255501990', // 11 digits not starting with 1
				'+0123456789', // leading zero after +
				'+12345', // too short
				'+1234567890123456', // 16 digits (too long)
				'212+555+0199', // + not at index 0
				'212-555-CALL', // letters
				'(212) 555-0199 ext 42',
			]
		) {
			assert.equal(
				normalizePhoneToE164(bad),
				null,
				`Expected null for input: ${String(bad)}`,
			);
		}
	});
});

describe('computeLeadSignature', () => {
	it('matches Node crypto HMAC-SHA256 hex digest including UTF-8 payloads', async () => {
		const rawBody = JSON.stringify({
			first_name: 'Çağrı',
			listing_context: { notes: 'Café apartment — 2BR 🏠' },
		});
		const secret = 's3crêt-🔑-webhook-key';

		const expected = createHmac('sha256', secret).update(rawBody, 'utf8')
			.digest('hex');
		const actual = await computeLeadSignature(rawBody, secret);

		assert.equal(actual, expected);
		assert.match(actual, /^[0-9a-f]{64}$/);
	});
});

describe('validateSmsDemoSubmission', () => {
	it('accepts a valid submission and preserves optional fields', () => {
		const result = validateSmsDemoSubmission(VALID_SUBMISSION);
		assert.equal(result.ok, true);
		assert.deepEqual(result.data, {
			fullName: 'Jane Doe',
			phoneE164: '+12125550199',
			email: 'jane@example.com',
			smsConsent: true,
			listingAddress: '123 Bedford Ave, Brooklyn, NY 11211',
			notes: 'Looking for a live walkthrough tomorrow afternoon.',
			idempotencyKey: 'idem-abc-123',
			consentRef: 'https://trusslabs.org/sms-demo#tcpa-sms-opt-in-v1',
		});
	});

	it('falls back to DEFAULT_CONSENT_REF when consentRef is invalid or omitted', () => {
		const omitted = validateSmsDemoSubmission({
			...VALID_SUBMISSION,
			consentRef: undefined,
		});
		assert.equal(omitted.ok, true);
		assert.equal(omitted.data.consentRef, DEFAULT_CONSENT_REF);

		const badScheme = validateSmsDemoSubmission({
			...VALID_SUBMISSION,
			consentRef: 'javascript:alert(1)',
		});
		assert.equal(badScheme.ok, true);
		assert.equal(badScheme.data.consentRef, DEFAULT_CONSENT_REF);

		const relPath = validateSmsDemoSubmission({
			...VALID_SUBMISSION,
			consentRef: '/sms-demo#tcpa-sms-opt-in-v1',
		});
		assert.equal(relPath.ok, true);
		assert.equal(relPath.data.consentRef, '/sms-demo#tcpa-sms-opt-in-v1');
	});

	it('strictly requires smsConsent === true', () => {
		for (const badConsent of [false, 'true', 'yes', 1, null, undefined, {}]) {
			const result = validateSmsDemoSubmission({
				...VALID_SUBMISSION,
				smsConsent: badConsent,
			});
			assert.equal(
				result.ok,
				false,
				`Expected failure for smsConsent=${JSON.stringify(badConsent)}`,
			);
			assert.ok(result.fieldErrors.smsConsent);
		}
	});

	it('returns fieldErrors for missing/invalid required fields', () => {
		const result = validateSmsDemoSubmission({
			fullName: '   ',
			phone: 'abc',
			email: 'not-an-email',
			smsConsent: false,
		});
		assert.equal(result.ok, false);
		assert.ok(result.fieldErrors.fullName);
		assert.ok(result.fieldErrors.phone);
		assert.ok(result.fieldErrors.email);
		assert.ok(result.fieldErrors.smsConsent);
	});
});

describe('buildSpeedToLeadPayload', () => {
	it('builds LeadIngestSchema payload with optional listing address omitted when blank', () => {
		const fixedDate = new Date('2026-12-30T19:00:00.000Z');
		const payload = buildSpeedToLeadPayload(
			{
				fullName: 'Alice Marie Smith',
				phoneE164: '+12125550100',
				email: 'alice@example.com',
				listingAddress: '',
				notes: '',
				idempotencyKey: '',
				consentRef: DEFAULT_CONSENT_REF,
			},
			{ now: () => fixedDate, uuid: () => 'uuid-generated-1' },
		);

		assert.deepEqual(payload, {
			idempotency_key: 'uuid-generated-1',
			phone_e164: '+12125550100',
			first_name: 'Alice',
			source: 'inbound',
			listing_context: {
				full_name: 'Alice Marie Smith',
				email: 'alice@example.com',
			},
			consent_source: CONSENT_SOURCE,
			consent_at: '2026-12-30T19:00:00.000Z',
			consent_ref: DEFAULT_CONSENT_REF,
		});
		assert.equal('address' in payload.listing_context, false);
		assert.equal('notes' in payload.listing_context, false);
	});
});

describe('readSpeedToLeadConfig', () => {
	it('strips trailing slashes and validates all three env vars', () => {
		const result = readSpeedToLeadConfig(TEST_ENV);
		assert.equal(result.ok, true);
		assert.equal(result.config.baseUrl, 'https://leads.example.test');
		assert.equal(result.config.tenantId, 'tenant truss/01');
		assert.equal(
			result.config.webhookSecret,
			TEST_ENV.SPEED_TO_LEAD_WEBHOOK_SECRET,
		);
	});

	it('rejects missing env vars or invalid base URL protocol', () => {
		const missing = readSpeedToLeadConfig({});
		assert.equal(missing.ok, false);
		assert.deepEqual(missing.missing, [
			'SPEED_TO_LEAD_BASE_URL',
			'SPEED_TO_LEAD_TENANT_ID',
			'SPEED_TO_LEAD_WEBHOOK_SECRET',
		]);

		const badProto = readSpeedToLeadConfig({
			...TEST_ENV,
			SPEED_TO_LEAD_BASE_URL: 'ftp://leads.example.test',
		});
		assert.equal(badProto.ok, false);
		assert.deepEqual(badProto.missing, ['SPEED_TO_LEAD_BASE_URL']);
	});
});

describe('handleSmsDemoRequest', () => {
	it('returns 405 with Allow: POST for non-POST methods', async () => {
		for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
			const res = await handleSmsDemoRequest(
				new Request('https://trusslabs.org/api/sms-demo', { method }),
				TEST_ENV,
			);
			assert.equal(res.status, 405);
			assert.equal(res.headers.get('Allow'), 'POST');
			assert.equal(res.headers.get('Cache-Control'), 'no-store');
			const body = await res.json();
			assert.equal(body.ok, false);
		}
	});

	it('returns 400 on invalid JSON without calling upstream', async () => {
		let calls = 0;
		const res = await handleSmsDemoRequest(
			makePostRequest('{bad json'),
			TEST_ENV,
			{
				fetchImpl: async () => {
					calls += 1;
					throw new Error('should not be called');
				},
			},
		);
		assert.equal(res.status, 400);
		assert.equal(calls, 0);
	});

	it('validates submission and consent BEFORE checking env config (400 even when env is empty)', async () => {
		let calls = 0;
		const res = await handleSmsDemoRequest(
			makePostRequest({ ...VALID_SUBMISSION, smsConsent: false }),
			{},
			{
				fetchImpl: async () => {
					calls += 1;
					throw new Error('should not be called');
				},
			},
		);
		assert.equal(res.status, 400);
		assert.equal(calls, 0);
		const body = await res.json();
		assert.equal(body.ok, false);
		assert.ok(body.fieldErrors.smsConsent);
	});

	it('returns 503 when env config is missing without leaking anything', async () => {
		const res = await handleSmsDemoRequest(
			makePostRequest(VALID_SUBMISSION),
			{},
		);
		assert.equal(res.status, 503);
		const text = await res.text();
		const body = JSON.parse(text);
		assert.equal(body.ok, false);
		assert.equal(
			body.error,
			'The live SMS demo is temporarily paused. Email contact@trusslabs.org to request a walkthrough.',
		);
		assert.equal(body.error.includes('Security verification is not configured'), false);
		assert.equal(body.error.includes('SMS demo service is not configured yet'), false);
		assertNoSecretLeak(text);
	});

	it('forwards signed LeadIngestSchema payload and maps 202 Accepted response', async () => {
		const fixedNow = new Date('2026-12-30T19:15:30.000Z');
		let capturedUrl = '';
		let capturedInit = null;

		const res = await handleSmsDemoRequest(
			makePostRequest(VALID_SUBMISSION),
			TEST_ENV,
			{
				now: () => fixedNow,
				uuid: () => 'unused-uuid',
				rateLimitStore: createMemoryRateLimitStore(),
				fetchImpl: makeFetchWithTurnstile(async (url, init) => {
					capturedUrl = String(url);
					capturedInit = init;
					return new Response(
						JSON.stringify({
							ok: true,
							replayed: false,
							lead_id: 'lead_123',
							job_id: 'job_456',
						}),
						{ status: 202, headers: { 'Content-Type': 'application/json' } },
					);
				}),
			},
		);

		assert.equal(res.status, 202);
		assert.equal(res.headers.get('Cache-Control'), 'no-store');
		assert.equal(
			capturedUrl,
			`https://leads.example.test/webhooks/leads/${
				encodeURIComponent(TEST_ENV.SPEED_TO_LEAD_TENANT_ID)
			}`,
		);
		assert.equal(capturedInit.method, 'POST');
		assert.equal(capturedInit.headers['Content-Type'], 'application/json');

		const expectedSig = 'sha256=' +
			createHmac('sha256', TEST_ENV.SPEED_TO_LEAD_WEBHOOK_SECRET)
				.update(capturedInit.body, 'utf8')
				.digest('hex');
		assert.equal(capturedInit.headers['x-lead-signature'], expectedSig);

		const sentPayload = JSON.parse(capturedInit.body);
		assert.deepEqual(sentPayload, {
			idempotency_key: 'idem-abc-123',
			phone_e164: '+12125550199',
			first_name: 'Jane',
			source: 'inbound',
			listing_context: {
				full_name: 'Jane Doe',
				email: 'jane@example.com',
				address: '123 Bedford Ave, Brooklyn, NY 11211',
				notes: 'Looking for a live walkthrough tomorrow afternoon.',
			},
			consent_source: 'trusslabs_sms_form',
			consent_at: '2026-12-30T19:15:30.000Z',
			consent_ref: 'https://trusslabs.org/sms-demo#tcpa-sms-opt-in-v1',
		});

		const text = await res.text();
		assertNoSecretLeak(text);
		const body = JSON.parse(text);
		assert.deepEqual(body, {
			ok: true,
			replayed: false,
			leadId: 'lead_123',
			jobId: 'job_456',
			phoneE164: '+12125550199',
			consentAt: '2026-12-30T19:15:30.000Z',
			message: 'Check your phone — we just texted you!',
		});
	});

	it('maps 200 OK idempotent replay responses cleanly', async () => {
		const res = await handleSmsDemoRequest(
			makePostRequest(VALID_SUBMISSION),
			TEST_ENV,
			{
				rateLimitStore: createMemoryRateLimitStore(),
				fetchImpl: makeFetchWithTurnstile(async () =>
					new Response(
						JSON.stringify({
							ok: true,
							replayed: true,
							lead_id: 'lead_123',
							job_id: 'job_456',
						}),
						{ status: 200, headers: { 'Content-Type': 'application/json' } },
					)
				),
			},
		);

		assert.equal(res.status, 200);
		const body = await res.json();
		assert.equal(body.ok, true);
		assert.equal(body.replayed, true);
		assert.equal(body.leadId, 'lead_123');
		assert.match(body.message, /already received/i);
	});

	it('maps upstream 400 to 400 without leaking upstream details', async () => {
		const res = await handleSmsDemoRequest(
			makePostRequest(VALID_SUBMISSION),
			TEST_ENV,
			{
				rateLimitStore: createMemoryRateLimitStore(),
				fetchImpl: makeFetchWithTurnstile(async () =>
					new Response(
						JSON.stringify({
							error:
								`Bad payload for ${TEST_ENV.SPEED_TO_LEAD_TENANT_ID} using ${TEST_ENV.SPEED_TO_LEAD_WEBHOOK_SECRET}`,
						}),
						{ status: 400 },
					)
				),
			},
		);
		assert.equal(res.status, 400);
		const text = await res.text();
		assertNoSecretLeak(text);
		assert.equal(JSON.parse(text).ok, false);
	});

	it('maps upstream 401/403/404/500 and invalid JSON to 502 without leaking internals', async () => {
		for (const status of [401, 403, 404, 500, 503]) {
			const res = await handleSmsDemoRequest(
				makePostRequest(VALID_SUBMISSION),
				TEST_ENV,
				{
					rateLimitStore: createMemoryRateLimitStore(),
					fetchImpl: makeFetchWithTurnstile(async () =>
						new Response(
							`upstream error ${status} ${TEST_ENV.SPEED_TO_LEAD_WEBHOOK_SECRET} https://leads.example.test ${TEST_ENV.SPEED_TO_LEAD_TENANT_ID}`,
							{ status },
						)
					),
				},
			);
			assert.equal(res.status, 502, `Expected 502 for upstream ${status}`);
			const text = await res.text();
			assertNoSecretLeak(text);
			assert.equal(JSON.parse(text).ok, false);
		}

		const badUpstreamBody = await handleSmsDemoRequest(
			makePostRequest(VALID_SUBMISSION),
			TEST_ENV,
			{
				rateLimitStore: createMemoryRateLimitStore(),
				fetchImpl: makeFetchWithTurnstile(
					async () => new Response('not json', { status: 202 }),
				),
			},
		);
		assert.equal(badUpstreamBody.status, 502);
		assertNoSecretLeak(await badUpstreamBody.text());
	});

	it('maps network failures to 502 and timeouts to 504 without leaking internals', async () => {
		const networkRes = await handleSmsDemoRequest(
			makePostRequest(VALID_SUBMISSION),
			TEST_ENV,
			{
				rateLimitStore: createMemoryRateLimitStore(),
				fetchImpl: makeFetchWithTurnstile(async () => {
					throw new Error(
						`ECONNREFUSED https://leads.example.test secret=${TEST_ENV.SPEED_TO_LEAD_WEBHOOK_SECRET}`,
					);
				}),
			},
		);
		assert.equal(networkRes.status, 502);
		assertNoSecretLeak(await networkRes.text());

		const timeoutRes = await handleSmsDemoRequest(
			makePostRequest(VALID_SUBMISSION),
			TEST_ENV,
			{
				timeoutMs: 15,
				rateLimitStore: createMemoryRateLimitStore(),
				fetchImpl: makeFetchWithTurnstile(async (_url, init) =>
					new Promise((_, reject) => {
						init.signal.addEventListener('abort', () => {
							const err = new Error('aborted');
							err.name = 'AbortError';
							reject(err);
						});
					})
				),
			},
		);
		assert.equal(timeoutRes.status, 504);
		assertNoSecretLeak(await timeoutRes.text());
	});
});

describe('Cloudflare Pages Function (www/functions/api/sms-demo.js)', () => {
	it('delegates POST via onRequestPost and returns 405 for GET via onRequest', async () => {
		const getRes = await onRequest({
			request: new Request('https://trusslabs.org/api/sms-demo', {
				method: 'GET',
			}),
			env: TEST_ENV,
		});
		assert.equal(getRes.status, 405);
		assert.equal(getRes.headers.get('Allow'), 'POST');

		const invalidPostRes = await onRequestPost({
			request: makePostRequest({ ...VALID_SUBMISSION, smsConsent: false }),
			env: TEST_ENV,
		});
		assert.equal(invalidPostRes.status, 400);
		const body = await invalidPostRes.json();
		assert.equal(body.ok, false);
		assert.ok(body.fieldErrors.smsConsent);
	});
});

describe('Astro preview server /api/sms-demo middleware', () => {
	it('serves static /sms-demo and handles 405, 413, 400, and signed 202 on /api/sms-demo', async () => {
		const wwwDir = join(dirname(fileURLToPath(import.meta.url)), '..');
		const secret = 'preview-test-secret';
		const tenantId = 'truss-preview';
		const turnstileSecret = 'preview-turnstile-secret';
		/** @type {{ url?: string; method?: string; sig?: string | string[]; raw: string } | null} */
		let received = null;
		let turnstileVerified = false;

		const mockUpstream = http.createServer((req, res) => {
			const chunks = [];
			req.on('data', (chunk) => chunks.push(chunk));
			req.on('end', () => {
				if (req.url === '/turnstile/siteverify') {
					const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
					turnstileVerified = payload.secret === turnstileSecret &&
						payload.response === VALID_SUBMISSION.turnstileToken;
					res.writeHead(200, { 'Content-Type': 'application/json' });
					res.end(
						JSON.stringify({
							success: turnstileVerified,
							hostname: '127.0.0.1',
						}),
					);
					return;
				}
				received = {
					url: req.url,
					method: req.method,
					sig: req.headers['x-lead-signature'],
					raw: Buffer.concat(chunks).toString('utf8'),
				};
				res.writeHead(202, { 'Content-Type': 'application/json' });
				res.end(
					JSON.stringify({
						ok: true,
						replayed: false,
						lead_id: 'prev_lead',
						job_id: 'prev_job',
					}),
				);
			});
		});

		await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
		const upAddr = mockUpstream.address();
		assert.ok(upAddr && typeof upAddr === 'object');

		const prevBase = process.env.SPEED_TO_LEAD_BASE_URL;
		const prevTenant = process.env.SPEED_TO_LEAD_TENANT_ID;
		const prevSecret = process.env.SPEED_TO_LEAD_WEBHOOK_SECRET;
		const prevTurnstileSecret = process.env.TURNSTILE_SECRET_KEY;
		const prevTurnstileVerifyUrl = process.env.SMS_DEMO_TEST_TURNSTILE_VERIFY_URL;
		process.env.SPEED_TO_LEAD_BASE_URL = `http://127.0.0.1:${upAddr.port}`;
		process.env.SPEED_TO_LEAD_TENANT_ID = tenantId;
		process.env.SPEED_TO_LEAD_WEBHOOK_SECRET = secret;
		process.env.TURNSTILE_SECRET_KEY = turnstileSecret;
		process.env.SMS_DEMO_TEST_TURNSTILE_VERIFY_URL =
			`http://127.0.0.1:${upAddr.port}/turnstile/siteverify`;

		const previewSrv = await astroPreview({
			root: wwwDir,
			logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0 },
		});

		try {
			const addr = previewSrv.server.address();
			assert.ok(addr && typeof addr === 'object');
			const base = `http://127.0.0.1:${addr.port}`;

			const pageRes = await fetch(`${base}/sms-demo`);
			assert.equal(pageRes.status, 200);
			assert.match(await pageRes.text(), /id="sms-demo-form"/);

			const getRes = await fetch(`${base}/api/sms-demo`);
			assert.equal(getRes.status, 405);
			assert.equal(getRes.headers.get('allow'), 'POST');

			const bigRes = await fetch(`${base}/api/sms-demo`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ pad: 'x'.repeat(20_000) }),
			});
			assert.equal(bigRes.status, 413);

			const badRes = await fetch(`${base}/api/sms-demo`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ...VALID_SUBMISSION, smsConsent: false }),
			});
			assert.equal(badRes.status, 400);
			assert.equal(received, null);

			const okRes = await fetch(`${base}/api/sms-demo`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(VALID_SUBMISSION),
			});
			assert.equal(okRes.status, 202);
			const okBody = await okRes.json();
			assert.equal(okBody.ok, true);
			assert.equal(okBody.leadId, 'prev_lead');

			assert.equal(turnstileVerified, true);
			assert.ok(received);
			assert.equal(received.url, `/webhooks/leads/${tenantId}`);
			const expectedSig = 'sha256=' +
				createHmac('sha256', secret).update(received.raw, 'utf8').digest('hex');
			assert.equal(received.sig, expectedSig);
		} finally {
			await previewSrv.stop();
			await new Promise((resolve) => mockUpstream.close(resolve));
			if (prevBase === undefined) delete process.env.SPEED_TO_LEAD_BASE_URL;
			else process.env.SPEED_TO_LEAD_BASE_URL = prevBase;
			if (prevTenant === undefined) delete process.env.SPEED_TO_LEAD_TENANT_ID;
			else process.env.SPEED_TO_LEAD_TENANT_ID = prevTenant;
			if (prevSecret === undefined) {
				delete process.env.SPEED_TO_LEAD_WEBHOOK_SECRET;
			} else process.env.SPEED_TO_LEAD_WEBHOOK_SECRET = prevSecret;
			if (prevTurnstileSecret === undefined) {
				delete process.env.TURNSTILE_SECRET_KEY;
			} else process.env.TURNSTILE_SECRET_KEY = prevTurnstileSecret;
			if (prevTurnstileVerifyUrl === undefined) {
				delete process.env.SMS_DEMO_TEST_TURNSTILE_VERIFY_URL;
			} else {
				process.env.SMS_DEMO_TEST_TURNSTILE_VERIFY_URL = prevTurnstileVerifyUrl;
			}
		}
	});
});
