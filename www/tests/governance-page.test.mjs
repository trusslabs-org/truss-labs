import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = join(__dirname, '..', 'dist');

function readDistPage(relPath) {
	const fullPath = join(DIST_DIR, relPath);
	assert.equal(existsSync(fullPath), true, `Expected built page to exist: ${relPath}`);
	return readFileSync(fullPath, 'utf8');
}

function extractMain(html) {
	const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
	assert.ok(mainMatch, 'Expected a <main> element on /governance');
	return mainMatch[1];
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

describe('/governance page', () => {
	it('renders expected corporate metadata and public operating summary', () => {
		const html = readDistPage('governance/index.html');
		const mainHtml = extractMain(html);
		const text = normalizeText(mainHtml);

		for (
			const expected of [
				'Truss Labs Inc.',
				'New York C-Corporation',
				'Incorporated: April 17, 2026',
				'Brooklyn, NY',
				'How it operates',
				'Truss Labs Inc. is an independent research and engineering lab building AI agent infrastructure, governance systems, and applied software products.',
			]
		) {
			assert.ok(text.includes(expected), `Missing expected text on /governance: ${expected}`);
		}
	});

	it('removes overshared internal details', () => {
		const html = readDistPage('governance/index.html');
		const mainHtml = extractMain(html);
		const fullText = normalizeText(html).toLowerCase();
		const mainText = normalizeText(mainHtml).toLowerCase();

		for (const forbidden of ['ilteris-company', 'pre-revenue', 'fundraising', 'dns configs']) {
			assert.equal(
				fullText.includes(forbidden),
				false,
				`Expected /governance HTML not to contain internal detail: ${forbidden}`,
			);
		}

		// Scope truss-labs check to <main> because the shared site header links to github.com/trusslabs-org/truss-labs
		assert.equal(
			mainText.includes('truss-labs'),
			false,
			'Expected /governance <main> content not to reference the internal truss-labs repo note',
		);
	});

	it('includes public contact and policy links inside the page body', () => {
		const html = readDistPage('governance/index.html');
		const mainHtml = extractMain(html);

		assert.match(
			mainHtml,
			/href="mailto:contact@trusslabs\.org"/i,
			'Expected mailto:contact@trusslabs.org link in /governance <main>',
		);
		assert.match(mainHtml, /href="\/privacy"/i, 'Expected /privacy link in /governance <main>');
		assert.match(mainHtml, /href="\/terms"/i, 'Expected /terms link in /governance <main>');
	});
});
