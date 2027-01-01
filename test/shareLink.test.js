'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { standIn, run, failure, byId } = require('./setup.js');

const link = (operation, rest = {}) => ({ resource: 'shareLink', operation, ...rest });

test('Share Link: Create makes a download link for a file', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'reports/q4.csv', 'abc');

	const items = await run(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'SHARE', path: '/reports/q4.csv', additionalFields: {} }));
	const [call] = api.calls('POST', /^\/storage-links$/);
	assert.deepEqual(call.body, { connectionId: connection.id, type: 'SHARE', path: 'reports/q4.csv' });
	assert.deepEqual(Object.keys(items[0].json), ['id', 'type', 'url', 'status', 'name', 'connectionId', 'path', 'expiresAt', 'maxUses', 'useCount']);
	assert.match(items[0].json.url, /^https:\/\/example\.filefeed\.io\/l\//);
	assert.equal(items[0].json.status, 'active');
});

test('Share Link: Create makes an upload link with every field', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');

	const items = await run(
		baseUrl,
		link('create', {
			connectionId: byId(connection.id),
			linkType: 'UPLOAD',
			path: '/',
			additionalFields: {
				name: 'Send us the roster',
				password: 'eight-chars',
				expiresAt: '2027-03-01T00:00:00',
				maxUses: 5,
				maxFileSizeBytes: 1048576,
			},
			simplify: false,
		}),
	);
	const [call] = api.calls('POST', /^\/storage-links$/);
	assert.deepEqual(call.body, {
		connectionId: connection.id,
		type: 'UPLOAD',
		path: '',
		name: 'Send us the roster',
		password: 'eight-chars',
		expiresAt: new Date('2027-03-01T00:00:00').toISOString(),
		maxUses: 5,
		maxFileSizeBytes: 1048576,
	});
	// The raw answer holds the token, which is shown only once.
	assert.equal(typeof items[0].json.token, 'string');
	assert.equal(items[0].json.hasPassword, true);
});

test('Share Link: Create sends "never expires" as null, and no size limit for a download link', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	await run(
		baseUrl,
		link('create', {
			connectionId: byId(connection.id),
			linkType: 'SHARE',
			path: '/',
			additionalFields: { neverExpires: true, expiresAt: '2027-03-01T00:00:00', maxFileSizeBytes: 1048576 },
		}),
	);
	const [call] = api.calls('POST', /^\/storage-links$/);
	assert.deepEqual(call.body, { connectionId: connection.id, type: 'SHARE', path: '', expiresAt: null });
});

test('Share Link: Get and Get Many read links, with filters and a limit', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const acme = api.addConnection('Acme');
	const initech = api.addConnection('Initech');
	for (const [connection, linkType] of [[acme, 'SHARE'], [acme, 'UPLOAD'], [initech, 'UPLOAD'], [acme, 'UPLOAD']]) {
		await run(baseUrl, link('create', { connectionId: byId(connection.id), linkType, path: '/', additionalFields: {} }));
	}
	const firstId = [...api.state.links.keys()][0];

	const one = await run(baseUrl, link('get', { shareLinkId: firstId }));
	assert.equal(one[0].json.id, firstId);
	// The link itself is shown only when it is created.
	assert.equal(one[0].json.url, null);

	const all = await run(baseUrl, link('getAll', { returnAll: true, filters: {} }));
	assert.equal(all.length, 4);

	const filtered = await run(baseUrl, link('getAll', { returnAll: true, filters: { connectionId: acme.id, type: 'UPLOAD', status: 'active' } }));
	assert.equal(filtered.length, 2);
	const query = api.calls('GET', /^\/storage-links$/)[1].query;
	assert.deepEqual(query, { connectionId: acme.id, type: 'UPLOAD', status: 'active' });

	const limited = await run(baseUrl, link('getAll', { returnAll: false, limit: 3, filters: {}, simplify: false }));
	assert.equal(limited.length, 3);
	assert.ok('tokenPrefix' in limited[0].json);
});

test('Share Link: Revoke switches the link off and answers { revoked: true } with the ID', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const created = await run(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'UPLOAD', path: '/', additionalFields: {} }));

	const items = await run(baseUrl, link('revoke', { shareLinkId: created[0].json.id }));
	assert.deepEqual(items[0].json, { revoked: true, id: created[0].json.id });
	assert.equal(api.calls('DELETE', /^\/storage-links\//)[0].path, `/storage-links/${created[0].json.id}`);
	const after = await run(baseUrl, link('get', { shareLinkId: created[0].json.id }));
	assert.equal(after[0].json.status, 'revoked');

	const unknown = await failure(baseUrl, link('revoke', { shareLinkId: 'nope' }));
	assert.equal(unknown.message, 'The share link was not found');

	// "." and ".." would turn the request into one for the whole list.
	const before = api.calls('DELETE', /./).length;
	for (const id of ['.', '..']) {
		const refused = await failure(baseUrl, link('revoke', { shareLinkId: id }));
		assert.equal(refused.message, "'Share Link ID' is not an ID");
	}
	assert.equal(api.calls('DELETE', /./).length, before);
});

test('Share Link: a workspace without the feature gets a clear message', async (t) => {
	const { api, baseUrl } = await standIn(t);
	api.state.features.storageLinks = false;
	const error = await failure(baseUrl, link('getAll', { returnAll: true, filters: {} }));
	assert.equal(error.message, 'This feature is not turned on for the FileFeed workspace');
	assert.equal(error.httpCode, '404');
});
