/**
 * Browser-only Cloudflare Turnstile widget controller shared by `/speed-to-lead`.
 *
 * Uses dynamic `<script>` injection (never `fetch`) and zero server imports so
 * server secrets and verification endpoints never enter client bundles.
 */

const TURNSTILE_SCRIPT_SRC =
	'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TURNSTILE_SCRIPT_ATTR = 'data-turnstile-api-script';

/**
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLocalHostname(hostname) {
	const value = (hostname || '').toLowerCase();
	return value === 'localhost' || value === '127.0.0.1' || value === '[::1]' || value === '::1';
}

/**
 * Attach Turnstile explicit rendering, lifecycle resets, and missing-key
 * handling to a widget container inside a form.
 *
 * @param {{
 *   widgetEl: HTMLElement | null;
 *   noticeEl: HTMLElement | null;
 *   errorEl: HTMLElement | null;
 *   theme?: 'light' | 'dark' | 'auto';
 *   doc?: Document;
 *   win?: Window & { turnstile?: { render: Function; reset: Function } };
 *   onTokenChange?: (token: string) => void;
 * }} options
 */
export function initTurnstileWidget(options) {
	const doc = options.doc ?? globalThis.document;
	const win = options.win ?? globalThis.window;
	const widgetEl = options.widgetEl;
	const noticeEl = options.noticeEl;
	const errorEl = options.errorEl;
	const theme = options.theme ?? 'light';
	const onTokenChange = options.onTokenChange;

	const siteKey = (widgetEl?.getAttribute('data-turnstile-site-key') || '').trim();
	const isLocal = isLocalHostname(win?.location?.hostname || '');

	let token = '';
	/** @type {unknown} */
	let widgetId = null;
	let loadFailed = false;

	function setNotice(message) {
		if (!noticeEl) return;
		if (message) {
			noticeEl.textContent = message;
			noticeEl.hidden = false;
		} else {
			noticeEl.textContent = '';
			noticeEl.hidden = true;
		}
	}

	function setError(message) {
		if (!errorEl) return;
		if (message) {
			errorEl.textContent = message;
			errorEl.hidden = false;
		} else {
			errorEl.textContent = '';
			errorEl.hidden = true;
		}
	}

	function updateToken(nextToken) {
		token = typeof nextToken === 'string' ? nextToken : '';
		if (token) {
			setError('');
		}
		if (typeof onTokenChange === 'function') {
			onTokenChange(token);
		}
	}

	function renderWidget() {
		if (!widgetEl || widgetId !== null || !win?.turnstile || typeof win.turnstile.render !== 'function') {
			return;
		}
		try {
			widgetId = win.turnstile.render(widgetEl, {
				sitekey: siteKey,
				theme,
				appearance: 'interaction-only',
				callback: (issuedToken) => {
					updateToken(issuedToken);
				},
				'expired-callback': () => {
					updateToken('');
					setError('Security check expired. Please complete it again.');
				},
				'error-callback': () => {
					updateToken('');
					setError('Security check could not be completed. Please try again.');
				},
			});
		} catch {
			loadFailed = true;
			setError('Unable to initialize the security check. Please reload and try again.');
		}
	}

	if (!siteKey) {
		if (isLocal) {
			setNotice(
				'Local dev mode: security verification widget is inactive because TURNSTILE_SITE_KEY is not set.',
			);
			setError('');
		} else {
			setNotice('');
			setError(
				'Security verification is not configured on this site right now. Please email contact@trusslabs.org.',
			);
		}
	} else if (doc && win) {
		setNotice('');
		if (win.turnstile && typeof win.turnstile.render === 'function') {
			renderWidget();
		} else {
			const existing = doc.querySelector(`script[${TURNSTILE_SCRIPT_ATTR}]`);
			if (existing) {
				existing.addEventListener('load', renderWidget, { once: true });
				existing.addEventListener(
					'error',
					() => {
						loadFailed = true;
						setError(
							'Unable to load the security check. Please check your connection or ad blocker and reload.',
						);
					},
					{ once: true },
				);
			} else {
				const script = doc.createElement('script');
				script.src = TURNSTILE_SCRIPT_SRC;
				script.async = true;
				script.defer = true;
				script.setAttribute(TURNSTILE_SCRIPT_ATTR, 'true');
				script.addEventListener('load', renderWidget, { once: true });
				script.addEventListener('error', () => {
					loadFailed = true;
					setError(
						'Unable to load the security check. Please check your connection or ad blocker and reload.',
					);
				}, { once: true });
				doc.head.appendChild(script);
			}
		}
	}

	return {
		isConfigured: Boolean(siteKey),
		isLocal,
		getToken() {
			return token;
		},
		setError,
		clearError() {
			setError('');
		},
		validateBeforeSubmit() {
			if (!siteKey) {
				if (isLocal) {
					return { ok: true, token: '' };
				}
				const msg =
					'Security verification is not configured on this site right now. Please email contact@trusslabs.org.';
				setError(msg);
				return { ok: false, error: msg };
			}
			if (loadFailed) {
				const msg =
					'Unable to load the security check. Please check your connection or ad blocker and reload.';
				setError(msg);
				return { ok: false, error: msg };
			}
			if (!token) {
				const msg = 'Please complete the security check before submitting.';
				setError(msg);
				return { ok: false, error: msg };
			}
			return { ok: true, token };
		},
		reset() {
			updateToken('');
			if (
				widgetId !== null &&
				win?.turnstile &&
				typeof win.turnstile.reset === 'function'
			) {
				try {
					win.turnstile.reset(widgetId);
				} catch {
					// Ignore widget reset failures after DOM teardown or reload.
				}
			}
		},
	};
}
