/**
 * Browser-only controller for `/speed-to-lead`.
 *
 * Intentionally does NOT import `sms-lead.mjs` so server environment variable names,
 * HMAC/crypto logic, and upstream webhook paths never enter the browser bundle.
 */

import { getQuietHoursStatus } from './quiet-hours.mjs';
import { initTurnstileWidget } from './turnstile-client.mjs';

const QUIET_HOURS_REFRESH_MS = 60_000;
const DEFAULT_OPEN_BUTTON_LABEL = 'Start Live SMS Demo';
const DEFAULT_QUIET_BUTTON_LABEL = 'Queue SMS Demo for 9:00 AM ET';
const PHONE_VALIDATION_MESSAGE =
	'Please enter a valid 10-digit US mobile number, 11-digit number starting with 1, or international number starting with +.';

function generateIdempotencyKey(win) {
	if (win?.crypto && typeof win.crypto.randomUUID === 'function') {
		return win.crypto.randomUUID();
	}
	return 'sms-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12);
}

function normalizePhone(raw) {
	const trimmed = raw.trim();
	if (!trimmed || !/^[+\d\s().-]+$/.test(trimmed) || trimmed.indexOf('+', 1) !== -1) {
		return null;
	}
	const compact = trimmed.replace(/[\s().-]/g, '');
	if (compact.startsWith('+')) {
		return /^\+[1-9]\d{6,14}$/.test(compact) ? compact : null;
	}
	if (/^\d{10}$/.test(compact)) {
		return '+1' + compact;
	}
	if (/^1\d{10}$/.test(compact)) {
		return '+' + compact;
	}
	return null;
}

function isValidEmail(value) {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/**
 * Initialize live quiet-hours status updates, validation, and same-origin
 * `POST /api/sms-demo` submission handling on `/speed-to-lead`.
 *
 * @param {{
 *   doc?: Document;
 *   win?: Window;
 *   now?: () => Date;
 *   fetchImpl?: typeof fetch;
 * }} [options]
 */
export function initSpeedToLeadPage(options = {}) {
	const doc = options.doc ?? globalThis.document;
	const win = options.win ?? globalThis.window;
	const now = options.now ?? (() => new Date());
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;

	if (!doc || !win) return null;

	const form = doc.getElementById('sms-demo-form');
	const banner = doc.getElementById('form-error-banner');
	const confirmation = doc.getElementById('form-confirmation');
	const resetBtn = doc.getElementById('reset-demo-form');
	const submitBtn = doc.getElementById('sms-submit-btn');
	const quietNotice = doc.getElementById('quiet-hours-notice');
	const quietBadge = doc.getElementById('quiet-hours-badge');
	const quietTitle = doc.getElementById('quiet-hours-title');
	const quietBody = doc.getElementById('quiet-hours-body');
	const optionalDetails = doc.getElementById('optional-context-details');

	const nameInput = doc.getElementById('full-name');
	const phoneInput = doc.getElementById('phone');
	const emailInput = doc.getElementById('email');
	const addressInput = doc.getElementById('listing-address');
	const notesInput = doc.getElementById('notes');
	const consentInput = doc.getElementById('sms-consent');

	const nameErr = doc.getElementById('error-full-name');
	const phoneErr = doc.getElementById('error-phone');
	const emailErr = doc.getElementById('error-email');
	const addressErr = doc.getElementById('error-listing-address');
	const notesErr = doc.getElementById('error-notes');
	const consentErr = doc.getElementById('error-sms-consent');
	const turnstileWidgetEl = doc.getElementById('turnstile-widget');
	const turnstileNoticeEl = doc.getElementById('turnstile-notice');
	const turnstileErrorEl = doc.getElementById('error-turnstile');

	const confirmEyebrow = doc.getElementById('confirm-eyebrow');
	const confirmHeading = doc.getElementById('confirm-heading');
	const confirmBody = doc.getElementById('confirm-body');
	const confirmName = doc.getElementById('confirm-name');
	const confirmPhone = doc.getElementById('confirm-phone');
	const confirmEmail = doc.getElementById('confirm-email');
	const confirmConsent = doc.getElementById('confirm-consent');
	const confirmAddress = doc.getElementById('confirm-address');
	const confirmAddressWrap = doc.getElementById('confirm-address-wrap');
	const confirmNotes = doc.getElementById('confirm-notes');
	const confirmNotesWrap = doc.getElementById('confirm-notes-wrap');
	const confirmMailto = doc.getElementById('confirm-mailto');

	if (
		!form ||
		!banner ||
		!confirmation ||
		!nameInput ||
		!phoneInput ||
		!emailInput ||
		!notesInput ||
		!consentInput
	) {
		return null;
	}

	let isSubmitting = false;
	let currentStatus = getQuietHoursStatus(now());
	let idempotencyKey = generateIdempotencyKey(win);
	const turnstile = initTurnstileWidget({
		widgetEl: turnstileWidgetEl,
		noticeEl: turnstileNoticeEl,
		errorEl: turnstileErrorEl,
		theme: turnstileWidgetEl?.getAttribute('data-turnstile-theme') === 'dark' ? 'dark' : 'light',
		doc,
		win,
	});

	function getActiveSubmitLabel(status) {
		return status.isBusinessHours ? DEFAULT_OPEN_BUTTON_LABEL : DEFAULT_QUIET_BUTTON_LABEL;
	}

	function renderQuietHours() {
		currentStatus = getQuietHoursStatus(now());
		if (quietNotice) {
			quietNotice.setAttribute('data-state', currentStatus.state);
		}
		if (quietBadge) {
			quietBadge.textContent = currentStatus.isBusinessHours ? 'LIVE NOW' : 'QUIET HOURS';
		}
		if (quietTitle && quietBody) {
			if (currentStatus.isBusinessHours) {
				quietTitle.textContent =
					'Open window: ' + currentStatus.currentTimeET + ' ET (9:00 AM to 8:00 PM ET)';
				quietBody.textContent =
					'Submit now and our demo texts your phone right away (typically under 60 seconds).';
			} else {
				quietTitle.textContent =
					'Quiet hours active: ' + currentStatus.currentTimeET + ' ET';
				quietBody.textContent =
					'TCPA quiet hours run from 8:00 PM to 9:00 AM ET. Submitting now queues your demo text for ' +
					currentStatus.nextSendLabel +
					'.';
			}
		}
		if (submitBtn && !isSubmitting) {
			submitBtn.textContent = getActiveSubmitLabel(currentStatus);
		}
		return currentStatus;
	}

	renderQuietHours();
	const refreshTimer = typeof win.setInterval === 'function'
		? win.setInterval(renderQuietHours, QUIET_HOURS_REFRESH_MS)
		: null;

	function clearErrors() {
		banner.hidden = true;
		banner.textContent = '';
		[nameErr, phoneErr, emailErr, addressErr, notesErr, consentErr].forEach((el) => {
			if (!el) return;
			el.hidden = true;
			el.textContent = '';
		});
		turnstile.clearError();
		[nameInput, phoneInput, emailInput, addressInput, notesInput, consentInput].forEach((el) => {
			if (!el) return;
			el.removeAttribute('aria-invalid');
		});
	}

	function clearFieldError(input, errEl) {
		if (input) input.removeAttribute('aria-invalid');
		if (errEl) {
			errEl.hidden = true;
			errEl.textContent = '';
		}
		const stillInvalid = [
			nameInput,
			phoneInput,
			emailInput,
			addressInput,
			notesInput,
			consentInput,
		].some((el) => el && el.getAttribute('aria-invalid') === 'true');
		if (!stillInvalid && !banner.hidden) {
			banner.hidden = true;
			banner.textContent = '';
		}
	}

	function setFieldError(input, errEl, message) {
		if (input) input.setAttribute('aria-invalid', 'true');
		if (errEl) {
			errEl.textContent = message;
			errEl.hidden = false;
		}
	}

	function setSubmitting(submitting) {
		isSubmitting = submitting;
		if (!submitBtn) return;
		submitBtn.disabled = submitting;
		submitBtn.setAttribute('aria-busy', submitting ? 'true' : 'false');
		submitBtn.textContent = submitting
			? 'Submitting...'
			: getActiveSubmitLabel(currentStatus);
	}

	function applyServerFieldErrors(fieldErrors) {
		if (!fieldErrors || typeof fieldErrors !== 'object') return null;
		const map = [
			['fullName', nameInput, nameErr, false],
			['phone', phoneInput, phoneErr, false],
			['email', emailInput, emailErr, false],
			['listingAddress', addressInput, addressErr, true],
			['notes', notesInput, notesErr, true],
			['smsConsent', consentInput, consentErr, false],
		];
		let firstInvalid = null;
		for (const [key, input, errEl, isOptional] of map) {
			if (typeof fieldErrors[key] === 'string' && fieldErrors[key]) {
				if (isOptional && optionalDetails) {
					optionalDetails.open = true;
				}
				setFieldError(input, errEl, fieldErrors[key]);
				if (!firstInvalid && input) firstInvalid = input;
			}
		}
		if (typeof fieldErrors.turnstileToken === 'string' && fieldErrors.turnstileToken) {
			turnstile.setError(fieldErrors.turnstileToken);
		}
		return firstInvalid;
	}

	const fieldErrorPairs = [
		[nameInput, nameErr, 'input'],
		[phoneInput, phoneErr, 'input'],
		[emailInput, emailErr, 'input'],
		[addressInput, addressErr, 'input'],
		[notesInput, notesErr, 'input'],
		[consentInput, consentErr, 'change'],
	];
	for (const [input, errEl, eventName] of fieldErrorPairs) {
		if (!input) continue;
		input.addEventListener(eventName, () => {
			if (input.getAttribute('aria-invalid') === 'true' || (errEl && !errEl.hidden)) {
				clearFieldError(input, errEl);
			}
		});
	}

	form.addEventListener('input', () => {
		idempotencyKey = generateIdempotencyKey(win);
	});
	form.addEventListener('change', () => {
		idempotencyKey = generateIdempotencyKey(win);
	});

	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		clearErrors();

		const latestStatus = renderQuietHours();
		const fullName = nameInput.value.trim();
		const phoneE164 = normalizePhone(phoneInput.value);
		const email = emailInput.value.trim();
		const listingAddress = addressInput ? addressInput.value.trim() : '';
		const notes = notesInput.value.trim();
		const consented = consentInput.checked;

		const problems = [];
		let firstInvalid = null;

		if (!fullName) {
			const msg = 'Please enter your full name.';
			setFieldError(nameInput, nameErr, msg);
			problems.push(msg);
			firstInvalid = firstInvalid || nameInput;
		}

		if (!phoneE164) {
			setFieldError(phoneInput, phoneErr, PHONE_VALIDATION_MESSAGE);
			problems.push(PHONE_VALIDATION_MESSAGE);
			firstInvalid = firstInvalid || phoneInput;
		}

		if (!isValidEmail(email)) {
			const msg = 'Please enter a valid email address.';
			setFieldError(emailInput, emailErr, msg);
			problems.push(msg);
			firstInvalid = firstInvalid || emailInput;
		}

		if (!consented) {
			const msg =
				'Please check the SMS consent box to receive the live demo text, or email contact@trusslabs.org directly for brokerage inquiries without SMS.';
			setFieldError(consentInput, consentErr, msg);
			problems.push(msg);
			firstInvalid = firstInvalid || consentInput;
		}

		const turnstileCheck = turnstile.validateBeforeSubmit();
		if (!turnstileCheck.ok) {
			problems.push(turnstileCheck.error);
		}

		if (problems.length > 0) {
			banner.textContent = 'Please fix ' +
				problems.length +
				' validation ' +
				(problems.length === 1 ? 'issue' : 'issues') +
				' before continuing.';
			banner.hidden = false;
			if (firstInvalid) firstInvalid.focus();
			return;
		}

		setSubmitting(true);
		let response;
		let data = null;
		try {
			response = await fetchImpl('/api/sms-demo', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					fullName,
					phone: phoneE164,
					email,
					listingAddress,
					notes,
					smsConsent: consented === true,
					idempotencyKey,
					turnstileToken: turnstileCheck.token,
					consentRef: win.location.origin + win.location.pathname + '#tcpa-sms-opt-in-v1',
				}),
			});
			try {
				data = await response.json();
			} catch {
				data = null;
			}
		} catch {
			setSubmitting(false);
			turnstile.reset();
			banner.textContent =
				'Unable to send your request right now. Please check your connection and try again, or email contact@trusslabs.org.';
			banner.hidden = false;
			return;
		}

		setSubmitting(false);
		turnstile.reset();

		if (!response.ok || !data || data.ok !== true) {
			const firstServerInvalid = applyServerFieldErrors(data && data.fieldErrors);
			banner.textContent = (data && typeof data.error === 'string' && data.error) ||
				'Unable to submit your SMS demo request right now. Please try again or email contact@trusslabs.org.';
			banner.hidden = false;
			if (firstServerInvalid) firstServerInvalid.focus();
			return;
		}

		const timestamp = (typeof data.consentAt === 'string' && data.consentAt) ||
			now().toISOString();
		const displayPhone = (typeof data.phoneE164 === 'string' && data.phoneE164) || phoneE164;
		const replayed = data.replayed === true;

		if (confirmEyebrow) {
			if (replayed) {
				confirmEyebrow.textContent = 'Already Received';
			} else if (latestStatus.isBusinessHours) {
				confirmEyebrow.textContent = 'Live SMS Sent';
			} else {
				confirmEyebrow.textContent = 'Demo Queued for 9:00 AM ET';
			}
		}

		if (confirmHeading) {
			if (replayed) {
				confirmHeading.textContent = latestStatus.isBusinessHours
					? 'Your live SMS demo is already on its way.'
					: 'Your SMS demo is already queued for ' + latestStatus.nextSendLabel + '.';
			} else if (latestStatus.isBusinessHours) {
				confirmHeading.textContent = 'Check your phone. Your demo text is on its way.';
			} else {
				confirmHeading.textContent = 'Demo queued for ' + latestStatus.nextSendLabel + '.';
			}
		}

		if (confirmBody) {
			const deliveryNote = latestStatus.isBusinessHours
				? 'Truss Labs Demo Realty is texting you now as a simulated homebuyer inquiry.'
				: 'Because TCPA quiet hours (8:00 PM to 9:00 AM ET) are active right now, Truss Labs Demo Realty will send your simulated homebuyer inquiry ' +
					latestStatus.nextSendLabel +
					'.';
			const prefix = replayed
				? 'We already received this request, so we did not send a duplicate message. '
				: 'Your explicit opt-in has been recorded. ';
			confirmBody.textContent = prefix +
				deliveryNote +
				' Reply to the text to qualify and book a sample showing time live. Need help? Email contact@trusslabs.org.';
		}

		if (confirmName) confirmName.textContent = fullName;
		if (confirmPhone) confirmPhone.textContent = displayPhone;
		if (confirmEmail) confirmEmail.textContent = email;
		if (confirmConsent) confirmConsent.textContent = 'Yes (' + timestamp + ')';

		if (confirmAddress && confirmAddressWrap) {
			if (listingAddress) {
				confirmAddress.textContent = listingAddress;
				confirmAddressWrap.hidden = false;
			} else {
				confirmAddress.textContent = '';
				confirmAddressWrap.hidden = true;
			}
		}

		if (confirmNotes && confirmNotesWrap) {
			if (notes) {
				confirmNotes.textContent = notes;
				confirmNotesWrap.hidden = false;
			} else {
				confirmNotes.textContent = '';
				confirmNotesWrap.hidden = true;
			}
		}

		if (confirmMailto) {
			const subject = 'Brokerage Inquiry: Truss Labs Speed-to-Lead AI';
			const lines = [
				'Hi Truss Labs,',
				'',
				'I tried the live interactive SMS demo and would like to discuss deploying Speed-to-Lead AI for my brokerage.',
				'',
				'Name: ' + fullName,
				'Email: ' + email,
				'Phone: ' + displayPhone,
			];
			confirmMailto.setAttribute(
				'href',
				'mailto:contact@trusslabs.org?subject=' +
					encodeURIComponent(subject) +
					'&body=' +
					encodeURIComponent(lines.join('\n')),
			);
		}

		form.hidden = true;
		confirmation.hidden = false;
		confirmation.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
	});

	if (resetBtn) {
		resetBtn.addEventListener('click', () => {
			form.reset();
			consentInput.checked = false;
			idempotencyKey = generateIdempotencyKey(win);
			turnstile.reset();
			clearErrors();
			if (optionalDetails) optionalDetails.open = false;
			renderQuietHours();
			confirmation.hidden = true;
			form.hidden = false;
			nameInput.focus();
		});
	}

	return {
		renderQuietHours,
		stop() {
			if (refreshTimer !== null && typeof win.clearInterval === 'function') {
				win.clearInterval(refreshTimer);
			}
		},
	};
}
