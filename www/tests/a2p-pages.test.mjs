import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = join(__dirname, '..', 'dist');

function readDistPage(relPath) {
	const fullPath = join(DIST_DIR, relPath);
	assert.equal(existsSync(fullPath), true, `Expected built page to exist: ${relPath}`);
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

function countMainTags(html) {
	return (html.match(/<main\b/gi) || []).length;
}

describe('A2P 10DLC compliance pages (trusslabs.org)', () => {
	it('builds index, /privacy, /terms, and /sms-demo output files', () => {
		for (const page of [
			'index.html',
			'privacy/index.html',
			'terms/index.html',
			'sms-demo/index.html',
		]) {
			assert.equal(
				existsSync(join(DIST_DIR, page)),
				true,
				`Missing built route: dist/${page}`
			);
		}
	});

	it('links /privacy, /terms, and /sms-demo in the homepage footer', () => {
		const html = readDistPage('index.html');
		const footerMatch = html.match(/<footer\b[\s\S]*?<\/footer>/i);
		assert.ok(footerMatch, 'Expected a <footer> element on homepage');
		const footerHtml = footerMatch[0];

		assert.match(footerHtml, /href="\/privacy"[^>]*>\s*Privacy Policy\s*<\/a>/i);
		assert.match(footerHtml, /href="\/terms"[^>]*>\s*Terms of Service\s*<\/a>/i);
		assert.match(footerHtml, /href="\/sms-demo"[^>]*>\s*SMS Demo &amp; Opt-In\s*<\/a>/i);
	});

	it('renders /privacy with the verbatim TCR/CTIA mobile-data non-sharing clause', () => {
		const html = readDistPage('privacy/index.html');
		assert.equal(countMainTags(html), 1, 'Should not nest a second <main> element');

		const text = normalizeText(html);
		assert.ok(text.includes('Truss Labs Inc.'), 'Missing entity name Truss Labs Inc.');
		assert.ok(text.includes('Brooklyn, NY'), 'Missing location Brooklyn, NY');
		assert.ok(text.includes('contact@trusslabs.org'), 'Missing contact email');

		const requiredClause =
			'No mobile information will be shared with third parties or affiliates for marketing or promotional purposes. All other categories exclude text messaging originator opt-in data and consent; this information will not be shared with any third parties, except with service providers strictly necessary to transmit and deliver SMS messages.';
		assert.ok(
			text.includes(requiredClause),
			`Missing verbatim mobile information non-sharing clause in /privacy`
		);

		assert.match(html, /href="\/terms"/i, 'Expected cross-link to /terms');
		assert.match(html, /href="\/sms-demo"/i, 'Expected cross-link to /sms-demo');
	});

	it('renders /terms with all required TCR/CTIA SMS disclosures', () => {
		const html = readDistPage('terms/index.html');
		assert.equal(countMainTags(html), 1, 'Should not nest a second <main> element');

		const text = normalizeText(html);
		const requiredPhrases = [
			'Truss Labs Inc.',
			'Brooklyn, NY',
			'State of New York',
			'SMS / Text Messaging Terms',
			'conversational SMS follow-up',
			'https://trusslabs.org/sms-demo',
			'Message frequency varies based on your inquiry and scheduling conversation.',
			'Message and data rates may apply.',
			'Reply STOP at any time to opt out and stop receiving SMS messages.',
			'Reply HELP for help, or email contact@trusslabs.org.',
			'Wireless carriers are not liable for delayed or undelivered messages.',
			'contact@trusslabs.org',
		];

		for (const phrase of requiredPhrases) {
			assert.ok(text.includes(phrase), `Missing required disclosure in /terms: ${phrase}`);
		}

		assert.match(html, /href="\/privacy"/i, 'Expected link to /privacy');
		assert.match(html, /href="\/sms-demo"/i, 'Expected link to /sms-demo');
	});

	it('renders /sms-demo with required fields, CTIA disclosure, links, unchecked consent, and safe same-origin /api/sms-demo submission', () => {
		const html = readDistPage('sms-demo/index.html');
		assert.equal(countMainTags(html), 1, 'Should not nest a second <main> element');

		// Required form controls
		assert.match(html, /<input[^>]*name="fullName"[^>]*type="text"|<input[^>]*type="text"[^>]*name="fullName"/i);
		assert.match(html, /<input[^>]*name="phone"[^>]*type="tel"|<input[^>]*type="tel"[^>]*name="phone"/i);
		assert.match(html, /<input[^>]*name="email"[^>]*type="email"|<input[^>]*type="email"[^>]*name="email"/i);
		assert.match(html, /<input[^>]*name="listingAddress"[^>]*type="text"|<input[^>]*type="text"[^>]*name="listingAddress"/i);
		assert.match(html, /<textarea[^>]*name="notes"/i);

		// Consent checkbox must exist and MUST NOT have a checked attribute
		const consentTagMatch = html.match(/<input\b[^>]*id="sms-consent"[^>]*>/i);
		assert.ok(consentTagMatch, 'Expected consent checkbox #sms-consent');
		const consentTag = consentTagMatch[0];
		assert.match(consentTag, /\btype="checkbox"/i, 'Consent control must be a checkbox');
		assert.match(consentTag, /\bname="smsConsent"/i, 'Consent control must be named smsConsent');
		assert.equal(
			/\bchecked\b/i.test(consentTag),
			false,
			'SMS consent checkbox must NOT be pre-checked in HTML'
		);

		// Verbatim CTIA disclosure text
		const text = normalizeText(html);
		const requiredConsentDisclosure =
			'I agree to receive conversational SMS messages from Truss Labs Inc. for real estate inquiry follow-up, live product demos, and appointment scheduling. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, HELP for help.';
		assert.ok(
			text.includes(requiredConsentDisclosure),
			'Missing verbatim CTIA consent disclosure on /sms-demo'
		);
		assert.ok(text.includes('not required as a condition of purchase'));

		// Direct links to Privacy Policy and Terms of Service adjacent to consent
		assert.match(html, /href="\/privacy"[^>]*>\s*Privacy Policy\s*<\/a>/i);
		assert.match(html, /href="\/terms"[^>]*>\s*Terms of Service\s*<\/a>/i);

		// Confirmation CTA must override Layout.astro's unlayered global `a` color rule
		const mailtoTagMatch = html.match(/<a\b[^>]*id="confirm-mailto"[^>]*>/i);
		assert.ok(mailtoTagMatch, 'Expected confirmation CTA #confirm-mailto');
		assert.match(
			mailtoTagMatch[0],
			/\btext-bg!/,
			'Confirmation CTA #confirm-mailto must use text-bg! to override unlayered global a color'
		);
		assert.match(
			mailtoTagMatch[0],
			/\bhover:no-underline!/,
			'Confirmation CTA #confirm-mailto must use hover:no-underline!'
		);
		const cssChunks = (html.match(/<style\b[^>]*>([\s\S]*?)<\/style>/gi) || []).slice();
		for (const linkMatch of html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/gi)) {
			const href = linkMatch[1];
			if (href.startsWith('/')) {
				cssChunks.push(readDistPage(href.slice(1)));
			}
		}
		const pageCss = cssChunks.join('\n');
		assert.match(
			pageCss,
			/\.text-bg\\!\{[^}]*color:\s*var\(--color-bg\)\s*!important/,
			'Expected Tailwind v4 .text-bg! utility with !important in built CSS'
		);
		assert.match(
			pageCss,
			/\.hover\\:no-underline\\!:hover\{[^}]*text-decoration-line:\s*none\s*!important/,
			'Expected Tailwind v4 .hover:no-underline! utility with !important in built CSS'
		);

		// Ensure inline script posts only to same-origin /api/sms-demo, never embeds secrets/HMAC/external webhook URLs,
		// never pre-checks consent, and scrolls confirmation into view
		const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
		assert.ok(scripts.length > 0, 'Expected inline validation script on /sms-demo');
		const scriptBody = scripts.join('\n');
		const fetchCalls = [...scriptBody.matchAll(/\bfetch\s*\(\s*([^,)]+)/gi)].map((m) => m[1].trim());
		assert.deepEqual(
			fetchCalls,
			['"/api/sms-demo"'],
			'Expected /sms-demo script to call fetch() only for same-origin "/api/sms-demo"'
		);
		assert.equal(/\bXMLHttpRequest\b/i.test(scriptBody), false, 'Script must not use XMLHttpRequest');
		assert.equal(/SPEED_TO_LEAD/i.test(scriptBody), false, 'Script must never reference server env vars');
		assert.equal(/x-lead-signature/i.test(scriptBody), false, 'Script must never embed webhook signature headers');
		assert.equal(/crypto\.subtle|HMAC/i.test(scriptBody), false, 'Script must never perform HMAC signing in browser');
		assert.equal(/webhooks\/leads/i.test(scriptBody), false, 'Script must never call external webhooks/leads URL');
		assert.equal(
			/\.checked\s*=\s*true\b/i.test(scriptBody),
			false,
			'Script must never set consent checkbox to checked'
		);
		assert.match(
			scriptBody,
			/confirmation\.scrollIntoView\?\.\(\s*\{\s*behavior:\s*["']smooth["'],\s*block:\s*["']start["']\s*\}\s*\)|\.scrollIntoView\?\.\(/,
			'Expected valid submit to scroll #form-confirmation into view'
		);
	});

	it('frames /sms-demo as the live interactive SMS sandbox with a brokerage inquiry CTA and removes old sales-lead copy', () => {
		const html = readDistPage('sms-demo/index.html');
		const text = normalizeText(html);

		const articleMatch = html.match(/<article\b[^>]*>[\s\S]*?<\/article>/i);
		assert.ok(articleMatch, 'Expected <article> on /sms-demo');
		const headerMatch = articleMatch[0].match(/<header\b[^>]*>[\s\S]*?<\/header>/i);
		assert.ok(headerMatch, 'Expected <header> inside <article> on /sms-demo');
		assert.match(
			headerMatch[0],
			/href="mailto:contact@trusslabs\.org"[^>]*>\s*contact@trusslabs\.org\s*<\/a>/i,
			'Expected header customer inquiry CTA linking to mailto:contact@trusslabs.org'
		);

		const requiredSandboxStrings = [
			'Try the Live Interactive SMS Sandbox',
			'Truss Labs Demo Realty',
			'Start Live SMS Demo',
			'Interested for Your Brokerage? Contact Truss Labs',
			'Run another demo',
		];
		for (const phrase of requiredSandboxStrings) {
			assert.ok(text.includes(phrase), `Missing live SMS sandbox copy on /sms-demo: ${phrase}`);
		}

		assert.ok(
			html.includes('placeholder="e.g. 142 Court St — optional, referenced in your demo text"'),
			'Expected updated Property Address placeholder on /sms-demo'
		);

		const removedSalesStrings = [
			'Live Demo Request & SMS Consent',
			'Request Demo & Confirm SMS Opt-In',
			'Send via Email (contact@trusslabs.org)',
			'Submit another request',
			'Your SMS demo request and explicit opt-in have been recorded',
		];
		for (const stale of removedSalesStrings) {
			assert.equal(
				text.includes(stale),
				false,
				`Expected old sales-lead copy to be removed from /sms-demo text: ${stale}`
			);
			assert.equal(
				html.replace(/&amp;/g, '&').includes(stale),
				false,
				`Expected old sales-lead copy to be removed from /sms-demo HTML/script: ${stale}`
			);
		}
	});
});
