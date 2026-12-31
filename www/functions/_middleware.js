/**
 * Cloudflare Pages middleware that injects runtime `env.TURNSTILE_SITE_KEY`
 * (or `env.PUBLIC_TURNSTILE_SITE_KEY`) into `[data-turnstile-widget]` on
 * HTML GET responses for `/sms-demo` and `/speed-to-lead`.
 *
 * This lets the static Astro build in `www/dist/` stay decoupled from
 * environment-specific Turnstile site keys configured in the Cloudflare Pages
 * dashboard.
 */

const TURNSTILE_PAGE_PATHS = new Set([
	'/sms-demo',
	'/sms-demo/',
	'/speed-to-lead',
	'/speed-to-lead/',
]);

/**
 * Testable middleware implementation.
 *
 * @param {{
 *   request: Request;
 *   env?: Record<string, unknown>;
 *   next: () => Promise<Response>;
 * }} context
 * @param {{ HTMLRewriterImpl?: typeof HTMLRewriter }} [options]
 * @returns {Promise<Response>}
 */
export async function handleTurnstileSiteKeyMiddleware(context, options = {}) {
	const { request, env, next } = context;
	if (request.method !== 'GET') {
		return next();
	}

	const url = new URL(request.url);
	if (!TURNSTILE_PAGE_PATHS.has(url.pathname)) {
		return next();
	}

	const source = env && typeof env === 'object' ? env : {};
	const rawSiteKey = typeof source.TURNSTILE_SITE_KEY === 'string' &&
			source.TURNSTILE_SITE_KEY.trim()
		? source.TURNSTILE_SITE_KEY
		: typeof source.PUBLIC_TURNSTILE_SITE_KEY === 'string'
		? source.PUBLIC_TURNSTILE_SITE_KEY
		: '';
	const siteKey = rawSiteKey.trim();

	const response = await next();
	if (!siteKey) {
		return response;
	}

	if (response.status !== 200) {
		return response;
	}

	const contentType = (response.headers.get('content-type') || '').toLowerCase();
	if (!contentType.includes('text/html')) {
		return response;
	}

	const Rewriter = options.HTMLRewriterImpl ?? globalThis.HTMLRewriter;
	if (typeof Rewriter !== 'function') {
		return response;
	}

	return new Rewriter()
		.on('[data-turnstile-widget]', {
			element(el) {
				el.setAttribute('data-turnstile-site-key', siteKey);
			},
		})
		.transform(response);
}

/**
 * Cloudflare Pages Functions global middleware entrypoint.
 *
 * @param {{
 *   request: Request;
 *   env?: Record<string, unknown>;
 *   next: () => Promise<Response>;
 * }} context
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
	return handleTurnstileSiteKeyMiddleware(context);
}
