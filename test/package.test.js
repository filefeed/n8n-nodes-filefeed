'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { execFileSync, spawnSync } = require('node:child_process');
const path = require('node:path');
const { standIn, harness, API_KEY, FileFeed, FileFeedTrigger } = require('./setup.js');
const { FileFeedApi } = require('../dist/credentials/FileFeedApi.credentials.js');

const root = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

/**
 * Send the test request of the credential the way n8n does: resolve the
 * expression of the base address, let the credential change the request, send it.
 */
async function testCredential(credentials) {
	const credential = new FileFeedApi();
	const { request } = credential.test;
	const expression = /^=\{\{(.*)\}\}$/.exec(request.baseURL)[1];
	const baseURL = new Function('$credentials', `return ${expression}`)(credentials);
	const options = await credential.authenticate(credentials, { baseURL, url: request.url, method: request.method });
	return await harness.httpRequest({ ...options, returnFullResponse: true, ignoreHttpStatusErrors: true });
}

/** A server that only notes which keys reach it. */
async function listener(t) {
	const seen = [];
	const server = http.createServer((request, response) => {
		seen.push(request.headers['x-api-key']);
		response.setHeader('content-type', 'application/json');
		response.end('{"workspace":{"name":"Other"}}');
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	return { seen, address: `http://127.0.0.1:${server.address().port}` };
}

test('Credential: the key is a password field and the base URL has the production default', async () => {
	const credential = new FileFeedApi();
	const [apiKey, baseUrl] = credential.properties;
	assert.equal(credential.name, 'fileFeedApi');
	assert.equal(apiKey.name, 'apiKey');
	assert.equal(apiKey.typeOptions.password, true);
	assert.equal(baseUrl.default, 'https://api.sftpsync.io');

	const sent = await credential.authenticate(
		{ apiKey: 'the-key', baseUrl: 'https://api.sftpsync.io/' },
		{ url: 'https://api.sftpsync.io/connections', headers: { Accept: 'application/json' } },
	);
	assert.deepEqual(sent.headers, { Accept: 'application/json', 'x-api-key': 'the-key', 'FileFeed-Version': '2026-05-25' });
	assert.equal(sent.disableFollowRedirect, true);
	assert.equal(sent.url, 'https://api.sftpsync.io/connections');
});

test('Credential: the test request passes with the right key and fails with a wrong one', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const good = await testCredential({ apiKey: API_KEY, baseUrl: `${baseUrl}//` });
	assert.equal(good.statusCode, 200);
	assert.equal(good.body.workspace.name, 'Example');
	const bad = await testCredential({ apiKey: 'wrong', baseUrl });
	assert.equal(bad.statusCode, 401);
	const calls = api.calls('GET', /^\/account$/);
	assert.equal(calls.length, 2);
	assert.equal(calls[0].headers['filefeed-version'], '2026-05-25');
});

test('Credential: the test request sends no key to a plain http address', async (t) => {
	const { seen, address } = await listener(t);
	// A plain http name that really leads to the listener: only the refusal keeps the key away.
	const origin = `http://api-${new URL(address).port}.filefeed.test`;
	harness.mapOrigin(origin, address);
	await assert.rejects(testCredential({ apiKey: API_KEY, baseUrl: origin }), /must start with https:\/\/.*The API key was not sent/);
	for (const baseUrl of ['ftp://api.sftpsync.io', 'not a url', '', undefined]) {
		await assert.rejects(testCredential({ apiKey: API_KEY, baseUrl: baseUrl ?? '' }), /'Base URL' of the FileFeed credential/, String(baseUrl));
	}
	assert.deepEqual(seen, []);

	// Names that look like the local machine and are not. Each one leads to the
	// listener here, so a rule that lets one through shows as a key that arrived.
	for (const baseUrl of ['http://localhost.evil.tld', 'http://127.0.0.1.evil.tld', 'http://0.0.0.0', 'http://localhost@evil.tld']) {
		harness.mapOrigin(new URL(baseUrl).origin, address);
		await assert.rejects(testCredential({ apiKey: API_KEY, baseUrl }), /'Base URL' of the FileFeed credential must.*The API key was not sent/, baseUrl);
	}
	assert.deepEqual(seen, []);

	// The same name over https is fine, so the listener does get the key then.
	const secure = origin.replace('http://', 'https://');
	harness.mapOrigin(secure, address);
	assert.equal((await testCredential({ apiKey: API_KEY, baseUrl: secure })).statusCode, 200);
	assert.deepEqual(seen, [API_KEY]);
});

test('Credential: a Base URL with a user name or a password in it is refused', async (t) => {
	const { seen, address } = await listener(t);
	// What stands before the "@" reads like the host, and the key would go to what stands after it.
	for (const baseUrl of ['https://api.example@evil.tld', 'https://api.sftpsync.io:443@evil.tld', 'https://user:secret@evil.tld', 'http://user@localhost']) {
		harness.mapOrigin(new URL(baseUrl).origin, address);
		await assert.rejects(testCredential({ apiKey: API_KEY, baseUrl }), /must not hold a user name or a password.*The API key was not sent/, baseUrl);
	}
	assert.deepEqual(seen, []);
});

test('Credential: the test request reads a Base URL with spaces around it as the node does', async (t) => {
	const { api, baseUrl } = await standIn(t);
	for (const typed of [`${baseUrl} `, ` ${baseUrl}/ `, `${baseUrl}\n`]) {
		assert.equal((await testCredential({ apiKey: API_KEY, baseUrl: typed })).statusCode, 200, JSON.stringify(typed));
	}
	assert.equal(api.calls('GET', /^\/account$/).length, 3);
});

test('Credential: the test request does not follow a redirect', async (t) => {
	const { seen, address } = await listener(t);
	const { api, baseUrl } = await standIn(t);
	api.failNext('GET', /^\/account$/, 302, '', 1, { location: `${address}/account` });
	const answer = await testCredential({ apiKey: API_KEY, baseUrl });
	assert.equal(answer.statusCode, 302);
	assert.deepEqual(seen, []);
});

test('Credential: the key goes to the address of the credential and to no other', async () => {
	const credential = new FileFeedApi();
	const credentials = { apiKey: 'the-key', baseUrl: 'https://api.sftpsync.io' };
	for (const request of [
		{ url: 'https://example.com/account' },
		{ url: 'https://api.sftpsync.io.example.com/account' },
		{ url: 'http://api.sftpsync.io/account' },
		{ url: 'https://api.sftpsync.io:8443/account' },
		{ baseURL: 'https://example.com', url: '/account' },
		// A full address wins over the base address, in n8n and so in the check.
		{ baseURL: 'https://api.sftpsync.io', url: 'https://example.com/account' },
		{ url: '/account' },
	]) {
		await assert.rejects(credential.authenticate(credentials, request), /sent only to the 'Base URL'/, JSON.stringify(request));
	}
	// The forms n8n uses for the base address of the credential itself pass.
	for (const request of [
		{ baseURL: 'https://api.sftpsync.io', url: '/account' },
		{ baseURL: 'https://api.sftpsync.io/', url: 'account' },
		{ url: 'https://api.sftpsync.io/connections?x=1' },
	]) {
		const sent = await credential.authenticate(credentials, request);
		assert.equal(sent.headers['x-api-key'], 'the-key');
	}
});

test('Package: it follows the rules for a verified community node', () => {
	assert.equal(manifest.name, 'n8n-nodes-filefeed');
	assert.equal(manifest.license, 'MIT');
	assert.ok(manifest.keywords.includes('n8n-community-node-package'));
	assert.equal(manifest.dependencies, undefined);
	assert.deepEqual(manifest.peerDependencies, { 'n8n-workflow': '*' });
	assert.deepEqual(manifest.files, ['dist', '!dist/tsconfig.tsbuildinfo']);
	assert.equal(manifest.repository.url, 'https://github.com/filefeed/n8n-nodes-filefeed.git');
	for (const script of ['preinstall', 'install', 'postinstall', 'prepare']) {
		assert.equal(manifest.scripts[script], undefined);
	}
	for (const file of [...manifest.n8n.nodes, ...manifest.n8n.credentials]) {
		assert.ok(fs.existsSync(path.join(root, file)), `${file} is built`);
	}
});

test('Package: each node has its codex file, its icons and the credential', () => {
	for (const [Node, name, file] of [
		[FileFeed, 'fileFeed', 'FileFeed'],
		[FileFeedTrigger, 'fileFeedTrigger', 'FileFeedTrigger'],
	]) {
		const { description } = new Node();
		assert.equal(description.name, name);
		assert.deepEqual(description.credentials, [{ name: 'fileFeedApi', required: true }]);
		const codex = JSON.parse(fs.readFileSync(path.join(root, 'dist/nodes/FileFeed', `${file}.node.json`), 'utf8'));
		assert.equal(codex.node, `n8n-nodes-filefeed.${name}`);
		for (const icon of Object.values(description.icon)) {
			const iconPath = path.join(root, 'dist/nodes/FileFeed', icon.replace('file:', ''));
			assert.ok(fs.readFileSync(iconPath, 'utf8').startsWith('<svg'), iconPath);
		}
	}
	assert.equal(new FileFeed().description.usableAsTool, true);
	assert.deepEqual(new FileFeedTrigger().description.inputs, []);
	assert.equal(new FileFeedTrigger().description.webhooks[0].httpMethod, 'POST');
});

test('Node: every operation in the list has code behind it, and the other way round', () => {
	const { operations } = require('../dist/nodes/FileFeed/shared/operations.js');
	const properties = new FileFeed().description.properties;
	const resources = properties.find((property) => property.name === 'resource').options.map((option) => option.value);
	assert.deepEqual(resources.sort(), Object.keys(operations).sort());
	for (const resource of resources) {
		const listed = properties
			.find((property) => property.name === 'operation' && property.displayOptions.show.resource.includes(resource))
			.options.map((option) => option.value);
		assert.deepEqual(listed.sort(), Object.keys(operations[resource]).sort(), resource);
	}
});

test('Source: no secret, no environment, no file system, no timers', () => {
	const files = [];
	const walk = (folder) => {
		for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
			const full = path.join(folder, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name.endsWith('.ts')) files.push(full);
		}
	};
	walk(path.join(root, 'nodes'));
	walk(path.join(root, 'credentials'));
	assert.ok(files.length >= 10);
	for (const file of files) {
		const source = fs.readFileSync(file, 'utf8');
		assert.doesNotMatch(source, /process\.env|require\(|from 'fs'|from 'node:fs'|setTimeout|setInterval|child_process/, file);
		const imports = [...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
		for (const name of imports) {
			assert.ok(name.startsWith('.') || ['n8n-workflow', 'crypto'].includes(name), `${file} imports ${name}`);
		}
	}
});

test('README: it names every operation and quotes messages the node really gives', () => {
	const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
	assert.doesNotMatch(readme, /\u2014/);
	for (const property of new FileFeed().description.properties.filter((entry) => entry.name === 'operation')) {
		for (const option of property.options) {
			assert.ok(readme.includes(`| ${option.name} |`), `README lacks the operation ${option.name}`);
		}
	}
	const eventProperty = new FileFeedTrigger().description.properties.find((entry) => entry.name === 'event');
	for (const option of eventProperty.options) {
		assert.ok(readme.includes(`| ${option.name} |`), `README lacks the event ${option.name}`);
	}
	const transport = fs.readFileSync(path.join(root, 'dist/nodes/FileFeed/shared/transport.js'), 'utf8');
	for (const message of [
		'FileFeed did not accept the API key',
		'The plan limit of this FileFeed workspace is reached',
		'This feature is not turned on for the FileFeed workspace',
		'Could not reach FileFeed',
	]) {
		assert.ok(readme.includes(message), `README lacks: ${message}`);
		assert.ok(transport.includes(message), `The node does not say: ${message}`);
	}
});

/** The files that `npm publish` would put in the package. */
function packedFiles() {
	const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' });
	return JSON.parse(out)[0].files.map((entry) => entry.path);
}

function trackedFiles() {
	const files = [];
	const skip = new Set(['node_modules', 'dist', '.git', '.claude', 'package-lock.json']);
	const walk = (folder) => {
		for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
			if (skip.has(entry.name) || entry.name.endsWith('.tgz')) continue;
			const full = path.join(folder, entry.name);
			if (entry.isDirectory()) walk(full);
			else files.push(path.relative(root, full));
		}
	};
	walk(root);
	return files;
}

// Made-up IDs that may appear as examples. Every other UUID in the tree is a
// real one from somewhere, and a real ID of a workspace does not belong here.
const EXAMPLE_IDS = new Set([
	'3f2b8c1e-5a47-4d09-9c6e-7b1a2d4f8e90',
	'f6274972-936a-4552-87aa-e5ec0c4081e2',
]);

test('Package: no ID or login name of a real workspace is in the packed files or in the source', () => {
	const packed = packedFiles();
	assert.ok(packed.includes('dist/nodes/FileFeed/FileFeed.node.js'));
	assert.ok(packed.includes('README.md'));
	const files = new Set([...packed, ...trackedFiles()]);
	for (const file of files) {
		const text = fs.readFileSync(path.join(root, file), 'utf8');
		for (const [id] of text.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)) {
			assert.ok(EXAMPLE_IDS.has(id.toLowerCase()), `${file} holds the ID ${id}`);
		}
		// The shape of a hosted SFTP username of the demo workspace.
		if (file !== 'test/package.test.js') {
			assert.doesNotMatch(text, /[a-z0-9]-demo\b/, `${file} holds a login name of a demo workspace`);
		}
	}
});

test('Package: the tarball holds the built node and nothing of the tests or the build cache', () => {
	const packed = packedFiles();
	for (const file of packed) {
		assert.ok(/^(dist\/|README\.md$|LICENSE\.md$|package\.json$)/.test(file), file);
		assert.doesNotMatch(file, /tsbuildinfo|\.test\.|stand-in|node_modules/, file);
	}
});

test('Source: the signature is compared in constant time', () => {
	// Behaviour cannot show this, so the built file is read.
	const built = fs.readFileSync(path.join(root, 'dist/nodes/FileFeed/shared/signature.js'), 'utf8');
	assert.match(built, /timingSafeEqual\)\(received, expected\)/);
	// A comparison with === or == would leak how many characters were right.
	const withoutLengthCheck = built.replace(/received\.length === expected\.length/g, '');
	assert.doesNotMatch(withoutLengthCheck, /(expected|received)[\w.()]*\s*[!=]==?|[!=]==?\s*(expected|received)/);
});

test('Release: the version has its section in the changelog, and the lockfile agrees', () => {
	const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
	assert.ok(changelog.includes(`\n## ${manifest.version}\n`), `CHANGELOG.md has no section for ${manifest.version}`);
	const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
	assert.equal(lock.version, manifest.version);
	assert.equal(lock.packages[''].version, manifest.version);
});

/** Run a script of the repo with exactly this environment for GitHub, and return its exit code. */
function exitCodeOf(script, github) {
	const env = { ...process.env, ...github };
	for (const name of ['GITHUB_ACTIONS', 'GITHUB_REF_NAME']) {
		if (!(name in github)) delete env[name];
	}
	const run = spawnSync(process.execPath, [path.join(root, script)], { env, encoding: 'utf8' });
	return { code: run.status, output: run.stdout + run.stderr };
}

test('Release: the release command goes on only in GitHub Actions', () => {
	// On a laptop n8n's release command rewrites the changelog from commit
	// messages. The check is the first half of the script itself: npm skips a
	// "prerelease" script when scripts are ignored.
	assert.equal(manifest.scripts.release, 'node scripts/release-guard.js && n8n-node release');
	assert.equal(manifest.scripts.prerelease, undefined);
	const laptop = exitCodeOf('scripts/release-guard.js', {});
	assert.equal(laptop.code, 1);
	assert.match(laptop.output, /A release is made by a tag push/);
	assert.equal(exitCodeOf('scripts/release-guard.js', { GITHUB_ACTIONS: '' }).code, 1);
	assert.equal(exitCodeOf('scripts/release-guard.js', { GITHUB_ACTIONS: 'true' }).code, 0);
});

test('Release: the publish job stops when the tag is not the version', () => {
	assert.equal(exitCodeOf('scripts/check-tag.js', { GITHUB_REF_NAME: manifest.version }).code, 0);
	for (const tag of [`v${manifest.version}`, `${manifest.version}-rc.1`, '9.9.9', '']) {
		const run = exitCodeOf('scripts/check-tag.js', { GITHUB_REF_NAME: tag });
		assert.equal(run.code, 1, tag);
		assert.match(run.output, /is not the version/, tag);
	}
	assert.equal(exitCodeOf('scripts/check-tag.js', {}).code, 1);
});

test('Workflows: no install scripts, tests before a publish, plain text', () => {
	const read = (name) => fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8');
	for (const name of ['ci.yml', 'publish.yml']) {
		const lines = read(name).split('\n').filter((line) => !line.trim().startsWith('#'));
		const installs = lines.filter((line) => /npm (ci|install)\b/.test(line));
		assert.equal(installs.length, 1, name);
		assert.match(installs[0], /npm ci --ignore-scripts/, name);
		assert.doesNotMatch(read(name), /[^\x00-\x7F]/, `${name} holds a character outside ASCII`);
		// A run with the code of a fork and the rights of this repository, and a
		// step whose failure does not count: neither belongs in these files.
		assert.doesNotMatch(lines.join('\n'), /pull_request_target|continue-on-error/, name);
	}
	const code = (name) => read(name).split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
	const publish = code('publish.yml');
	const at = (text) => {
		assert.equal(publish.split(text).length, 2, `publish.yml has "${text}" once`);
		return publish.indexOf(text);
	};
	const order = ['node scripts/check-tag.js', 'npm ci --ignore-scripts', 'npm run build', 'node --test', 'npm run release'].map(at);
	assert.deepEqual([...order].sort((a, b) => a - b), order, 'tag check, install, build, tests, release, in this order');
	assert.match(publish, /id-token: write/);
	assert.doesNotMatch(publish, /cache:/, 'the job that publishes uses no cache');
	assert.doesNotMatch(code('ci.yml'), /id-token|NPM_TOKEN/);
});
