/**
 * Web-standard server-side handler for `/api/sms-demo`.
 *
 * Shared between the Cloudflare Pages Function (`www/functions/api/sms-demo.js`)
 * and the local Astro dev/preview Vite middleware (`www/astro.config.mjs`).
 *
 * Uses only Web Platform APIs (`crypto.subtle`, `crypto.randomUUID`, `Request`,
 * `Response`, `fetch`, `URL`, `TextEncoder`) so it runs identically on Cloudflare
 * Workers (without `nodejs_compat`) and Node.js.
 */

import {
	checkRateLimits,
	DEFAULT_IP_RATE_LIMIT,
	DEFAULT_PHONE_RATE_LIMIT,
	extractClientIp,
	extractTurnstileToken,
	readTurnstileConfig,
	recordRateLimitHits,
	resolveRateLimitStore,
	TURNSTILE_VERIFY_URL,
	verifyTurnstileToken,
} from './sms-demo-protection.mjs';

export const DEFAULT_CONSENT_REF = 'https://trusslabs.org/sms-demo#tcpa-sms-opt-in-v1';
export const CONSENT_SOURCE = 'trusslabs_sms_form';
export const DEFAULT_TIMEOUT_MS = 10_000;

const E164_RE = /^\+[1-9]\d{6,14}$/;
const ALLOWED_PHONE_CHARS_RE = /^[+\d\s().-]+$/;
const STRIP_PHONE_SEP_RE = /[\s().-]/g;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MAX_FULL_NAME_LENGTH = 120;
const MAX_FIRST_NAME_LENGTH = 120;
const MAX_EMAIL_LENGTH = 254;
const MAX_LISTING_ADDRESS_LENGTH = 255;
const MAX_NOTES_LENGTH = 1000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
const MAX_CONSENT_REF_LENGTH = 500;

/**
 * Normalize US (10-digit, 11-digit starting with 1) or international E.164 phone
 * numbers to strict E.164 (`^\+[1-9]\d{6,14}$`). Returns `null` when invalid.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizePhoneToE164(raw) {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed || !ALLOWED_PHONE_CHARS_RE.test(trimmed)) return null;
	if (trimmed.indexOf('+', 1) !== -1) return null;

	const compact = trimmed.replace(STRIP_PHONE_SEP_RE, '');
	if (compact.startsWith('+')) {
		return E164_RE.test(compact) ? compact : null;
	}
	if (/^\d{10}$/.test(compact)) {
		return `+1${compact}`;
	}
	if (/^1\d{10}$/.test(compact)) {
		return `+${compact}`;
	}
	return null;
}

/**
 * Compute lowercase 64-char hex HMAC-SHA256 signature of UTF-8 `rawBody` using
 * UTF-8 `secret` via Web Crypto (`crypto.subtle`).
 *
 * @param {string} rawBody
 * @param {string} secret
 * @returns {Promise<string>}
 */
export async function computeLeadSignature(rawBody, secret) {
	const encoder = new TextEncoder();
	const key = await globalThis.crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	const signature = await globalThis.crypto.subtle.sign(
		'HMAC',
		key,
		encoder.encode(rawBody),
	);
	const bytes = new Uint8Array(signature);
	let hex = '';
	for (let i = 0; i < bytes.length; i += 1) {
		hex += bytes[i].toString(16).padStart(2, '0');
	}
	return hex;
}

/**
 * @param {unknown} raw
 * @param {string} fallback
 * @returns {string}
 */
function sanitizeConsentRef(raw, fallback) {
	if (typeof raw !== 'string') return fallback;
	const trimmed = raw.trim();
	if (!trimmed) return fallback;

	if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
		return trimmed.slice(0, MAX_CONSENT_REF_LENGTH);
	}

	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
			return trimmed.slice(0, MAX_CONSENT_REF_LENGTH);
		}
	} catch {
		return fallback;
	}
	return fallback;
}

/**
 * Validate and normalize an incoming `/api/sms-demo` JSON submission.
 *
 * @param {unknown} body
 * @param {{ fallbackConsentRef?: string }} [options]
 * @returns {
 *   | {
 *       ok: true;
 *       data: {
 *         fullName: string;
 *         phoneE164: string;
 *         email: string;
 *         smsConsent: true;
 *         listingAddress: string;
 *         notes: string;
 *         idempotencyKey: string;
 *         consentRef: string;
 *       };
 *     }
 *   | { ok: false; error: string; fieldErrors: Record<string, string> }
 * }
 */
export function validateSmsDemoSubmission(
	body,
	{ fallbackConsentRef = DEFAULT_CONSENT_REF } = {},
) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return {
			ok: false,
			error: 'Request body must be a JSON object.',
			fieldErrors: {},
		};
	}

	const input = /** @type {Record<string, unknown>} */ (body);
	/** @type {Record<string, string>} */
	const fieldErrors = {};

	const fullName = typeof input.fullName === 'string' ? input.fullName.trim() : '';
	if (!fullName) {
		fieldErrors.fullName = 'Please enter your full name.';
	} else if (fullName.length > MAX_FULL_NAME_LENGTH) {
		fieldErrors.fullName = `Full name must be ${MAX_FULL_NAME_LENGTH} characters or fewer.`;
	}

	const phoneE164 = normalizePhoneToE164(input.phone);
	if (!phoneE164) {
		fieldErrors.phone =
			'Please enter a valid 10-digit US mobile number, 11-digit number starting with 1, or international E.164 number (+...).';
	}

	const email = typeof input.email === 'string' ? input.email.trim() : '';
	if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(email)) {
		fieldErrors.email = 'Please enter a valid email address.';
	}

	if (input.smsConsent !== true) {
		fieldErrors.smsConsent = 'Please check the SMS consent box to confirm explicit opt-in.';
	}

	let listingAddress = '';
	if (input.listingAddress !== undefined && input.listingAddress !== null) {
		if (typeof input.listingAddress !== 'string') {
			fieldErrors.listingAddress = 'Property address must be text.';
		} else {
			listingAddress = input.listingAddress.trim();
			if (listingAddress.length > MAX_LISTING_ADDRESS_LENGTH) {
				fieldErrors.listingAddress =
					`Property address must be ${MAX_LISTING_ADDRESS_LENGTH} characters or fewer.`;
			}
		}
	}

	let notes = '';
	if (input.notes !== undefined && input.notes !== null) {
		if (typeof input.notes !== 'string') {
			fieldErrors.notes = 'Notes must be text.';
		} else {
			notes = input.notes.trim();
			if (notes.length > MAX_NOTES_LENGTH) {
				fieldErrors.notes = `Notes must be ${MAX_NOTES_LENGTH} characters or fewer.`;
			}
		}
	}

	let idempotencyKey = '';
	if (
		input.idempotencyKey !== undefined && input.idempotencyKey !== null &&
		input.idempotencyKey !== ''
	) {
		if (typeof input.idempotencyKey !== 'string') {
			fieldErrors.idempotencyKey = 'Idempotency key must be text.';
		} else {
			idempotencyKey = input.idempotencyKey.trim();
			if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
				fieldErrors.idempotencyKey =
					`Idempotency key must be ${MAX_IDEMPOTENCY_KEY_LENGTH} characters or fewer.`;
			}
		}
	}

	const errorCount = Object.keys(fieldErrors).length;
	if (errorCount > 0) {
		return {
			ok: false,
			error: `Please fix ${errorCount} validation ${
				errorCount === 1 ? 'issue' : 'issues'
			} before continuing.`,
			fieldErrors,
		};
	}

	return {
		ok: true,
		data: {
			fullName,
			phoneE164: /** @type {string} */ (phoneE164),
			email,
			smsConsent: true,
			listingAddress,
			notes,
			idempotencyKey,
			consentRef: sanitizeConsentRef(input.consentRef, fallbackConsentRef),
		},
	};
}

/**
 * Build a `speed-to-lead` `LeadIngestSchema`-compliant payload.
 *
 * @param {{
 *   fullName: string;
 *   phoneE164: string;
 *   email: string;
 *   listingAddress: string;
 *   notes: string;
 *   idempotencyKey: string;
 *   consentRef: string;
 * }} validated
 * @param {{ now?: () => Date; uuid?: () => string }} [options]
 */
export function buildSpeedToLeadPayload(
	validated,
	{ now = () => new Date(), uuid = () => globalThis.crypto.randomUUID() } = {},
) {
	const firstName = validated.fullName.split(/\s+/)[0].slice(
		0,
		MAX_FIRST_NAME_LENGTH,
	);
	/** @type {Record<string, unknown>} */
	const listingContext = {
		full_name: validated.fullName,
		email: validated.email,
	};
	if (validated.listingAddress) {
		listingContext.address = validated.listingAddress;
	}
	if (validated.notes) {
		listingContext.notes = validated.notes;
	}

	return {
		idempotency_key: validated.idempotencyKey || uuid(),
		phone_e164: validated.phoneE164,
		first_name: firstName,
		source: 'inbound',
		listing_context: listingContext,
		consent_source: CONSENT_SOURCE,
		consent_at: now().toISOString(),
		consent_ref: validated.consentRef,
	};
}

/**
 * Read and validate required `speed-to-lead` environment variables.
 *
 * @param {Record<string, unknown> | undefined | null} env
 * @returns {
 *   | { ok: true; config: { baseUrl: string; tenantId: string; webhookSecret: string } }
 *   | { ok: false; missing: string[] }
 * }
 */
export function readSpeedToLeadConfig(env) {
	const source = env && typeof env === 'object' ? env : {};
	/** @type {string[]} */
	const missing = [];

	let baseUrl = '';
	const rawBaseUrl = source.SPEED_TO_LEAD_BASE_URL;
	if (typeof rawBaseUrl === 'string' && rawBaseUrl.trim()) {
		try {
			const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
			const parsed = new URL(trimmed);
			if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
				baseUrl = trimmed;
			} else {
				missing.push('SPEED_TO_LEAD_BASE_URL');
			}
		} catch {
			missing.push('SPEED_TO_LEAD_BASE_URL');
		}
	} else {
		missing.push('SPEED_TO_LEAD_BASE_URL');
	}

	const tenantId = typeof source.SPEED_TO_LEAD_TENANT_ID === 'string'
		? source.SPEED_TO_LEAD_TENANT_ID.trim()
		: '';
	if (!tenantId) {
		missing.push('SPEED_TO_LEAD_TENANT_ID');
	}

	const webhookSecret = typeof source.SPEED_TO_LEAD_WEBHOOK_SECRET === 'string'
		? source.SPEED_TO_LEAD_WEBHOOK_SECRET
		: '';
	if (!webhookSecret.trim()) {
		missing.push('SPEED_TO_LEAD_WEBHOOK_SECRET');
	}

	if (missing.length > 0) {
		return { ok: false, missing };
	}

	return {
		ok: true,
		config: { baseUrl, tenantId, webhookSecret },
	};
}

/**
 * @param {Record<string, unknown>} body
 * @param {number} status
 * @param {Record<string, string>} [extraHeaders]
 * @returns {Response}
 */
function jsonResponse(body, status, extraHeaders = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store',
			...extraHeaders,
		},
	});
}

/**
 * Handle a Web-standard `/api/sms-demo` request.
 *
 * @param {Request} request
 * @param {Record<string, unknown> | undefined | null} env
 * @param {{
 *   fetchImpl?: typeof fetch;
 *   now?: () => Date;
 *   uuid?: () => string;
 *   timeoutMs?: number;
 *   clientIp?: string;
 *   rateLimitStore?: {
 *     get: (key: string) => Promise<string | null>;
 *     put: (key: string, value: string, ttlSeconds: number) => Promise<void>;
 *   };
 *   turnstileVerifyUrl?: string;
 *   phoneRateLimit?: { maxRequests: number; windowMs: number };
 *   ipRateLimit?: { maxRequests: number; windowMs: number };
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function handleSmsDemoRequest(request, env, options = {}) {
	const {
		fetchImpl = globalThis.fetch,
		now = () => new Date(),
		uuid = () => globalThis.crypto.randomUUID(),
		timeoutMs = DEFAULT_TIMEOUT_MS,
		clientIp: fallbackClientIp = '',
		rateLimitStore,
		turnstileVerifyUrl = TURNSTILE_VERIFY_URL,
		phoneRateLimit = DEFAULT_PHONE_RATE_LIMIT,
		ipRateLimit = DEFAULT_IP_RATE_LIMIT,
	} = options;

	if (request.method !== 'POST') {
		return jsonResponse({ ok: false, error: 'Method not allowed.' }, 405, {
			Allow: 'POST',
		});
	}

	/** @type {unknown} */
	let rawInput;
	try {
		rawInput = await request.json();
	} catch {
		return jsonResponse(
			{ ok: false, error: 'Invalid JSON request body.' },
			400,
		);
	}

	const validation = validateSmsDemoSubmission(rawInput);
	if (!validation.ok) {
		return jsonResponse(
			{
				ok: false,
				error: validation.error,
				fieldErrors: validation.fieldErrors,
			},
			400,
		);
	}

	const configResult = readSpeedToLeadConfig(env);
	const turnstileConfigResult = readTurnstileConfig(env);
	if (!configResult.ok || !turnstileConfigResult.ok) {
		return jsonResponse(
			{
				ok: false,
				error: 'The live SMS demo is temporarily paused. Email contact@trusslabs.org to request a walkthrough.',
			},
			503,
		);
	}

	const tokenResult = extractTurnstileToken(rawInput);
	if (!tokenResult.ok) {
		return jsonResponse(
			{
				ok: false,
				error: tokenResult.error,
				fieldErrors: {
					turnstileToken: tokenResult.error,
				},
			},
			400,
		);
	}

	const clientIp = extractClientIp(request, fallbackClientIp);
	const turnstileResult = await verifyTurnstileToken({
		token: tokenResult.token,
		secretKey: turnstileConfigResult.config.secretKey,
		remoteIp: clientIp,
		expectedHostname: turnstileConfigResult.config.expectedHostname,
		verifyUrl: turnstileVerifyUrl,
		fetchImpl,
		timeoutMs,
	});
	if (!turnstileResult.ok) {
		return jsonResponse(
			{
				ok: false,
				error: turnstileResult.error,
			},
			turnstileResult.status,
		);
	}

	const store = resolveRateLimitStore(env, rateLimitStore);
	const nowDate = now();
	const nowMs = nowDate.getTime();
	const rateCheck = await checkRateLimits({
		phoneE164: validation.data.phoneE164,
		clientIp,
		store,
		nowMs,
		phoneLimit: phoneRateLimit,
		ipLimit: ipRateLimit,
	});
	if (!rateCheck.allowed) {
		return jsonResponse(
			{
				ok: false,
				error: rateCheck.error,
			},
			429,
			{ 'Retry-After': String(rateCheck.retryAfterSeconds) },
		);
	}

	await recordRateLimitHits({
		phoneKey: rateCheck.phoneKey,
		ipKey: rateCheck.ipKey,
		phoneTimestamps: rateCheck.phoneTimestamps,
		ipTimestamps: rateCheck.ipTimestamps,
		store,
		nowMs,
		phoneLimit: phoneRateLimit,
		ipLimit: ipRateLimit,
	});

	const { config } = configResult;
	const payload = buildSpeedToLeadPayload(validation.data, {
		now: () => nowDate,
		uuid,
	});
	const rawBody = JSON.stringify(payload);
	const sig = await computeLeadSignature(rawBody, config.webhookSecret);
	const webhookUrl = `${config.baseUrl}/webhooks/leads/${encodeURIComponent(config.tenantId)}`;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	/** @type {Response} */
	let upstream;
	try {
		upstream = await fetchImpl(webhookUrl, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'x-lead-signature': `sha256=${sig}`,
			},
			body: rawBody,
			signal: controller.signal,
		});
	} catch (err) {
		if (
			err && typeof err === 'object' && 'name' in err &&
			err.name === 'AbortError'
		) {
			return jsonResponse(
				{
					ok: false,
					error:
						'The SMS demo request timed out. Please try again in a moment or email contact@trusslabs.org.',
				},
				504,
			);
		}
		return jsonResponse(
			{
				ok: false,
				error:
					'Unable to reach the SMS demo service right now. Please try again or email contact@trusslabs.org.',
			},
			502,
		);
	} finally {
		clearTimeout(timer);
	}

	/** @type {Record<string, unknown> | null} */
	let upstreamData = null;
	try {
		const text = await upstream.text();
		if (text) {
			const parsed = JSON.parse(text);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				upstreamData = /** @type {Record<string, unknown>} */ (parsed);
			}
		}
	} catch {
		upstreamData = null;
	}

	if (upstream.status === 202 || upstream.status === 200) {
		if (!upstreamData || upstreamData.ok !== true) {
			return jsonResponse(
				{
					ok: false,
					error:
						'Unexpected response from the SMS demo service. Please try again or email contact@trusslabs.org.',
				},
				502,
			);
		}

		const replayed = upstreamData.replayed === true;
		const status = replayed || upstream.status === 200 ? 200 : 202;
		return jsonResponse(
			{
				ok: true,
				replayed,
				leadId: typeof upstreamData.lead_id === 'string' ? upstreamData.lead_id : null,
				jobId: typeof upstreamData.job_id === 'string' ? upstreamData.job_id : null,
				phoneE164: payload.phone_e164,
				consentAt: payload.consent_at,
				message: replayed
					? 'Your SMS demo request was already received.'
					: 'Check your phone — we just texted you!',
			},
			status,
		);
	}

	if (upstream.status === 400) {
		return jsonResponse(
			{
				ok: false,
				error: 'Please check your form details and try again.',
			},
			400,
		);
	}

	return jsonResponse(
		{
			ok: false,
			error:
				'Unable to submit your SMS demo request right now. Please try again later or email contact@trusslabs.org.',
		},
		502,
	);
}
