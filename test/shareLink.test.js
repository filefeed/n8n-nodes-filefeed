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
			uploadFolderPath: '/',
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
			linkType: 'SHARE_ALL',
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
	for (const [connection, linkType] of [[acme, 'SHARE_ALL'], [acme, 'UPLOAD'], [initech, 'UPLOAD'], [acme, 'UPLOAD']]) {
		await run(baseUrl, link('create', { connectionId: byId(connection.id), linkType, uploadFolderPath: '/', additionalFields: {} }));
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
	const created = await run(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'UPLOAD', uploadFolderPath: '/', additionalFields: {} }));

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

// ---------------------------------------------------------------- the root

// What a path that is an expression becomes when the earlier node found
// nothing: the text itself is empty, or the part of it that was the expression.
const ROOT_FORMS = ['', '/', '//', '   ', ' / ', `/${''}`, undefined, null];
const HOLES = ['reports/', 'reports//q4.csv', '//reports/q4.csv', 'reports/ /q4.csv', `reports/${''}`];

test('Share Link: a download link with an empty path is refused before any request', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'reports/q4.csv', 'abc');
	for (const path of ROOT_FORMS) {
		const error = await failure(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'SHARE', path, additionalFields: {} }));
		assert.equal(error.message, "'Path' is empty, so the link would open every file of the connection", JSON.stringify(path));
		assert.match(error.description, /Download Link for the Whole Connection/);
	}
	assert.equal(api.calls('POST', /^\/storage-links$/).length, 0);
	assert.equal(api.state.links.size, 0);
});

test('Share Link: Create with no link type asks for a path, and shares nothing without one', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	// The value the node falls back to must be the type that needs a path.
	for (const parameters of [{ path: '' }, {}, { path: '/' }]) {
		const error = await failure(baseUrl, link('create', { connectionId: byId(connection.id), additionalFields: {}, ...parameters }));
		assert.equal(error.message, "'Path' is empty, so the link would open every file of the connection", JSON.stringify(parameters));
	}
	assert.equal(api.calls('POST', /^\/storage-links$/).length, 0);
});

test('Share Link: the whole connection is a link type of its own, and only that type leads to the root', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	// A path that was typed before the type was changed is not read.
	const items = await run(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'SHARE_ALL', path: 'reports/q4.csv', uploadFolderPath: 'inbox', additionalFields: {} }));
	assert.deepEqual(api.calls('POST', /^\/storage-links$/)[0].body, { connectionId: connection.id, type: 'SHARE', path: '' });
	assert.equal(items[0].json.type, 'SHARE');
	assert.equal(items[0].json.path, '');

	// A type the node does not know makes no link, whatever the path says.
	api.putFile(connection.id, 'reports/q4.csv', 'abc');
	for (const linkType of ['share', 'ALL', '', 'SHARE_ALL ']) {
		for (const path of ['', 'reports/q4.csv']) {
			const error = await failure(baseUrl, link('create', { connectionId: byId(connection.id), linkType, path, additionalFields: {} }));
			assert.equal(error.message, "'Link Type' is not a known link type", JSON.stringify([linkType, path]));
		}
	}
	assert.equal(api.calls('POST', /^\/storage-links$/).length, 1);
});

test('Share Link: a download link whose path has an empty part is refused before any request', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'reports/q4.csv', 'abc');
	api.putFile(connection.id, 'reports/salaries.csv', 'private');
	// "reports/{{name}}" with no name would share the whole folder in place of one file.
	for (const path of HOLES) {
		const error = await failure(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'SHARE', path, additionalFields: {} }));
		assert.equal(error.message, "'Path' has an empty part", JSON.stringify(path));
		assert.match(error.description, /expression/);
	}
	assert.equal(api.calls('POST', /^\/storage-links$/).length, 0);

	// A part with a space around it would be the name of another file without the space.
	for (const path of ['reports/ q4.csv', 'reports /q4.csv']) {
		const error = await failure(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'SHARE', path, additionalFields: {} }));
		assert.equal(error.message, "'Path' has a part that starts or ends with a space", JSON.stringify(path));
	}
	assert.equal(api.calls('POST', /^\/storage-links$/).length, 0);

	// A folder written without a hole is shared, and so is a path with one "/" in front.
	for (const [path, sent] of [['reports', 'reports'], ['/reports/q4.csv', 'reports/q4.csv'], [' reports/q4.csv ', 'reports/q4.csv']]) {
		await run(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'SHARE', path, additionalFields: {} }));
		assert.equal(api.calls('POST', /^\/storage-links$/).pop().body.path, sent);
	}
});

test('Share Link: an upload link reads an empty folder path as the root folder, and never the path of a download link', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	// An upload link shows no file and replaces none, so the root is a valid folder for it.
	for (const uploadFolderPath of ROOT_FORMS) {
		await run(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'UPLOAD', uploadFolderPath, path: 'reports/q4.csv', additionalFields: {} }));
		assert.deepEqual(api.calls('POST', /^\/storage-links$/).pop().body, { connectionId: connection.id, type: 'UPLOAD', path: '' }, JSON.stringify(uploadFolderPath));
	}
	await run(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'UPLOAD', uploadFolderPath: '/inbox/2027/', path: '', additionalFields: {} }));
	assert.equal(api.calls('POST', /^\/storage-links$/).pop().body.path, 'inbox/2027');

	// "clients/{{id}}/in" with no id would collect the files in "clients/in".
	const before = api.calls('POST', /^\/storage-links$/).length;
	for (const uploadFolderPath of ['clients//in', 'clients/ /in/']) {
		const error = await failure(baseUrl, link('create', { connectionId: byId(connection.id), linkType: 'UPLOAD', uploadFolderPath, additionalFields: {} }));
		assert.equal(error.message, "'Folder Path' has an empty part", uploadFolderPath);
	}
	assert.equal(api.calls('POST', /^\/storage-links$/).length, before);
});

test('Share Link: the path field shows for its link type only', () => {
	const { FileFeed } = require('./setup.js');
	const properties = new FileFeed().description.properties;
	const shownFor = (name) => properties.filter((property) => property.name === name && property.displayOptions.show.resource.includes('shareLink')).map((property) => property.displayOptions.show.linkType);
	assert.deepEqual(shownFor('path'), [['SHARE']]);
	assert.deepEqual(shownFor('uploadFolderPath'), [['UPLOAD']]);
	const linkType = properties.find((property) => property.name === 'linkType');
	assert.deepEqual(linkType.options.map((option) => option.value), ['SHARE', 'SHARE_ALL', 'UPLOAD']);
	// The default asks for a path, so nothing is shared by leaving the fields alone.
	assert.equal(linkType.default, 'SHARE');
	const path = properties.find((property) => property.name === 'path' && property.displayOptions.show.resource.includes('shareLink'));
	assert.equal(path.default, '');
	assert.equal(path.required, true);
});
