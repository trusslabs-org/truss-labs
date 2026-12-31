import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_MEDIA_DIR = join(__dirname, '..', 'public', 'media');
const DIST_DIR = join(__dirname, '..', 'dist');
const DIST_MEDIA_DIR = join(DIST_DIR, 'media');

const VIDEO_FILE = 'speed-to-lead-demo-16x9.mp4';
const POSTER_FILE = 'speed-to-lead-demo-poster.webp';
const EXCLUDED_VERTICAL_VIDEO = 'speed-to-lead-demo-9x16.mp4';

const OLD_VIDEO_BYTES = 8_366_614;
const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const MAX_POSTER_BYTES = 500 * 1024;

function readHeaderBytes(filePath, length) {
	const buf = Buffer.alloc(length);
	const fd = openSync(filePath, 'r');
	try {
		const bytesRead = readSync(fd, buf, 0, length, 0);
		return buf.subarray(0, bytesRead);
	} finally {
		closeSync(fd);
	}
}

function findTopLevelMp4Atoms(filePath) {
	const { size: fileSize } = statSync(filePath);
	const fd = openSync(filePath, 'r');
	const atoms = new Map();
	try {
		let offset = 0;
		const header = Buffer.alloc(16);
		while (offset + 8 <= fileSize) {
			const bytesRead = readSync(fd, header, 0, Math.min(16, fileSize - offset), offset);
			if (bytesRead < 8) break;
			let boxSize = header.readUInt32BE(0);
			const boxType = header.subarray(4, 8).toString('ascii');
			if (boxSize === 1) {
				if (bytesRead < 16) break;
				boxSize = Number(header.readBigUInt64BE(8));
			} else if (boxSize === 0) {
				boxSize = fileSize - offset;
			}
			if (boxSize < 8) break;
			if (!atoms.has(boxType)) atoms.set(boxType, offset);
			offset += boxSize;
		}
	} finally {
		closeSync(fd);
	}
	return atoms;
}

function assertValidMp4(filePath) {
	assert.equal(existsSync(filePath), true, `Expected MP4 to exist: ${filePath}`);
	const { size } = statSync(filePath);
	assert.ok(size > 0, `Expected MP4 to be non-empty: ${filePath}`);
	assert.notEqual(
		size,
		OLD_VIDEO_BYTES,
		`Expected updated MP4, not previous SOUL-TRUSS_LABS-040 render (${OLD_VIDEO_BYTES} bytes): ${filePath}`,
	);
	assert.ok(
		size < MAX_VIDEO_BYTES,
		`Expected MP4 to be under 25 MiB (${size} bytes): ${filePath}`,
	);
	const header = readHeaderBytes(filePath, 12);
	assert.equal(
		header.subarray(4, 8).toString('ascii'),
		'ftyp',
		`Expected MP4 ftyp header in ${filePath}`,
	);
	const atoms = findTopLevelMp4Atoms(filePath);
	assert.ok(atoms.has('moov'), `Expected moov atom in ${filePath}`);
	assert.ok(atoms.has('mdat'), `Expected mdat atom in ${filePath}`);
	assert.ok(
		atoms.get('moov') < atoms.get('mdat'),
		`Expected faststart MP4 with moov (${atoms.get('moov')}) before mdat (${
			atoms.get('mdat')
		}): ${filePath}`,
	);
}

function assertValidWebp(filePath) {
	assert.equal(existsSync(filePath), true, `Expected WebP poster to exist: ${filePath}`);
	const { size } = statSync(filePath);
	assert.ok(size > 0, `Expected WebP poster to be non-empty: ${filePath}`);
	assert.ok(
		size < MAX_POSTER_BYTES,
		`Expected WebP poster to be under 500 KiB (${size} bytes): ${filePath}`,
	);
	const header = readHeaderBytes(filePath, 12);
	assert.equal(
		header.subarray(0, 4).toString('ascii'),
		'RIFF',
		`Expected RIFF signature in ${filePath}`,
	);
	assert.equal(
		header.subarray(8, 12).toString('ascii'),
		'WEBP',
		`Expected WEBP signature in ${filePath}`,
	);
}

describe('Speed-to-Lead demo video embed (/sms-demo/)', () => {
	it('ships valid 16:9 MP4 and WebP poster in public/media and dist/media without the 9:16 video', () => {
		for (const dir of [PUBLIC_MEDIA_DIR, DIST_MEDIA_DIR]) {
			assertValidMp4(join(dir, VIDEO_FILE));
			assertValidWebp(join(dir, POSTER_FILE));
			assert.equal(
				existsSync(join(dir, EXCLUDED_VERTICAL_VIDEO)),
				false,
				`Did not expect ${EXCLUDED_VERTICAL_VIDEO} in ${dir}`,
			);
		}
	});

	it('renders the 16:9 video player inside <header> before #sms-demo-form without autoplay', () => {
		const pagePath = join(DIST_DIR, 'sms-demo', 'index.html');
		assert.equal(existsSync(pagePath), true, 'Expected built dist/sms-demo/index.html');
		const html = readFileSync(pagePath, 'utf8');

		const articleMatch = html.match(/<article\b[^>]*>[\s\S]*?<\/article>/i);
		assert.ok(articleMatch, 'Expected <article> element on /sms-demo/');
		const articleHtml = articleMatch[0];

		const headerMatch = articleHtml.match(/<header\b[^>]*>[\s\S]*?<\/header>/i);
		assert.ok(headerMatch, 'Expected <header> element inside <article> on /sms-demo/');
		const headerHtml = headerMatch[0];

		const formIndex = articleHtml.indexOf('id="sms-demo-form"');
		assert.ok(formIndex !== -1, 'Expected #sms-demo-form on /sms-demo/');
		const headerEndIndex = articleHtml.indexOf('</header>');
		assert.ok(
			headerEndIndex < formIndex,
			'Expected <header> video section to appear before #sms-demo-form',
		);

		const videoMatch = headerHtml.match(/<video\b[^>]*>[\s\S]*?<\/video>/i);
		assert.ok(videoMatch, 'Expected <video> element inside <header>');
		const videoBlock = videoMatch[0];
		const openTagMatch = videoBlock.match(/<video\b[^>]*>/i);
		assert.ok(openTagMatch, 'Expected <video> opening tag');
		const openTag = openTagMatch[0];

		assert.match(openTag, /\bid="speed-to-lead-demo-video"/i);
		assert.match(openTag, /\bcontrols\b/i);
		assert.match(openTag, /\bplaysinline\b/i);
		assert.match(openTag, /\bpreload="metadata"/i);
		assert.match(openTag, /\bposter="\/media\/speed-to-lead-demo-poster\.webp\?v=2"/i);
		assert.equal(
			/\bautoplay\b/i.test(openTag),
			false,
			'Demo video must NOT have an autoplay attribute',
		);

		assert.match(
			videoBlock,
			/<source\b[^>]*src="\/media\/speed-to-lead-demo-16x9\.mp4\?v=2"[^>]*type="video\/mp4"|<source\b[^>]*type="video\/mp4"[^>]*src="\/media\/speed-to-lead-demo-16x9\.mp4\?v=2"/i,
			'Expected MP4 <source> pointing to /media/speed-to-lead-demo-16x9.mp4?v=2',
		);
		assert.match(
			videoBlock,
			/<a\b[^>]*href="\/media\/speed-to-lead-demo-16x9\.mp4\?v=2"/i,
			'Expected fallback download link pointing to /media/speed-to-lead-demo-16x9.mp4?v=2',
		);

		assert.ok(
			headerHtml.includes(
				'Watch the 60-second walkthrough — then test it live on your own phone below.',
			),
			'Expected framing cue text inside <header>',
		);
	});

	it('omits unversioned demo media references from built /sms-demo/ and /speed-to-lead/ pages', () => {
		for (const relPath of ['sms-demo/index.html', 'speed-to-lead/index.html']) {
			const pagePath = join(DIST_DIR, relPath);
			assert.equal(existsSync(pagePath), true, `Expected built dist/${relPath}`);
			const html = readFileSync(pagePath, 'utf8');
			assert.equal(
				html.includes('/media/speed-to-lead-demo-16x9.mp4"'),
				false,
				`Unexpected unversioned MP4 URL in dist/${relPath}`,
			);
			assert.equal(
				html.includes('/media/speed-to-lead-demo-poster.webp"'),
				false,
				`Unexpected unversioned poster URL in dist/${relPath}`,
			);
		}
	});
});
