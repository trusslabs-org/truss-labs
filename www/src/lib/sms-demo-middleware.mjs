import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadEnv, preview as vitePreview } from 'vite';
import { handleSmsDemoRequest } from './sms-lead.mjs';

const MAX_BODY_BYTES = 16 * 1024;
const WWW_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Allow local integration tests to point Turnstile verification at a loopback
 * mock HTTP server. Never enabled in `www/functions/api/sms-demo.js`.
 *
 * @param {unknown} raw
 * @returns {string | undefined}
 */
function resolveLoopbackVerifyUrl(raw) {
	if (typeof raw !== 'string' || !raw.trim()) return undefined;
	try {
		const parsed = new URL(raw.trim());
		if (
			parsed.protocol === 'http:' &&
			(parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
		) {
			return parsed.toString();
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readRequestBody(req) {
	return new Promise((resolve, reject) => {
		/** @type {Buffer[]} */
		const chunks = [];
		let size = 0;
		let rejected = false;

		req.on('data', (chunk) => {
			if (rejected) return;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += buf.length;
			if (size > MAX_BODY_BYTES) {
				rejected = true;
				const err = Object.assign(new Error('Request body too large.'), {
					code: 'PAYLOAD_TOO_LARGE',
				});
				reject(err);
				return;
			}
			chunks.push(buf);
		});
		req.on('end', () => {
			if (!rejected) resolve(Buffer.concat(chunks));
		});
		req.on('error', (err) => {
			if (!rejected) reject(err);
		});
	});
}

/**
 * Create a Connect/Vite middleware serving `/api/sms-demo` via the shared
 * Web-standard `handleSmsDemoRequest` handler.
 *
 * @param {{ mode?: string; root?: string }} [options]
 */
export function createSmsDemoMiddleware({
	mode = process.env.NODE_ENV || 'development',
	root = WWW_ROOT,
} = {}) {
	/**
	 * @param {import('node:http').IncomingMessage} req
	 * @param {import('node:http').ServerResponse} res
	 * @param {() => void} next
	 */
	return async function smsDemoMiddleware(req, res, next) {
		const reqUrl = new URL(req.url || '/', 'http://localhost');
		if (reqUrl.pathname !== '/api/sms-demo') {
			next();
			return;
		}

		try {
			const env = { ...loadEnv(mode, root, ''), ...process.env };
			const host = req.headers.host || 'localhost';
			const fullUrl = `http://${host}${req.url || '/api/sms-demo'}`;
			const headers = new Headers();
			for (const [key, value] of Object.entries(req.headers)) {
				if (value === undefined) continue;
				headers.set(key, Array.isArray(value) ? value.join(', ') : value);
			}

			const method = (req.method || 'GET').toUpperCase();
			/** @type {RequestInit} */
			const init = { method, headers };
			if (method !== 'GET' && method !== 'HEAD') {
				init.body = await readRequestBody(req);
			}

			const turnstileVerifyUrl = resolveLoopbackVerifyUrl(
				env.SMS_DEMO_TEST_TURNSTILE_VERIFY_URL,
			);
			const webRes = await handleSmsDemoRequest(
				new Request(fullUrl, init),
				env,
				{
					clientIp: req.socket?.remoteAddress || '',
					...(turnstileVerifyUrl ? { turnstileVerifyUrl } : {}),
				},
			);
			res.statusCode = webRes.status;
			webRes.headers.forEach((value, key) => {
				res.setHeader(key, value);
			});
			const body = Buffer.from(await webRes.arrayBuffer());
			res.end(body);
		} catch (err) {
			if (
				err && typeof err === 'object' && 'code' in err &&
				err.code === 'PAYLOAD_TOO_LARGE'
			) {
				res.statusCode = 413;
				res.setHeader('Content-Type', 'application/json; charset=utf-8');
				res.setHeader('Cache-Control', 'no-store');
				res.setHeader('Connection', 'close');
				res.once('finish', () => req.destroy());
				res.end(
					JSON.stringify({ ok: false, error: 'Request body too large.' }),
				);
				return;
			}
			res.statusCode = 500;
			res.setHeader('Content-Type', 'application/json; charset=utf-8');
			res.setHeader('Cache-Control', 'no-store');
			res.end(JSON.stringify({ ok: false, error: 'Internal server error.' }));
		}
	};
}

/**
 * Vite plugin for `astro dev` (note: Astro 5's built-in static preview server
 * passes `configFile: false` to Vite and drops `vite.plugins`, so `astro preview`
 * mounts the same middleware via the preview entrypoint below).
 */
export function smsDemoApiPlugin() {
	let mode = process.env.NODE_ENV || 'development';
	let root = WWW_ROOT;

	return {
		name: 'truss-sms-demo-api',
		configResolved(config) {
			mode = config.mode;
			root = config.root;
		},
		configureServer(server) {
			server.middlewares.use(createSmsDemoMiddleware({ mode, root }));
		},
		configurePreviewServer(server) {
			server.middlewares.use(createSmsDemoMiddleware({ mode, root }));
		},
	};
}

/**
 * Astro preview-only adapter entrypoint.
 * Serves the static `dist/` build alongside the live `/api/sms-demo` middleware
 * while keeping `astro build` output purely static.
 *
 * @param {{
 *   outDir: URL;
 *   host?: string | boolean;
 *   port?: number;
 *   base?: string;
 *   headers?: Record<string, string>;
 *   logger?: { info: (msg: string) => void; error: (msg: string) => void };
 * }} params
 */
export default async function startSmsDemoPreviewServer({
	outDir,
	host,
	port,
	base = '/',
	headers,
	logger,
}) {
	const outDirPath = fileURLToPath(outDir);
	const middleware = createSmsDemoMiddleware({
		mode: 'production',
		root: WWW_ROOT,
	});

	const previewServer = await vitePreview({
		configFile: false,
		base,
		appType: 'mpa',
		build: {
			outDir: outDirPath,
		},
		preview: {
			host,
			port,
			headers,
		},
		plugins: [
			{
				name: 'truss-sms-demo-preview',
				configurePreviewServer(server) {
					server.middlewares.use(middleware);
					return () => {
						server.middlewares.use((req, _res, next) => {
							const pathname = (req.url || '/').split('?')[0];
							if (pathname !== '/' && !pathname.endsWith('/')) {
								const indexCandidate = new URL(
									`${pathname.replace(/^\/+/, '')}/index.html`,
									outDir,
								);
								if (fs.existsSync(indexCandidate)) {
									const search = req.url?.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
									req.url = `${pathname}/index.html${search}`;
								}
							}
							next();
						});
					};
				},
			},
		],
	});

	if (logger && previewServer.resolvedUrls?.local?.[0]) {
		logger.info(
			`Local preview (with /api/sms-demo): ${previewServer.resolvedUrls.local[0]}`,
		);
	}

	const closed = () =>
		new Promise((resolve, reject) => {
			previewServer.httpServer.addListener('close', resolve);
			previewServer.httpServer.addListener('error', reject);
		});

	const addr = previewServer.httpServer.address();
	const resolvedPort = addr && typeof addr === 'object' ? addr.port : port ?? 4321;

	return {
		host: typeof host === 'string' ? host : 'localhost',
		port: resolvedPort,
		server: previewServer.httpServer,
		closed,
		stop: () => previewServer.close(),
	};
}
