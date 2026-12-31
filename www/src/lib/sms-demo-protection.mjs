/**
 * Web-standard Cloudflare Turnstile verification and privacy-preserving
 * per-IP / per-phone sliding-window rate limiting for `/api/sms-demo`.
 *
 * Uses only Web Platform APIs (`crypto.subtle`, `TextEncoder`, `Request`,
 * `Response`, `URL`, `fetch`, `AbortController`, `globalThis.caches`) so it
 * runs identically on Cloudflare Workers (without `nodejs_compat`) and Node.js.
 */

export const TURNSTILE_VERIFY_URL =
	'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const DEFAULT_TURNSTILE_TIMEOUT_MS = 10_000;
export const MAX_TURNSTILE_TOKEN_LENGTH = 2048;

export const DEFAULT_PHONE_RATE_LIMIT = {
	maxRequests: 2,
	windowMs: 24 * 60 * 60 * 1000,
};

export const DEFAULT_IP_RATE_LIMIT = {
	maxRequests: 5,
	windowMs: 60 * 60 * 1000,
};

const RATE_LIMIT_CACHE_ORIGIN = 'https://rate-limit.internal.trusslabs.org';

/**
 * Shared process-local fallback store used in local Astro dev/preview or when
 * neither Cloudflare KV nor the Workers Cache API is available.
 *
 * @returns {{
 *   get: (key: string) => Promise<string | null>;
 *   put: (key: string, value: string, ttlSeconds: number) => Promise<void>;
 * }}
 */
export function createMemoryRateLimitStore() {
	/** @type {Map<string, { value: string; expiresAt: number }>} */
	const entries = new Map();

	return {
		async get(key) {
			const record = entries.get(key);
			if (!record) return null;
			if (Date.now() >= record.expiresAt) {
				entries.delete(key);
				return null;
			}
			return record.value;
		},
		async put(key, value, ttlSeconds) {
			const safeTtlMs = Math.max(1, Math.ceil(ttlSeconds)) * 1000;
			entries.set(key, { value, expiresAt: Date.now() + safeTtlMs });
		},
	};
}

const defaultMemoryStore = createMemoryRateLimitStore();

/**
 * Adapt a Cloudflare KV namespace binding (`env.SMS_DEMO_RATE_LIMIT`) to the
 * internal rate-limit store interface.
 *
 * @param {{
 *   get: (key: string) => Promise<string | null>;
 *   put: (key: string, value: string, options?: { expirationTtl?: number }) => Promise<void>;
 * }} kv
 */
export function createKvRateLimitStore(kv) {
	return {
		async get(key) {
			return kv.get(key);
		},
		async put(key, value, ttlSeconds) {
			const expirationTtl = Math.max(60, Math.ceil(ttlSeconds));
			await kv.put(key, value, { expirationTtl });
		},
	};
}

/**
 * Adapt the Cloudflare Workers Cache API (`globalThis.caches.default`) to the
 * internal rate-limit store interface for per-PoP fallback when no KV binding
 * is attached yet.
 *
 * @param {{
 *   match: (request: Request) => Promise<Response | undefined>;
 *   put: (request: Request, response: Response) => Promise<void>;
 * }} cache
 */
export function createCacheRateLimitStore(cache) {
	const toCacheRequest = (key) =>
		new Request(`${RATE_LIMIT_CACHE_ORIGIN}/${encodeURIComponent(key)}`, {
			method: 'GET',
		});

	return {
		async get(key) {
			const match = await cache.match(toCacheRequest(key));
			if (!match) return null;
			return match.text();
		},
		async put(key, value, ttlSeconds) {
			const maxAge = Math.max(60, Math.ceil(ttlSeconds));
			const response = new Response(value, {
				status: 200,
				headers: {
					'Content-Type': 'application/json; charset=utf-8',
					'Cache-Control': `public, max-age=${maxAge}`,
				},
			});
			await cache.put(toCacheRequest(key), response);
		},
	};
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isKvBinding(value) {
	return Boolean(
		value &&
			typeof value === 'object' &&
			'get' in value &&
			typeof value.get === 'function' &&
			'put' in value &&
			typeof value.put === 'function',
	);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isCacheBinding(value) {
	return Boolean(
		value &&
			typeof value === 'object' &&
			'match' in value &&
			typeof value.match === 'function' &&
			'put' in value &&
			typeof value.put === 'function',
	);
}

/**
 * Resolve the tiered rate-limit store:
 * 1. Explicit test store (`options.rateLimitStore`)
 * 2. Cloudflare KV binding (`env.SMS_DEMO_RATE_LIMIT`)
 * 3. Cloudflare Workers Cache API (`globalThis.caches?.default`)
 * 4. Process-local in-memory `Map` fallback
 *
 * When a primary store throws at runtime, reads/writes fall through to the next
 * tier so transient storage errors do not take down `/api/sms-demo`.
 *
 * @param {Record<string, unknown> | undefined | null} env
 * @param {{
 *   get: (key: string) => Promise<string | null>;
 *   put: (key: string, value: string, ttlSeconds: number) => Promise<void>;
 * }} [explicitStore]
 */
export function resolveRateLimitStore(env, explicitStore) {
	if (explicitStore) {
		return explicitStore;
	}

	/** @type {Array<{ get: (key: string) => Promise<string | null>; put: (key: string, value: string, ttlSeconds: number) => Promise<void> }>} */
	const chain = [];
	if (env && typeof env === 'object' && isKvBinding(env.SMS_DEMO_RATE_LIMIT)) {
		chain.push(
			createKvRateLimitStore(
				/** @type {{ get: (key: string) => Promise<string | null>; put: (key: string, value: string, options?: { expirationTtl?: number }) => Promise<void> }} */ (
					env.SMS_DEMO_RATE_LIMIT
				),
			),
		);
	}

	const defaultCache = /** @type {{ caches?: { default?: unknown } }} */ (
		globalThis
	).caches?.default;
	if (isCacheBinding(defaultCache)) {
		chain.push(
			createCacheRateLimitStore(
				/** @type {{ match: (request: Request) => Promise<Response | undefined>; put: (request: Request, response: Response) => Promise<void> }} */ (
					defaultCache
				),
			),
		);
	}

	chain.push(defaultMemoryStore);

	if (chain.length === 1) {
		return chain[0];
	}

	return {
		async get(key) {
			for (const store of chain) {
				try {
					return await store.get(key);
				} catch {
					// Try next tier in fallback chain.
				}
			}
			return null;
		},
		async put(key, value, ttlSeconds) {
			for (const store of chain) {
				try {
					await store.put(key, value, ttlSeconds);
					return;
				} catch {
					// Try next tier in fallback chain.
				}
			}
		},
	};
}

/**
 * Compute lowercase 64-char hex SHA-256 hash using Web Crypto.
 *
 * @param {string} value
 * @returns {Promise<string>}
 */
export async function sha256Hex(value) {
	const encoder = new TextEncoder();
	const digest = await globalThis.crypto.subtle.digest(
		'SHA-256',
		encoder.encode(value),
	);
	const bytes = new Uint8Array(digest);
	let hex = '';
	for (let i = 0; i < bytes.length; i += 1) {
		hex += bytes[i].toString(16).padStart(2, '0');
	}
	return hex;
}

/**
 * Extract and normalize client IP from Cloudflare/proxy headers.
 *
 * @param {Request} request
 * @param {string} [fallbackIp]
 * @returns {string}
 */
export function extractClientIp(request, fallbackIp = '') {
	const cfIp = request.headers.get('cf-connecting-ip');
	if (cfIp && cfIp.trim()) {
		return cfIp.trim().toLowerCase();
	}

	const forwardedFor = request.headers.get('x-forwarded-for');
	if (forwardedFor && forwardedFor.trim()) {
		const first = forwardedFor.split(',')[0].trim();
		if (first) return first.toLowerCase();
	}

	const realIp = request.headers.get('x-real-ip');
	if (realIp && realIp.trim()) {
		return realIp.trim().toLowerCase();
	}

	if (typeof fallbackIp === 'string' && fallbackIp.trim()) {
		return fallbackIp.trim().toLowerCase();
	}

	return 'unknown';
}

/**
 * Read and validate required Cloudflare Turnstile server-side config.
 *
 * @param {Record<string, unknown> | undefined | null} env
 * @returns {
 *   | { ok: true; config: { secretKey: string; expectedHostname: string } }
 *   | { ok: false; missing: string[] }
 * }
 */
export function readTurnstileConfig(env) {
	const source = env && typeof env === 'object' ? env : {};
	const secretKey = typeof source.TURNSTILE_SECRET_KEY === 'string'
		? source.TURNSTILE_SECRET_KEY.trim()
		: '';
	if (!secretKey) {
		return { ok: false, missing: ['TURNSTILE_SECRET_KEY'] };
	}

	const expectedHostname = typeof source.TURNSTILE_EXPECTED_HOSTNAME === 'string'
		? source.TURNSTILE_EXPECTED_HOSTNAME.trim().toLowerCase()
		: '';

	return {
		ok: true,
		config: { secretKey, expectedHostname },
	};
}

/**
 * Extract and validate the Turnstile token from an incoming JSON body.
 * Accepts `turnstileToken` (preferred) or `cf-turnstile-response`.
 *
 * @param {unknown} body
 * @returns {{ ok: true; token: string } | { ok: false; error: string }}
 */
export function extractTurnstileToken(body) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return {
			ok: false,
			error: 'Please complete the security check before submitting.',
		};
	}

	const record = /** @type {Record<string, unknown>} */ (body);
	const raw = record.turnstileToken !== undefined
		? record.turnstileToken
		: record['cf-turnstile-response'];

	if (typeof raw !== 'string') {
		return {
			ok: false,
			error: 'Please complete the security check before submitting.',
		};
	}

	const token = raw.trim();
	if (!token || token.length > MAX_TURNSTILE_TOKEN_LENGTH) {
		return {
			ok: false,
			error: 'Security check token is missing or invalid. Please try again.',
		};
	}

	return { ok: true, token };
}

/**
 * Verify a Cloudflare Turnstile token against `siteverify`.
 * Fails closed on invalid tokens, hostname mismatch, non-200 responses,
 * invalid JSON, network errors, and timeouts without leaking secrets.
 *
 * @param {{
 *   token: string;
 *   secretKey: string;
 *   remoteIp?: string;
 *   expectedHostname?: string;
 *   verifyUrl?: string;
 *   fetchImpl?: typeof fetch;
 *   timeoutMs?: number;
 * }} params
 * @returns {Promise<
 *   | { ok: true; hostname: string }
 *   | { ok: false; status: 403 | 502 | 504; error: string }
 * >}
 */
export async function verifyTurnstileToken({
	token,
	secretKey,
	remoteIp = '',
	expectedHostname = '',
	verifyUrl = TURNSTILE_VERIFY_URL,
	fetchImpl = globalThis.fetch,
	timeoutMs = DEFAULT_TURNSTILE_TIMEOUT_MS,
}) {
	/** @type {Record<string, string>} */
	const payload = {
		secret: secretKey,
		response: token,
	};
	if (remoteIp && remoteIp !== 'unknown') {
		payload.remoteip = remoteIp;
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	/** @type {Response} */
	let res;
	try {
		res = await fetchImpl(verifyUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
			signal: controller.signal,
		});
	} catch (err) {
		if (
			err && typeof err === 'object' && 'name' in err &&
			err.name === 'AbortError'
		) {
			return {
				ok: false,
				status: 504,
				error:
					'Security verification timed out. Please try again in a moment.',
			};
		}
		return {
			ok: false,
			status: 502,
			error:
				'Unable to complete security verification right now. Please try again.',
		};
	} finally {
		clearTimeout(timer);
	}

	if (!res.ok) {
		return {
			ok: false,
			status: 502,
			error:
				'Unable to complete security verification right now. Please try again.',
		};
	}

	/** @type {Record<string, unknown> | null} */
	let outcome = null;
	try {
		const parsed = await res.json();
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			outcome = /** @type {Record<string, unknown>} */ (parsed);
		}
	} catch {
		outcome = null;
	}

	if (!outcome) {
		return {
			ok: false,
			status: 502,
			error:
				'Unable to complete security verification right now. Please try again.',
		};
	}

	if (outcome.success !== true) {
		return {
			ok: false,
			status: 403,
			error:
				'Security verification failed. Please complete the challenge and try again.',
		};
	}

	const hostname = typeof outcome.hostname === 'string'
		? outcome.hostname.trim().toLowerCase()
		: '';
	if (expectedHostname && hostname !== expectedHostname) {
		return {
			ok: false,
			status: 403,
			error:
				'Security verification failed for this host. Please reload and try again.',
		};
	}

	return { ok: true, hostname };
}

/**
 * Parse and prune a stored sliding-window timestamp record.
 *
 * @param {string | null} raw
 * @param {number} nowMs
 * @param {number} windowMs
 * @returns {number[]}
 */
function parseActiveTimestamps(raw, nowMs, windowMs) {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.timestamps)) {
			return [];
		}
		const cutoff = nowMs - windowMs;
		return parsed.timestamps
			.filter((ts) => typeof ts === 'number' && Number.isFinite(ts) && ts > cutoff)
			.sort((a, b) => a - b);
	} catch {
		return [];
	}
}

/**
 * Check both per-IP and per-phone sliding-window rate limits without mutating
 * stored state. Keys are SHA-256 hex hashes so raw phones/IPs are never stored.
 *
 * @param {{
 *   phoneE164: string;
 *   clientIp: string;
 *   store: {
 *     get: (key: string) => Promise<string | null>;
 *     put: (key: string, value: string, ttlSeconds: number) => Promise<void>;
 *   };
 *   nowMs: number;
 *   phoneLimit?: { maxRequests: number; windowMs: number };
 *   ipLimit?: { maxRequests: number; windowMs: number };
 * }} params
 * @returns {Promise<
 *   | {
 *       allowed: true;
 *       phoneKey: string;
 *       ipKey: string;
 *       phoneTimestamps: number[];
 *       ipTimestamps: number[];
 *     }
 *   | {
 *       allowed: false;
 *       scope: 'ip' | 'phone';
 *       retryAfterSeconds: number;
 *       error: string;
 *     }
 * >}
 */
export async function checkRateLimits({
	phoneE164,
	clientIp,
	store,
	nowMs,
	phoneLimit = DEFAULT_PHONE_RATE_LIMIT,
	ipLimit = DEFAULT_IP_RATE_LIMIT,
}) {
	const normalizedIp = (clientIp || 'unknown').trim().toLowerCase();
	const [phoneHash, ipHash] = await Promise.all([
		sha256Hex(phoneE164),
		sha256Hex(normalizedIp),
	]);
	const phoneKey = `rl:phone:${phoneHash}`;
	const ipKey = `rl:ip:${ipHash}`;

	const [rawIp, rawPhone] = await Promise.all([
		store.get(ipKey),
		store.get(phoneKey),
	]);

	const ipTimestamps = parseActiveTimestamps(rawIp, nowMs, ipLimit.windowMs);
	if (ipTimestamps.length >= ipLimit.maxRequests) {
		const retryAfterSeconds = Math.max(
			1,
			Math.ceil((ipTimestamps[0] + ipLimit.windowMs - nowMs) / 1000),
		);
		return {
			allowed: false,
			scope: 'ip',
			retryAfterSeconds,
			error:
				'Too many SMS demo requests from this network. Please wait and try again later.',
		};
	}

	const phoneTimestamps = parseActiveTimestamps(
		rawPhone,
		nowMs,
		phoneLimit.windowMs,
	);
	if (phoneTimestamps.length >= phoneLimit.maxRequests) {
		const retryAfterSeconds = Math.max(
			1,
			Math.ceil((phoneTimestamps[0] + phoneLimit.windowMs - nowMs) / 1000),
		);
		return {
			allowed: false,
			scope: 'phone',
			retryAfterSeconds,
			error:
				'This phone number has reached the daily SMS demo limit. Please try again tomorrow.',
		};
	}

	return {
		allowed: true,
		phoneKey,
		ipKey,
		phoneTimestamps,
		ipTimestamps,
	};
}

/**
 * Record accepted request timestamps for both IP and normalized phone buckets.
 *
 * @param {{
 *   phoneKey: string;
 *   ipKey: string;
 *   phoneTimestamps: number[];
 *   ipTimestamps: number[];
 *   store: {
 *     get: (key: string) => Promise<string | null>;
 *     put: (key: string, value: string, ttlSeconds: number) => Promise<void>;
 *   };
 *   nowMs: number;
 *   phoneLimit?: { maxRequests: number; windowMs: number };
 *   ipLimit?: { maxRequests: number; windowMs: number };
 * }} params
 */
export async function recordRateLimitHits({
	phoneKey,
	ipKey,
	phoneTimestamps,
	ipTimestamps,
	store,
	nowMs,
	phoneLimit = DEFAULT_PHONE_RATE_LIMIT,
	ipLimit = DEFAULT_IP_RATE_LIMIT,
}) {
	const nextIp = [...ipTimestamps, nowMs];
	const nextPhone = [...phoneTimestamps, nowMs];

	const ipTtlSeconds = Math.max(60, Math.ceil(ipLimit.windowMs / 1000));
	const phoneTtlSeconds = Math.max(60, Math.ceil(phoneLimit.windowMs / 1000));

	await Promise.all([
		store.put(ipKey, JSON.stringify({ timestamps: nextIp }), ipTtlSeconds),
		store.put(
			phoneKey,
			JSON.stringify({ timestamps: nextPhone }),
			phoneTtlSeconds,
		),
	]);
}
