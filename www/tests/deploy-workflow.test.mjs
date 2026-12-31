import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOW_PATH = join(__dirname, '..', '..', '.github', 'workflows', 'deploy-pages.yml');
const EXPECTED_ACCOUNT_ID = 'cc69571ee644368f643c793858087255';
const DEPLOY_GUARD_CONDITION =
	"if: github.event_name == 'push' || github.event_name == 'workflow_dispatch'";

function readWorkflow() {
	assert.equal(
		existsSync(WORKFLOW_PATH),
		true,
		`Expected workflow file to exist: ${WORKFLOW_PATH}`,
	);
	return readFileSync(WORKFLOW_PATH, 'utf8');
}

function getSection(yaml, heading) {
	const lines = yaml.split('\n');
	const startIdx = lines.findIndex((line) => line.startsWith(`${heading}:`));
	assert.notEqual(startIdx, -1, `Expected top-level section "${heading}:"`);

	const sectionLines = [lines[startIdx]];
	for (let i = startIdx + 1; i < lines.length; i++) {
		const line = lines[i];
		if (/^[A-Za-z0-9_-]+:/.test(line)) {
			break;
		}
		sectionLines.push(line);
	}
	return sectionLines.join('\n');
}

function getStepBlock(yaml, stepName) {
	const lines = yaml.split('\n');
	const target = `      - name: ${stepName}`;
	const startIdx = lines.findIndex((line) => line === target);
	assert.notEqual(startIdx, -1, `Expected workflow step "${stepName}"`);

	const blockLines = [lines[startIdx]];
	for (let i = startIdx + 1; i < lines.length; i++) {
		const line = lines[i];
		if (/^      - name: /.test(line)) {
			break;
		}
		blockLines.push(line);
	}
	return blockLines.join('\n');
}

function getIndentedBlock(section, key) {
	const lines = section.split('\n');
	const startIdx = lines.findIndex((line) => line === `  ${key}:`);
	assert.notEqual(startIdx, -1, `Expected trigger "${key}:"`);

	const blockLines = [];
	for (let i = startIdx + 1; i < lines.length; i++) {
		const line = lines[i];
		if (/^  \S/.test(line)) {
			break;
		}
		blockLines.push(line);
	}
	return blockLines.join('\n');
}

describe('GitHub Actions deploy workflow (.github/workflows/deploy-pages.yml)', () => {
	it('configures push, pull_request, and workflow_dispatch triggers for www/** and workflow changes', () => {
		const yaml = readWorkflow();
		const onSection = getSection(yaml, 'on');

		assert.match(onSection, /^\s{2}push:/m, 'Expected push trigger');
		assert.match(onSection, /^\s{2}pull_request:/m, 'Expected pull_request trigger');
		assert.match(onSection, /^\s{2}workflow_dispatch:\s*$/m, 'Expected workflow_dispatch trigger');

		const pushBlock = getIndentedBlock(onSection, 'push');
		assert.match(pushBlock, /branches:\s*\[main\]/, 'push trigger should target main branch');
		assert.match(pushBlock, /'www\/\*\*'|www\/\*\*/, 'push trigger should watch www/**');
		assert.match(
			pushBlock,
			/\.github\/workflows\/deploy-pages\.yml/,
			'push trigger should watch .github/workflows/deploy-pages.yml',
		);

		const prBlock = getIndentedBlock(onSection, 'pull_request');
		assert.match(
			prBlock,
			/branches:\s*\[main\]/,
			'pull_request trigger should target main branch',
		);
		assert.match(prBlock, /'www\/\*\*'|www\/\*\*/, 'pull_request trigger should watch www/**');
		assert.match(
			prBlock,
			/\.github\/workflows\/deploy-pages\.yml/,
			'pull_request trigger should watch .github/workflows/deploy-pages.yml',
		);
	});

	it('sets minimal permissions and non-cancelling concurrency', () => {
		const yaml = readWorkflow();
		const permissionsSection = getSection(yaml, 'permissions');
		const concurrencySection = getSection(yaml, 'concurrency');

		assert.match(permissionsSection, /^\s{2}contents:\s*read\s*$/m);
		assert.match(permissionsSection, /^\s{2}deployments:\s*write\s*$/m);
		assert.equal(
			/\bwrite-all\b|\bcontents:\s*write\b|\bactions:\s*write\b|\bid-token:\s*write\b/.test(
				permissionsSection,
			),
			false,
			'Permissions should stay minimal (contents: read, deployments: write)',
		);

		assert.match(
			concurrencySection,
			/^\s{2}group:\s*deploy-pages-\$\{\{\s*github\.ref\s*\}\}\s*$/m,
		);
		assert.match(concurrencySection, /^\s{2}cancel-in-progress:\s*false\s*$/m);
	});

	it('installs, builds, and runs website tests on Node 22 before deploying', () => {
		const yaml = readWorkflow();

		assert.match(yaml, /uses:\s*actions\/checkout@v4/);
		assert.match(yaml, /uses:\s*actions\/setup-node@v4/);
		assert.match(yaml, /node-version:\s*['"]?22['"]?/);
		assert.match(yaml, /cache:\s*npm/);
		assert.match(yaml, /cache-dependency-path:\s*www\/package-lock\.json/);

		const installIdx = yaml.indexOf('run: npm ci');
		const buildIdx = yaml.indexOf('run: npm run build');
		const testIdx = yaml.indexOf('node --test');
		const tokenGuardIdx = yaml.indexOf('Verify Cloudflare API token is configured');
		const deployIdx = yaml.indexOf('uses: cloudflare/wrangler-action@v3');

		assert.ok(installIdx !== -1, 'Expected npm ci step');
		assert.ok(buildIdx !== -1, 'Expected npm run build step');
		assert.ok(testIdx !== -1, 'Expected node --test step');
		assert.ok(tokenGuardIdx !== -1, 'Expected Cloudflare token guard step');
		assert.ok(deployIdx !== -1, 'Expected cloudflare/wrangler-action@v3 step');

		assert.ok(installIdx < buildIdx, 'npm ci must run before npm run build');
		assert.ok(buildIdx < testIdx, 'npm run build must run before node --test');
		assert.ok(testIdx < tokenGuardIdx, 'node --test must run before token guard');
		assert.ok(tokenGuardIdx < deployIdx, 'token guard must run before deploy step');

		for (
			const testFile of [
				'tests/a2p-pages.test.mjs',
				'tests/sms-demo-api.test.mjs',
				'tests/governance-page.test.mjs',
				'tests/deploy-workflow.test.mjs',
			]
		) {
			assert.ok(yaml.includes(testFile), `Expected workflow test step to run ${testFile}`);
		}
	});

	it('gates token check and deploy so pull requests never deploy, with expected Wrangler args', () => {
		const yaml = readWorkflow();
		const tokenStep = getStepBlock(yaml, 'Verify Cloudflare API token is configured');
		const deployStep = getStepBlock(yaml, 'Deploy to Cloudflare Pages');

		assert.ok(
			tokenStep.includes(DEPLOY_GUARD_CONDITION),
			'Token check must only run on push or workflow_dispatch',
		);
		assert.match(
			tokenStep,
			/CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_API_TOKEN\s*\}\}/,
		);
		assert.match(tokenStep, /Account -> Cloudflare Pages -> Edit/);
		assert.match(tokenStep, /\bexit 1\b/);

		assert.ok(
			deployStep.includes(DEPLOY_GUARD_CONDITION),
			'Deploy step must only run on push or workflow_dispatch',
		);
		assert.match(deployStep, /uses:\s*cloudflare\/wrangler-action@v3/);
		assert.match(deployStep, /apiToken:\s*\$\{\{\s*secrets\.CLOUDFLARE_API_TOKEN\s*\}\}/);
		assert.match(
			deployStep,
			new RegExp(
				`accountId:\\s*\\$\\{\\{\\s*vars\\.CLOUDFLARE_ACCOUNT_ID\\s*\\|\\|\\s*'${EXPECTED_ACCOUNT_ID}'\\s*\\}\\}`,
			),
		);
		assert.match(deployStep, /workingDirectory:\s*www/);
		assert.match(
			deployStep,
			/command:\s*pages deploy dist --project-name=truss-labs --branch=main --commit-hash=\$\{\{\s*github\.sha\s*\}\} --commit-dirty=false/,
		);
	});

	it('follows secret and expression-injection hygiene', () => {
		const yaml = readWorkflow();

		for (
			const forbiddenExpr of [
				'github.event.head_commit.message',
				'github.event.pull_request.title',
				'github.event.pull_request.body',
				'github.event.comment.body',
			]
		) {
			assert.equal(
				yaml.includes(forbiddenExpr),
				false,
				`Workflow must not interpolate untrusted expression: ${forbiddenExpr}`,
			);
		}

		// Ensure apiToken and CLOUDFLARE_API_TOKEN values only reference GitHub secrets
		for (const match of yaml.matchAll(/^\s*(?:apiToken|CLOUDFLARE_API_TOKEN):\s*(.+)$/gm)) {
			const value = match[1].trim();
			assert.equal(
				value,
				'${{ secrets.CLOUDFLARE_API_TOKEN }}',
				`Expected Cloudflare token reference to use secrets.CLOUDFLARE_API_TOKEN, found: ${value}`,
			);
		}

		// Guard against obvious hardcoded Cloudflare/API token shapes
		assert.equal(
			/\bcfut_[A-Za-z0-9_-]{20,}\b|\b[A-Za-z0-9_-]{40}\b/.test(
				yaml.replaceAll(EXPECTED_ACCOUNT_ID, '').replace(/cloudflare\/wrangler-action@v3/g, ''),
			),
			false,
			'Workflow must not contain hardcoded token-like values',
		);
	});
});
