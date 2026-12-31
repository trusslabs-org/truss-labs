# Deploy

How to ship a change to **trusslabs.org**.

Deploys go to the Cloudflare Pages project named `truss-labs` (`Ilteris@trusslabs.org`'s Account, ID `cc69571ee644368f643c793858087255`) via **GitHub Actions + Direct Upload**. The Astro build output in `dist/` remains purely static, and Wrangler automatically detects and bundles Cloudflare Pages Functions in `www/functions/` (including `www/functions/api/sms-demo.js`, which serves `POST /api/sms-demo`).

Production domain: <https://trusslabs.org>

## Automatic deploy (GitHub Actions — primary)

Workflow: `.github/workflows/deploy-pages.yml` (`Deploy trusslabs.org to Cloudflare Pages`).

- **Push to `main`** touching `www/**` or `.github/workflows/deploy-pages.yml` → installs dependencies (`npm ci`), builds Astro (`npm run build`), runs the `www/tests/` suite, verifies `CLOUDFLARE_API_TOKEN` is set, and deploys `www/dist` + `www/functions/` to production (`--branch=main`).
- **Pull requests to `main`** touching `www/**` or `.github/workflows/deploy-pages.yml` → runs install, build, and tests only (never deploys).
- **Manual deploy (`workflow_dispatch`)** → in GitHub, open **Actions → Deploy trusslabs.org to Cloudflare Pages → Run workflow** to trigger a build, test run, and production deploy on demand (useful right after configuring the secret).

### One-time secret setup

1. In the **Cloudflare Dashboard** (`Ilteris@trusslabs.org`'s Account, ID `cc69571ee644368f643c793858087255`), go to **My Profile → API Tokens → Create Token → Custom Token**.
   - Grant **Account → Cloudflare Pages → Edit** scoped to `Ilteris@trusslabs.org`'s Account.
   - Copy the generated token.
2. In **GitHub** (`trusslabs-org/truss-labs`), go to **Settings → Secrets and variables → Actions → New repository secret**.
   - Name: `CLOUDFLARE_API_TOKEN`
   - Value: the Cloudflare API token from step 1.
   - Optionally add a repository variable `CLOUDFLARE_ACCOUNT_ID` (defaults to `cc69571ee644368f643c793858087255` if unset).

If a deploy runs before the secret is configured, the workflow fails fast with an error naming `CLOUDFLARE_API_TOKEN` and the required permission.

## Manual deploy fallback (local Wrangler)

If you need to deploy directly from a local machine instead of GitHub Actions, wrangler is available via `npx`.

One-time: make sure wrangler has a valid session.

```
npx wrangler whoami
```

Should print `Ilteris@trusslabs.org's Account` (id `cc69571ee644368f643c793858087255`). If not, run `npx wrangler login` and follow the browser prompt.

From this directory (`~/Code/truss-labs/www/`):

```
npm run build
npx wrangler pages deploy dist --project-name truss-labs
```

Wrangler prints the preview URL (something like `https://<hash>.truss-labs.pages.dev`) and then the production alias if you're deploying to the production branch.

## Environment variables & secrets (`/api/sms-demo`)

The `/api/sms-demo` endpoint forwards validated, explicitly consented SMS demo submissions to `speed-to-lead` with an HMAC-SHA256 signature (`x-lead-signature: sha256=<hex>`). Configure these server-side variables in Cloudflare Pages (**Pages → truss-labs → Settings → Environment variables**):

- `SPEED_TO_LEAD_BASE_URL` — Base URL of the `speed-to-lead` service (e.g., `https://speed-to-lead.example.com`).
- `SPEED_TO_LEAD_TENANT_ID` — Tenant ID configured in `speed-to-lead`.
- `SPEED_TO_LEAD_WEBHOOK_SECRET` — Shared HMAC-SHA256 signing secret (**store as an encrypted Secret**, never plain text or `PUBLIC_*`).
- `TURNSTILE_SITE_KEY` — Public Cloudflare Turnstile site key. Injected at runtime into `/sms-demo` and `/speed-to-lead` HTML by `www/functions/_middleware.js` (`HTMLRewriter`), so you do not need to rebuild the static site when changing keys. (Astro dev/preview also accepts `PUBLIC_TURNSTILE_SITE_KEY`.)
- `TURNSTILE_SECRET_KEY` — Cloudflare Turnstile secret key (**store as an encrypted Secret**, never plain text or `PUBLIC_*`). `/api/sms-demo` fails closed with HTTP `503` if this secret is missing.
- `TURNSTILE_EXPECTED_HOSTNAME` *(optional)* — Exact hostname to require in Turnstile `siteverify` responses (e.g., `trusslabs.org`). Leave unset on Preview deployments if you share a test widget across preview subdomains.

### Rate limiting (`SMS_DEMO_RATE_LIMIT` KV binding + automatic fallback)

After Turnstile passes and before forwarding to `speed-to-lead`, `/api/sms-demo` enforces sliding-window rate limits using SHA-256-hashed keys (raw phone numbers and IP addresses are never stored):

- **Per-phone:** `2` submissions per normalized E.164 phone number per `24 hours`.
- **Per-IP:** `5` submissions per client IP (`cf-connecting-ip`) per `1 hour`.
- Requests exceeding either limit receive `429 Too Many Requests` with a `Retry-After` header.

To share counters globally across all Cloudflare edge PoPs, create a KV namespace and bind it in **Pages → truss-labs → Settings → Functions → KV namespace bindings**:

- Variable name: `SMS_DEMO_RATE_LIMIT`
- KV namespace: e.g., `truss-labs-sms-demo-rate-limit` (bind for Production and Preview if desired).

If `SMS_DEMO_RATE_LIMIT` is not bound yet, the endpoint automatically falls back to the Cloudflare Workers Cache API (`caches.default`, per-PoP) in production and an in-memory store in local Astro dev/preview.

Set them for **both** Production and Preview environments if you want preview deploys to submit live leads.

For local testing:

- Copy `www/.env.example` to `www/.env` for `npm run dev` / `npm run preview` (Astro loads it via Vite middleware in `www/astro.config.mjs`).
- Copy `www/.env.example` to `www/.dev.vars` if testing the Cloudflare Pages Function directly with `npx wrangler pages dev dist`.
- Use Cloudflare's official dummy Turnstile test keys locally (no real captcha challenge required):
  - Always passes: `TURNSTILE_SITE_KEY=1x00000000000000000000AA` and `TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA`
  - Always fails (server): `TURNSTILE_SECRET_KEY=2x0000000000000000000000000000000AA`
- Both `.env` and `.dev.vars` are gitignored — never commit real secrets.

## Canonical domains

Use these as the visible public URLs:

- <https://trusslabs.org/> — main site
- <https://trusslabs.org/docs/> — docs
- <https://demo.trusslabs.org/> — live demo

Alias hostnames should redirect to canonical URLs:

- `www.trusslabs.org/*` → `trusslabs.org/*`
- `docs.trusslabs.org/*` → `trusslabs.org/docs/*`

DNS only maps hostnames to services. It cannot map `docs.trusslabs.org` directly
to `/docs/`; use Cloudflare Redirect Rules for that path mapping.

## Verify

Three quick checks after a deploy:

1. **Content**: `curl -s https://trusslabs.org | grep -o "<title>[^<]*"` — should show the current title.
2. **Status**: `curl -sI https://trusslabs.org | head -1` — expect `HTTP/2 200`.
3. **Cache**: Cloudflare Pages responses include a `cf-ray` and `cf-cache-status` header. `DYNAMIC` or `MISS` is normal on first request.

If the site looks stale, it's almost always browser cache — hard reload or `curl -s "https://trusslabs.org/?t=$(date +%s)"` to bypass.

## Rollback

Every deploy gets a unique preview URL and stays retrievable in the Cloudflare dashboard under **Pages → truss-labs → Deployments**. To roll back:

1. Go to the dashboard
2. Find the previous good deployment
3. Click "Rollback to this deployment"

There is no CLI rollback.

## Gotchas

- **Email links get rewritten.** Cloudflare's email-obfuscation feature replaces `mailto:` with `/cdn-cgi/l/email-protection#...`. This is on by default and fine — it decodes client-side via an injected script. If you need raw `mailto:` (e.g. RSS feed), disable **Email Address Obfuscation** under Cloudflare Scrape Shield settings for the zone.
- **DNS is delegated to Cloudflare.** Nameservers are `jule.ns.cloudflare.com` and `watson.ns.cloudflare.com`. Don't change DNS at the registrar; change it in the Cloudflare DNS dashboard. (The zone was moved between Cloudflare accounts on 2026-05-10; the Pages project lives in the same `Ilteris@trusslabs.org` account as the zone.)
- **`.pages.dev` project domain** is `truss-labs.pages.dev`. (An earlier duplicate project in the `Ilteris@gmail.com` account used `truss-labs-2on.pages.dev`; that project is now superseded and can be deleted.)
- **Wrangler caches the account ID per-project** in `node_modules/.cache/wrangler/wrangler-account.json`. If a deploy fails with `Authentication error [code: 10000]` pointing at the wrong account, `rm -rf node_modules/.cache/wrangler` and retry.
- **The `dist/` directory is the entire site.** Anything not in `dist/` after `npm run build` will not be on the live site. If you drop a file in `public/`, Astro copies it to `dist/` on build.

## Why GitHub Actions + Direct Upload instead of native Git integration?

The repo already has its GitHub remote at `https://github.com/trusslabs-org/truss-labs.git`, and the `truss-labs` Cloudflare Pages project was created as a Direct Upload project. Using GitHub Actions (`cloudflare/wrangler-action@v3`) to deploy via Direct Upload instead of recreating the project for Cloudflare's native Git integration:

- **Preserves the existing project with zero downtime** — keeps `trusslabs.org`, its DNS configuration, and all three `SPEED_TO_LEAD_*` server-side environment variables/secrets intact.
- **Gates production deploys on build and tests** — every push to `main` runs `npm run build` and `www/tests/` before publishing, and PRs run build and tests without deploying.
- **Avoids local OAuth refresh-token failures** — CI uses a scoped `CLOUDFLARE_API_TOKEN` repository secret instead of single-use rotating local Wrangler OAuth tokens.
- **Bundles Functions identically** — `wrangler pages deploy dist` bundles `www/functions/api/sms-demo.js` the same way local deploys do.
