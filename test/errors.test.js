'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { NodeApiError, NodeOperationError } = require('n8n-workflow');
const { standIn, run, failure, byId, harness, FileFeed } = require('./setup.js');

const getAll = { resource: 'connection', operation: 'getAll', returnAll: true };

test('A wrong API key gives a message about the key (401)', async (t) => {
	const { baseUrl } = await standIn(t);
	const context = harness.createExecuteContext({ apiKey: 'wrong-key', baseUrl, parameters: getAll });
	const error = await new FileFeed().execute.call(context).catch((problem) => problem);
	assert.ok(error instanceof NodeApiError);
	assert.equal(error.message, 'FileFeed did not accept the API key');
	assert.equal(error.httpCode, '401');
	assert.match(error.description, /'API Key' of the FileFeed credential/);
	assert.ok(!`${error.message} ${error.description}`.includes('wrong-key'));
});

test('An unknown connection gives "not found" with the item number (404)', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const known = api.addConnection('Acme');
	const error = await failure(
		baseUrl,
		[
			{ resource: 'connection', operation: 'get', connectionId: byId(known.id) },
			{ resource: 'connection', operation: 'get', connectionId: byId('unknown-id') },
		],
		{ items: [{ json: {} }, { json: {} }] },
	);
	assert.ok(error instanceof NodeApiError);
	assert.equal(error.message, 'The connection was not found');
	assert.equal(error.httpCode, '404');
	assert.equal(error.context.itemIndex, 1);
});

test('A name that is taken gives the message of the API (409)', async (t) => {
	const { api, baseUrl } = await standIn(t);
	api.addConnection('Acme');
	const error = await failure(baseUrl, {
		resource: 'connection',
		operation: 'create',
		name: 'Acme',
		signInMethod: 'password',
		password: 'pw-pw-pw-pw',
		additionalFields: {},
	});
	assert.equal(error.message, 'Client with name Acme already exists in this workspace');
	assert.equal(error.httpCode, '409');
	assert.match(error.description, /Choose another name/);
});

test('A pipeline folder gives a hint that is true for this node (409)', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	// The text of the backend. The node has no "force".
	api.failNext('POST', /^\/documents\/folders$/, 409, {
		statusCode: 409,
		message: '"orders" is a pipeline folder. Creating a folder here is blocked to protect pipeline data. Re-try with force=true as an admin to override.',
		error: 'Conflict',
	});
	const error = await failure(baseUrl, { resource: 'file', operation: 'createFolder', connectionId: byId(connection.id), newFolderPath: 'orders/new' });
	assert.equal(error.message, 'This folder belongs to a pipeline and is protected');
	assert.equal(error.httpCode, '409');
	assert.match(error.description, /"orders" is a pipeline folder/);
	assert.match(error.description, /FileFeed dashboard/);
	assert.doesNotMatch(error.description, /force|Choose another name/);
});

test('A plan limit gives a message about the plan (PLAN_LIMIT_REACHED)', async (t) => {
	const { api, baseUrl } = await standIn(t);
	api.failNext('POST', /^\/connections$/, 400, {
		statusCode: 400,
		message: 'Your plan allows 3 connections and 3 are in use',
		error: 'Bad Request',
		code: 'PLAN_LIMIT_REACHED',
		resource: 'connection',
		unit: 'count',
		limit: 3,
		current: 3,
	});
	const error = await failure(baseUrl, {
		resource: 'connection',
		operation: 'create',
		name: 'One more',
		signInMethod: 'password',
		password: 'pw-pw-pw-pw',
		additionalFields: {},
	});
	assert.equal(error.message, 'The plan limit of this FileFeed workspace is reached');
	assert.match(error.description, /^Your plan allows 3 connections and 3 are in use\. Upgrade the plan/);
	assert.equal(error.httpCode, '400');
});

test('A validation answer lists what the API refused (400)', async (t) => {
	const { baseUrl } = await standIn(t);
	const error = await failure(baseUrl, {
		resource: 'connection',
		operation: 'create',
		name: 'No credentials',
		signInMethod: 'password',
		password: '',
		additionalFields: {},
	});
	assert.equal(error.message, 'Either password or SSH public key must be provided for SFTP authentication');
	assert.equal(error.httpCode, '400');
});

test('Too many requests and a server fault have their own messages (429, 500)', async (t) => {
	const { api, baseUrl } = await standIn(t);
	api.failNext('GET', /^\/connections$/, 429, { statusCode: 429, message: 'ThrottlerException: Too Many Requests' });
	const throttled = await failure(baseUrl, getAll);
	assert.equal(throttled.message, 'FileFeed is receiving too many requests');
	assert.equal(throttled.httpCode, '429');

	api.failNext('GET', /^\/connections$/, 502, '<html>Bad Gateway</html>');
	const down = await failure(baseUrl, getAll);
	assert.equal(down.message, 'FileFeed could not handle the request (HTTP 502)');
	assert.equal(down.httpCode, '502');
});

test('An API that cannot be reached gives a message about the address', async (t) => {
	const { api, baseUrl } = await standIn(t);
	await api.stop();
	const error = await failure(baseUrl, getAll);
	assert.ok(error instanceof NodeApiError);
	// n8n puts its own sentence for a refused connection in front of the node's.
	assert.equal(error.message, 'The service refused the connection - perhaps it is offline');
	assert.ok(error.messages.includes('Could not reach FileFeed'));
	assert.match(error.description, /'Base URL' of the FileFeed credential/);
	assert.ok(error.description.includes(baseUrl));
});

test('A base URL that is not https is refused before the key is sent', async (t) => {
	const seen = [];
	const server = http.createServer((request, response) => {
		seen.push(request.headers['x-api-key']);
		response.end('[]');
	});
	await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
	t.after(() => server.close());

	// A plain http name that really leads to the server: only the refusal keeps the key away.
	const origin = `http://api-${server.address().port}.filefeed.test`;
	harness.mapOrigin(origin, `http://127.0.0.1:${server.address().port}`);
	const plain = await failure(origin, getAll);
	assert.ok(plain instanceof NodeOperationError);
	assert.equal(plain.message, "The 'Base URL' of the credential must start with https://");
	const nonsense = await failure('not a url', getAll);
	assert.equal(nonsense.message, "The 'Base URL' of the credential is not a URL");
	assert.deepEqual(seen, []);
});

test('A redirect is not followed, so the key stays with the address of the credential', async (t) => {
	const seen = [];
	const other = http.createServer((request, response) => {
		seen.push(request.headers['x-api-key']);
		response.setHeader('content-type', 'application/json');
		response.end('[]');
	});
	await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve));
	t.after(() => other.close());

	const { api, baseUrl } = await standIn(t);
	api.failNext('GET', /^\/connections$/, 302, '', 1, { location: `http://127.0.0.1:${other.address().port}/connections` });
	const error = await failure(baseUrl, getAll);
	assert.equal(error.message, 'FileFeed answered HTTP 302');
	assert.deepEqual(seen, []);
});

test('With "Continue On Fail" a failed item becomes an item with the message', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const known = api.addConnection('Acme');
	const items = await run(
		baseUrl,
		[
			{ resource: 'connection', operation: 'get', connectionId: byId('unknown-id') },
			{ resource: 'connection', operation: 'get', connectionId: byId(known.id) },
		],
		{ items: [{ json: {} }, { json: {} }], continueOnFail: true },
	);
	assert.equal(items.length, 2);
	assert.equal(items[0].json.error, 'The connection was not found');
	assert.match(items[0].json.description, /Check that it exists/);
	assert.deepEqual(items[0].pairedItem, { item: 0 });
	assert.equal(items[1].json.id, known.id);
	assert.deepEqual(items[1].pairedItem, { item: 1 });
});

test('An operation that does not exist is refused', async (t) => {
	const { baseUrl } = await standIn(t);
	const error = await failure(baseUrl, { resource: 'file', operation: 'deleteFolder' });
	assert.ok(error instanceof NodeOperationError);
	assert.match(error.message, /"deleteFolder" is not known/);
});
