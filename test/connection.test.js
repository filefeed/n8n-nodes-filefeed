'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { standIn, run, failure, byId, harness, API_KEY, FileFeed } = require('./setup.js');

test('Connection: Create sends a hosted SFTP login with a password', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const items = await run(baseUrl, {
		resource: 'connection',
		operation: 'create',
		name: '  Acme Payroll ',
		signInMethod: 'password',
		password: 'long-random-password',
		additionalFields: { ipAllowList: '203.0.113.10, 198.51.100.0/24\n192.0.2.1' },
		simplify: true,
	});
	const [call] = api.calls('POST', /^\/connections$/);
	assert.deepEqual(call.body, {
		name: 'Acme Payroll',
		type: 'SFTP',
		useHostedSFTP: true,
		awsPassword: 'long-random-password',
		ipWhitelist: ['203.0.113.10', '198.51.100.0/24', '192.0.2.1'],
	});
	assert.equal(call.headers['x-api-key'], API_KEY);
	assert.equal(call.headers['filefeed-version'], '2026-05-25');
	assert.equal(call.headers['user-agent'], 'n8n-nodes-filefeed');
	assert.equal(items.length, 1);
	assert.deepEqual(Object.keys(items[0].json), [
		'id', 'name', 'type', 'sftpHost', 'sftpPort', 'sftpUsername', 'emailAddress', 'ipAllowList', 'createdAt', 'updatedAt',
	]);
	assert.equal(items[0].json.sftpHost, 'sftp.filefeed.io');
	assert.equal(items[0].json.sftpUsername, 'acme-payroll--example');
	// The API answers with JSON text here; the node gives a list.
	assert.deepEqual(items[0].json.ipAllowList, ['203.0.113.10', '198.51.100.0/24', '192.0.2.1']);
	assert.deepEqual(items[0].pairedItem, { item: 0 });
	// The password never comes back.
	assert.ok(!JSON.stringify(items[0].json).includes('long-random-password'));
});

test('Connection: Create with an SSH public key sends no password', async (t) => {
	const { api, baseUrl } = await standIn(t);
	await run(baseUrl, {
		resource: 'connection',
		operation: 'create',
		name: 'Key only',
		signInMethod: 'publicKey',
		password: 'must-not-be-sent',
		publicKeys: 'ssh-ed25519 AAAAC3Nza partner@example.com\n',
		additionalFields: {},
	});
	const [call] = api.calls('POST', /^\/connections$/);
	assert.equal(call.body.awsPublicKey, 'ssh-ed25519 AAAAC3Nza partner@example.com');
	assert.ok(!('awsPassword' in call.body));
	assert.ok(!('ipWhitelist' in call.body));
});

test('Connection: Create with both sends password and key', async (t) => {
	const { api, baseUrl } = await standIn(t);
	await run(baseUrl, {
		resource: 'connection',
		operation: 'create',
		name: 'Both',
		signInMethod: 'both',
		password: 'pw-pw-pw-pw',
		publicKeys: 'ssh-ed25519 AAAA',
		additionalFields: {},
	});
	const [call] = api.calls('POST', /^\/connections$/);
	assert.equal(call.body.awsPassword, 'pw-pw-pw-pw');
	assert.equal(call.body.awsPublicKey, 'ssh-ed25519 AAAA');
});

test('Connection: Get reads one connection, by ID or from the list', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const simple = await run(baseUrl, { resource: 'connection', operation: 'get', connectionId: byId(connection.id) });
	assert.equal(simple[0].json.id, connection.id);
	assert.equal(Object.keys(simple[0].json).length, 10);
	assert.deepEqual(simple[0].json.ipAllowList, []);

	const raw = await run(baseUrl, {
		resource: 'connection',
		operation: 'get',
		connectionId: { mode: 'list', value: connection.id },
		simplify: false,
	});
	assert.equal(raw[0].json.sftpServer.host, 'sftp.filefeed.io');
	assert.equal(api.calls('GET', new RegExp(`^/connections/${connection.id}$`)).length, 2);
});

test('Connection: Get with an empty connection stops before any request', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const error = await failure(baseUrl, { resource: 'connection', operation: 'get', connectionId: byId('  ') });
	assert.equal(error.message, "'Connection' is empty");
	assert.equal(api.state.requests.length, 0);
});

test('Connection: an ID of "." or ".." is refused before any request', async (t) => {
	const { api, baseUrl } = await standIn(t);
	for (const id of ['.', '..', ' .. ']) {
		for (const operation of ['get', 'update']) {
			const error = await failure(baseUrl, { resource: 'connection', operation, connectionId: byId(id), updateFields: { name: 'x' } });
			assert.equal(error.message, "'Connection' is not an ID", `${operation} "${id}"`);
		}
	}
	assert.equal(api.state.requests.length, 0);
});

test('Connection: an ID with a slash or a question mark stays one segment of the path', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const error = await failure(baseUrl, { resource: 'connection', operation: 'get', connectionId: byId('../account?x=1') });
	assert.equal(error.message, 'The connection was not found');
	const [call] = api.state.requests;
	assert.equal(call.path, '/connections/..%2Faccount%3Fx%3D1');
	assert.deepEqual(call.query, {});
});

test('Connection: Get Many returns all, or only up to the limit', async (t) => {
	const { api, baseUrl } = await standIn(t);
	for (let n = 1; n <= 5; n++) api.addConnection(`Connection ${n}`);
	api.addConnection('Inbox', 'EMAIL');

	const all = await run(baseUrl, { resource: 'connection', operation: 'getAll', returnAll: true });
	assert.equal(all.length, 6);
	assert.equal(all[5].json.emailAddress, 'inbox@in.filefeed.io');
	assert.ok(all.every((item) => item.pairedItem.item === 0));

	const some = await run(baseUrl, { resource: 'connection', operation: 'getAll', returnAll: false, limit: 2, simplify: false });
	assert.equal(some.length, 2);
	assert.ok('sftpServer' in some[0].json);
});

test('Connection: Update sends only the fields that were added', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const items = await run(baseUrl, {
		resource: 'connection',
		operation: 'update',
		connectionId: byId(connection.id),
		updateFields: { name: 'Acme 2', password: 'new-password-1', ipAllowList: '' },
	});
	const [call] = api.calls('PATCH', /^\/connections\//);
	// An empty allow list is a request: it lifts the restriction.
	assert.deepEqual(call.body, { name: 'Acme 2', awsPassword: 'new-password-1', ipWhitelist: [] });
	assert.equal(items[0].json.name, 'Acme 2');

	await run(baseUrl, {
		resource: 'connection',
		operation: 'update',
		connectionId: byId(connection.id),
		updateFields: { publicKeys: '' },
	});
	assert.deepEqual(api.calls('PATCH', /^\/connections\//)[1].body, { awsPublicKey: '' });
});

test('Connection: Update with no field stops before any request', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const error = await failure(baseUrl, {
		resource: 'connection',
		operation: 'update',
		connectionId: byId(connection.id),
		updateFields: {},
	});
	assert.equal(error.message, "'Update Fields' is empty");
	assert.equal(api.calls('PATCH', /./).length, 0);
});

test('Connection list for the picker: filter by name, SFTP only where asked', async (t) => {
	const { api, baseUrl } = await standIn(t);
	api.addConnection('Zeta Foods');
	api.addConnection('Acme Payroll');
	api.addConnection('Acme Inbox', 'EMAIL');
	const context = harness.createLoadOptionsContext({ apiKey: API_KEY, baseUrl });
	const node = new FileFeed();

	const all = await node.methods.listSearch.searchConnections.call(context);
	assert.deepEqual(all.results.map((entry) => entry.name), ['Acme Inbox', 'Acme Payroll', 'Zeta Foods']);

	const filtered = await node.methods.listSearch.searchConnections.call(context, 'acme');
	assert.deepEqual(filtered.results.map((entry) => entry.name), ['Acme Inbox', 'Acme Payroll']);

	const sftp = await node.methods.listSearch.searchSftpConnections.call(context, 'ACME');
	assert.deepEqual(sftp.results.map((entry) => entry.name), ['Acme Payroll']);
	assert.equal(sftp.results[0].value, [...api.state.connections.values()][1].id);
});
