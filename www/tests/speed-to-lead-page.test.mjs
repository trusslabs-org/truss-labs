import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preview as astroPreview } from 'astro';
import {
	BUSINESS_HOURS_END_ET,
	BUSINESS_HOURS_START_ET,
	getEasternTimeParts,
	getQuietHoursStatus,
	QUIET_HOURS_TIME_ZONE,
} from '../src/lib/quiet-hours.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WWW_DIR = join(__dirname, '..');
const DIST_DIR = join(WWW_DIR, 'dist');
const CLIENT_MODULE_PATH = join(WWW_DIR, 'src', 'lib', 'speed-to-lead-client.mjs');

function readDistFile(relPath) {
	const fullPath = join(DIST_DIR, relPath);
	assert.equal(existsSync(fullPath), true, `Expected built file to exist: ${relPath}`);
	return readFileSync(fullPath, 'utf8');
}

function normalizeText(html) {
	return html
		.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
		.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
		.replace(/<[^>]+>/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/&ldquo;|&rdquo;/g, '"')
		.replace(/&lsquo;|&rsquo;/g, "'")
		.replace(/&copy;/g, '©')
		.replace(/\s+/g, ' ')
		.replace(/\s+([.,;:!?])/g, '$1')
		.trim();
}

function collectPageCss(html) {
	const chunks = (html.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) || []).slice();
	for (const match of html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/gi)) {
		const href = match[1];
		if (href.startsWith('/')) {
			chunks.push(readDistFile(href.slice(1)));
		}
	}
	return chunks.join('\n');
}

function collectPageScripts(html) {
	const chunks = [];
	for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
		const attrs = match[1] || '';
		const body = match[2] || '';
		const srcMatch = attrs.match(/\bsrc="([^"]+)"/i);
		if (srcMatch && srcMatch[1].startsWith('/')) {
			chunks.push(readDistFile(srcMatch[1].slice(1)));
		} else if (body.trim()) {
			chunks.push(body);
		}
	}
	return chunks.join('\n');
}

describe('quiet-hours helper (America/New_York EST/EDT)', () => {
	it('exports expected business-hours constants', () => {
		assert.equal(QUIET_HOURS_TIME_ZONE, 'America/New_York');
		assert.equal(BUSINESS_HOURS_START_ET, 9);
		assert.equal(BUSINESS_HOURS_END_ET, 20);
	});

	it('evaluates EST boundaries accurately (UTC-5 in January)', () => {
		const cases = [
			{
				iso: '2026-01-15T07:15:00Z', // 2:15 AM EST
				hourET: 2,
				currentTimeET: '2:15 AM',
				isBusinessHours: false,
				state: 'quiet',
				nextSendLabel: 'today at 9:00 AM ET',
			},
			{
				iso: '2026-01-15T13:59:00Z', // 8:59 AM EST
				hourET: 8,
				currentTimeET: '8:59 AM',
				isBusinessHours: false,
				state: 'quiet',
				nextSendLabel: 'today at 9:00 AM ET',
			},
			{
				iso: '2026-01-15T14:00:00Z', // 9:00 AM EST
				hourET: 9,
				currentTimeET: '9:00 AM',
				isBusinessHours: true,
				state: 'open',
				nextSendLabel: 'right away',
			},
			{
				iso: '2026-01-16T00:59:00Z', // 7:59 PM EST
				hourET: 19,
				currentTimeET: '7:59 PM',
				isBusinessHours: true,
				state: 'open',
				nextSendLabel: 'right away',
			},
			{
				iso: '2026-01-16T01:00:00Z', // 8:00 PM EST
				hourET: 20,
				currentTimeET: '8:00 PM',
				isBusinessHours: false,
				state: 'quiet',
				nextSendLabel: 'tomorrow at 9:00 AM ET',
			},
			{
				iso: '2026-01-16T04:45:00Z', // 11:45 PM EST
				hourET: 23,
				currentTimeET: '11:45 PM',
				isBusinessHours: false,
				state: 'quiet',
				nextSendLabel: 'tomorrow at 9:00 AM ET',
			},
		];

		for (const c of cases) {
			assert.deepEqual(getQuietHoursStatus(new Date(c.iso)), {
				isBusinessHours: c.isBusinessHours,
				state: c.state,
				hourET: c.hourET,
				currentTimeET: c.currentTimeET,
				nextSendLabel: c.nextSendLabel,
			});
		}
	});

	it('evaluates EDT boundaries accurately (UTC-4 in July)', () => {
		const cases = [
			{
				iso: '2026-07-15T06:15:00Z', // 2:15 AM EDT
				hourET: 2,
				currentTimeET: '2:15 AM',
				isBusinessHours: false,
				state: 'quiet',
				nextSendLabel: 'today at 9:00 AM ET',
			},
			{
				iso: '2026-07-15T12:59:00Z', // 8:59 AM EDT
				hourET: 8,
				currentTimeET: '8:59 AM',
				isBusinessHours: false,
				state: 'quiet',
				nextSendLabel: 'today at 9:00 AM ET',
			},
			{
				iso: '2026-07-15T13:00:00Z', // 9:00 AM EDT
				hourET: 9,
				currentTimeET: '9:00 AM',
				isBusinessHours: true,
				state: 'open',
				nextSendLabel: 'right away',
			},
			{
				iso: '2026-07-15T23:59:00Z', // 7:59 PM EDT
				hourET: 19,
				currentTimeET: '7:59 PM',
				isBusinessHours: true,
				state: 'open',
				nextSendLabel: 'right away',
			},
			{
				iso: '2026-07-16T00:00:00Z', // 8:00 PM EDT
				hourET: 20,
				currentTimeET: '8:00 PM',
				isBusinessHours: false,
				state: 'quiet',
				nextSendLabel: 'tomorrow at 9:00 AM ET',
			},
			{
				iso: '2026-07-16T03:45:00Z', // 11:45 PM EDT
				hourET: 23,
				currentTimeET: '11:45 PM',
				isBusinessHours: false,
				state: 'quiet',
				nextSendLabel: 'tomorrow at 9:00 AM ET',
			},
		];

		for (const c of cases) {
			assert.deepEqual(getQuietHoursStatus(new Date(c.iso)), {
				isBusinessHours: c.isBusinessHours,
				state: c.state,
				hourET: c.hourET,
				currentTimeET: c.currentTimeET,
				nextSendLabel: c.nextSendLabel,
			});
		}

		// Midnight safeguard (00:05 EDT)
		assert.deepEqual(getEasternTimeParts(new Date('2026-07-16T04:05:00Z')), {
			hour: 0,
			minute: 5,
			currentTimeET: '12:05 AM',
		});
	});
});

describe('Dedicated real-estate /speed-to-lead route', () => {
	it('builds dist/speed-to-lead/index.html alongside intact dist/sms-demo/index.html', () => {
		assert.equal(existsSync(join(DIST_DIR, 'speed-to-lead', 'index.html')), true);
		assert.equal(existsSync(join(DIST_DIR, 'sms-demo', 'index.html')), true);
		assert.equal(existsSync(join(DIST_DIR, 'privacy', 'index.html')), true);
		assert.equal(existsSync(join(DIST_DIR, 'terms', 'index.html')), true);
	});

	it('uses dedicated non-monospace sans-serif layout with zero developer shell branding', () => {
		const html = readDistFile('speed-to-lead/index.html');
		const css = collectPageCss(html);
		const headerMatch = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/i);
		assert.ok(headerMatch, 'Expected <header> on /speed-to-lead');
		const headerHtml = headerMatch[0];

		assert.match(html, /data-layout="speed-to-lead"/i);
		assert.equal((html.match(/<main\b/gi) || []).length, 1);

		assert.match(
			html,
			/fonts\.googleapis\.com\/css2\?[^"]*family=Inter/i,
			'Expected Inter body font link',
		);
		assert.match(
			html,
			/fonts\.googleapis\.com\/css2\?[^"]*Plus\+Jakarta\+Sans/i,
			'Expected Plus Jakarta Sans display font link',
		);
		assert.ok(css.includes('Plus Jakarta Sans'), 'Expected Plus Jakarta Sans in built CSS');
		assert.ok(css.includes('Inter'), 'Expected Inter in built CSS');

		for (
			const forbiddenFontUrl of [
				'family=Fraunces',
				'Source+Sans+3',
				'Space+Grotesk',
				'JetBrains+Mono',
			]
		) {
			assert.equal(
				html.includes(forbiddenFontUrl),
				false,
				`HTML must not load forbidden font ${forbiddenFontUrl}`,
			);
		}
		for (
			const forbidden of [
				'JetBrains Mono',
				'font-mono',
				'--font-mono',
				'Fraunces',
				'Source Sans 3',
				'Space Grotesk',
			]
		) {
			assert.equal(html.includes(forbidden), false, `HTML must not contain ${forbidden}`);
			assert.equal(css.includes(forbidden), false, `CSS must not contain ${forbidden}`);
		}

		assert.equal(
			html.includes('Browser-edge governance on infrastructure you control'),
			false,
			'Must not render developer tagline on /speed-to-lead',
		);
		for (const navLabel of ['>Blog<', '>Governance<', '>Source<']) {
			assert.equal(
				headerHtml.includes(navLabel),
				false,
				`Header must not include developer nav item ${navLabel}`,
			);
		}
		assert.ok(headerHtml.includes('Speed-to-Lead AI'));
		assert.ok(headerHtml.includes('Book for your brokerage'));
		assert.equal(
			headerHtml.includes('<svg'),
			false,
			'Header must not contain decorative lightning-bolt SVG logo',
		);
		assert.equal(
			headerHtml.includes('stl-btn-primary'),
			false,
			'Header CTA must be a secondary control, not a filled primary button',
		);
	});

	it('contains zero em-dashes in rendered HTML, CSS, and bundled client script', () => {
		const html = readDistFile('speed-to-lead/index.html');
		const css = collectPageCss(html);
		const scripts = collectPageScripts(html);
		const clientSrc = readFileSync(CLIENT_MODULE_PATH, 'utf8');

		assert.equal(html.includes('\u2014'), false, 'HTML must contain zero em-dashes');
		assert.equal(css.includes('\u2014'), false, 'CSS must contain zero em-dashes');
		assert.equal(scripts.includes('\u2014'), false, 'Bundled JS must contain zero em-dashes');
		assert.equal(clientSrc.includes('\u2014'), false, 'Client source must contain zero em-dashes');
	});

	it('includes product proof points, brokerage CTAs, and 16:9 walkthrough video without autoplay', () => {
		const html = readDistFile('speed-to-lead/index.html');
		const text = normalizeText(html);

		for (
			const proof of [
				'Sub-60s Response',
				'Live Cal.com Slot Pulling',
				'TCPA Compliance & Quiet Hours',
			]
		) {
			assert.ok(text.includes(proof), `Missing product proof heading: ${proof}`);
		}

		assert.match(html, /href="#try-demo"[^>]*>[\s\S]*?Try the live SMS demo/i);
		assert.match(html, /id="brokerage-cta"/i);
		assert.match(html, /id="confirm-mailto"[^>]*href="mailto:contact@trusslabs\.org/i);

		const videoMatch = html.match(/<video\b[^>]*>[\s\S]*?<\/video>/i);
		assert.ok(videoMatch, 'Expected <video> element');
		const openTag = videoMatch[0].match(/<video\b[^>]*>/i)?.[0] || '';
		assert.match(openTag, /\bcontrols\b/i);
		assert.match(openTag, /\bplaysinline\b/i);
		assert.match(openTag, /\bpreload="metadata"/i);
		assert.match(openTag, /\bposter="\/media\/speed-to-lead-demo-poster\.webp\?v=2"/i);
		assert.equal(/\bautoplay\b/i.test(openTag), false, 'Video must not autoplay');
		assert.match(videoMatch[0], /src="\/media\/speed-to-lead-demo-16x9\.mp4\?v=2"/i);
		assert.match(videoMatch[0], /href="\/media\/speed-to-lead-demo-16x9\.mp4\?v=2"/i);
	});

	it('enforces gwevans/skills deslop-ui rules on the restored dark /speed-to-lead page', () => {
		const html = readDistFile('speed-to-lead/index.html');
		const css = collectPageCss(html);
		const clientSrc = readFileSync(CLIENT_MODULE_PATH, 'utf8');
		const bodyHtml = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] || html;
		const bodyText = normalizeText(bodyHtml);

		// Reverted Brooklyn Architectural Broadsheet tokens/elements must be gone
		for (
			const reverted of [
				'#f7f5f0',
				'#181715',
				'#a63a17',
				'stl-ledger',
				'stl-transcript',
				'stl-sheet',
				'stl-brokerage-band',
				'stl-kicker',
				'stl-masthead',
				'stl-btn-ink',
				'stl-colophon',
				'confirm-eyebrow',
				'Sample buyer SMS dispatch transcript',
				'LIVE NOW',
				'QUIET HOURS',
			]
		) {
			assert.equal(
				html.includes(reverted),
				false,
				`HTML must not contain reverted token: ${reverted}`,
			);
			assert.equal(
				css.includes(reverted),
				false,
				`CSS must not contain reverted token: ${reverted}`,
			);
			assert.equal(
				clientSrc.includes(reverted),
				false,
				`Client script must not contain reverted token: ${reverted}`,
			);
		}

		// deslop-ui bans: gradients, blurs, glows, pulsing dots, left accent borders, all-caps, pills
		const cssSrc = readFileSync(join(WWW_DIR, 'src', 'styles', 'speed-to-lead.css'), 'utf8');
		for (
			const slop of [
				'radial-gradient',
				'linear-gradient',
				'backdrop-blur',
				'backdrop-filter',
				'bg-gradient-to-',
				'border-left:',
				'rounded-full',
				'rounded-2xl',
				'rounded-3xl',
				'stl-quiet-dot',
				'text-transform:uppercase',
				'text-transform: uppercase',
				'Jane Doe',
				'John Doe',
				'jane@example.com',
			]
		) {
			assert.equal(html.includes(slop), false, `HTML must not contain slop tell: ${slop}`);
			assert.equal(css.includes(slop), false, `CSS must not contain slop tell: ${slop}`);
		}
		assert.equal(
			cssSrc.includes('box-shadow'),
			false,
			'Source speed-to-lead.css must not declare box-shadow glows or shadows',
		);
		const activeShadows = [...css.matchAll(/box-shadow\s*:\s*([^;}\n]+)/gi)]
			.map((m) => m[1].trim().toLowerCase())
			.filter((val) => val !== 'none');
		assert.deepEqual(
			activeShadows,
			[],
			`Built CSS must not contain active box-shadow: ${activeShadows}`,
		);

		// No Tailwind uppercase class, zero-padded numbering, or visible separator characters
		assert.equal(
			/\bclass="[^"]*\buppercase\b[^"]*"/.test(bodyHtml),
			false,
			'Body HTML must not use uppercase all-caps utility class',
		);
		for (const padded of ['>01<', '>02<', '>03<']) {
			assert.equal(
				bodyHtml.includes(padded),
				false,
				`Body HTML must not use zero-padded numbering ${padded}`,
			);
		}
		assert.equal(
			bodyText.includes('\u00b7'),
			false,
			'Visible text must not contain middot separators',
		);
		assert.equal(bodyText.includes(' | '), false, 'Visible text must not contain pipe separators');
		assert.equal(
			bodyHtml.includes('&middot;'),
			false,
			'Body HTML must not contain &middot; separators',
		);

		// Restored dark palette and accessibility rules
		for (
			const token of [
				'#060e16',
				'#0c1622',
				'#14b8a6',
				'color-scheme:dark',
				'prefers-reduced-motion',
				'forced-colors:active',
			]
		) {
			assert.ok(
				css.toLowerCase().includes(token.toLowerCase()) ||
					css.toLowerCase().replace(/\s+/g, '').includes(token.toLowerCase().replace(/\s+/g, '')),
				`Built CSS missing dark deslop-ui token/rule: ${token}`,
			);
		}

		// Hero primary CTA has no decorative arrow SVG
		const heroCtaMatch = html.match(
			/<a\b[^>]*href="#try-demo"[^>]*class="stl-btn-primary[\s\S]*?<\/a>/i,
		);
		assert.ok(heroCtaMatch, 'Expected hero primary CTA');
		assert.equal(
			heroCtaMatch[0].includes('<svg'),
			false,
			'Hero primary CTA must not contain arrow SVG',
		);

		// Dark-themed Turnstile widget preserved from 6bde76a
		const turnstileTag = html.match(/<div\b[^>]*id="turnstile-widget"[^>]*>/i)?.[0] || '';
		assert.ok(turnstileTag, 'Expected #turnstile-widget');
		assert.match(turnstileTag, /\bdata-turnstile-theme="dark"/i);

		// Tooltip-based input hints (zero permanent visible <p> sublabels under #phone / #email)
		for (const tipId of ['tip-phone', 'tip-email']) {
			const tipMatch = html.match(
				new RegExp(`<span\\b[^>]*id="${tipId}"[^>]*role="tooltip"[^>]*>`, 'i'),
			);
			assert.ok(tipMatch, `Expected accessible tooltip #${tipId} with role="tooltip"`);
		}
		assert.equal(
			html.includes('id="phone-helper"'),
			false,
			'Must not render permanent phone sublabel',
		);
		assert.equal(
			html.includes('id="email-helper"'),
			false,
			'Must not render permanent email sublabel',
		);

		// Exception-only quiet-hours badge starts hidden in HTML and toggles in client script
		const badgeTag = html.match(/<span\b[^>]*id="quiet-hours-badge"[^>]*>/i)?.[0] || '';
		assert.ok(badgeTag, 'Expected #quiet-hours-badge');
		assert.match(badgeTag, /\bhidden\b/i, '#quiet-hours-badge must start hidden during open hours');
		assert.ok(
			clientSrc.includes('quietBadge.hidden = true'),
			'Client must hide badge in open hours',
		);
		assert.ok(
			clientSrc.includes('quietBadge.hidden = false'),
			'Client must show badge in quiet hours',
		);
		assert.ok(
			clientSrc.includes("'Quiet hours'"),
			'Client must use sentence-case Quiet hours badge',
		);
		assert.ok(clientSrc.includes('clearFieldError'), 'Client must clear field errors on edit');

		// Form accessibility: every form control has aria-describedby pointing to real DOM IDs
		for (
			const [fieldId, expectedErrorId] of [
				['full-name', 'error-full-name'],
				['phone', 'error-phone'],
				['email', 'error-email'],
				['listing-address', 'error-listing-address'],
				['notes', 'error-notes'],
				['sms-consent', 'error-sms-consent'],
			]
		) {
			const tagMatch = html.match(
				new RegExp(`<(?:input|textarea)\\b[^>]*id="${fieldId}"[^>]*>`, 'i'),
			);
			assert.ok(tagMatch, `Expected control #${fieldId}`);
			const descMatch = tagMatch[0].match(/\baria-describedby="([^"]+)"/i);
			assert.ok(descMatch, `Control #${fieldId} must define aria-describedby`);
			const refs = descMatch[1].trim().split(/\s+/);
			assert.ok(
				refs.includes(expectedErrorId),
				`Control #${fieldId} aria-describedby must include ${expectedErrorId}`,
			);
			for (const refId of refs) {
				assert.match(
					html,
					new RegExp(`\\bid="${refId}"`),
					`Control #${fieldId} aria-describedby references missing #${refId}`,
				);
			}
		}

		assert.match(css, /min-height:\s*44px/i, 'Controls must enforce >= 44px touch target height');
	});

	it('reduces form friction and places #quiet-hours-notice directly above #sms-submit-btn', () => {
		const html = readDistFile('speed-to-lead/index.html');
		const text = normalizeText(html);
		const clientSrc = readFileSync(CLIENT_MODULE_PATH, 'utf8');

		// Plain human-friendly phone helper, zero E.164 jargon
		assert.ok(text.includes('US mobile number, for example 555-234-5678.'));
		assert.equal(/E\.164/i.test(text), false, 'Page copy must not use E.164 jargon');
		assert.equal(
			/E\.164/i.test(clientSrc),
			false,
			'Client validation messages must not use E.164 jargon',
		);

		// Email helper clarifies calendar invite purpose
		assert.ok(
			text.includes(
				'Used to send your sample calendar invite when you book a showing time in the demo.',
			),
		);

		// Optional listingAddress & notes collapsed inside <details id="optional-context-details">
		const detailsMatch = html.match(
			/<details\b[^>]*id="optional-context-details"[^>]*>([\s\S]*?)<\/details>/i,
		);
		assert.ok(detailsMatch, 'Expected <details id="optional-context-details">');
		const openTag = html.match(/<details\b[^>]*id="optional-context-details"[^>]*>/i)?.[0] || '';
		assert.equal(/\bopen\b/i.test(openTag), false, 'Optional context details must start closed');
		assert.match(detailsMatch[1], /name="listingAddress"/i);
		assert.match(detailsMatch[1], /name="notes"/i);

		// #quiet-hours-notice must appear before #sms-submit-btn inside #sms-demo-form
		const formMatch = html.match(/<form\b[^>]*id="sms-demo-form"[^>]*>([\s\S]*?)<\/form>/i);
		assert.ok(formMatch, 'Expected #sms-demo-form');
		const quietIdx = formMatch[1].indexOf('id="quiet-hours-notice"');
		const submitIdx = formMatch[1].indexOf('id="sms-submit-btn"');
		assert.ok(quietIdx !== -1, 'Expected #quiet-hours-notice inside form');
		assert.ok(submitIdx !== -1, 'Expected #sms-submit-btn inside form');
		assert.ok(quietIdx < submitIdx, '#quiet-hours-notice must appear before #sms-submit-btn');
	});

	it('preserves full A2P 10DLC / TCPA compliance and safe same-origin client script', () => {
		const html = readDistFile('speed-to-lead/index.html');
		const text = normalizeText(html);
		const bundledJs = collectPageScripts(html);
		const clientSrc = readFileSync(CLIENT_MODULE_PATH, 'utf8');

		const consentTag = html.match(/<input\b[^>]*id="sms-consent"[^>]*>/i)?.[0] || '';
		assert.ok(consentTag, 'Expected #sms-consent checkbox');
		assert.match(consentTag, /\btype="checkbox"/i);
		assert.match(consentTag, /\bname="smsConsent"/i);
		assert.equal(/\bchecked\b/i.test(consentTag), false, 'Consent checkbox must be unchecked');

		const requiredDisclosure =
			'I agree to receive conversational SMS messages from Truss Labs Inc. for real estate inquiry follow-up, live product demos, and appointment scheduling. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, HELP for help.';
		assert.ok(text.includes(requiredDisclosure), 'Missing verbatim CTIA consent disclosure');
		assert.ok(text.includes('not required as a condition of purchase'));
		assert.ok(
			text.includes(
				'No mobile information will be shared with third parties or affiliates for marketing or promotional purposes.',
			),
			'Missing verbatim no-third-party-sharing clause',
		);
		assert.ok(
			text.includes('Wireless carriers are not liable for delayed or undelivered messages.'),
		);

		assert.match(html, /href="\/privacy"[^>]*>\s*Privacy Policy\s*<\/a>/i);
		assert.match(html, /href="\/terms"[^>]*>\s*Terms of Service\s*<\/a>/i);

		// Client script hygiene
		assert.ok(bundledJs.includes('/api/sms-demo'), 'Expected bundled JS to call /api/sms-demo');
		const clientCodeOnly = clientSrc
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.replace(/\/\/[^\n]*/g, '');
		assert.equal(
			/\b(?:import|from|require)\b[^\n;]*sms-lead/i.test(clientCodeOnly),
			false,
			'Client module must not import server sms-lead.mjs',
		);
		for (const script of [bundledJs, clientCodeOnly]) {
			assert.equal(/\bXMLHttpRequest\b/i.test(script), false);
			assert.equal(/SPEED_TO_LEAD/i.test(script), false);
			assert.equal(/x-lead-signature/i.test(script), false);
			assert.equal(/crypto\.subtle|HMAC/i.test(script), false);
			assert.equal(/webhooks\/leads/i.test(script), false);
			assert.equal(/\.checked\s*=\s*(?:true|!0)\b/i.test(script), false);
		}
	});

	it('serves GET /speed-to-lead with HTTP 200 via Astro preview server', async () => {
		const previewSrv = await astroPreview({
			root: WWW_DIR,
			logLevel: 'silent',
			server: { host: '127.0.0.1', port: 0 },
		});

		try {
			const addr = previewSrv.server.address();
			assert.ok(addr && typeof addr === 'object');
			const res = await fetch(`http://127.0.0.1:${addr.port}/speed-to-lead`);
			assert.equal(res.status, 200);
			const body = await res.text();
			assert.match(body, /data-layout="speed-to-lead"/i);
			assert.match(body, /id="sms-demo-form"/i);
		} finally {
			await previewSrv.stop();
		}
	});
});
