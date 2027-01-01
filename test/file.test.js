'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { standIn, run, failure, byId, harness } = require('./setup.js');

/**
 * A plain http name for storage that really leads to the stand-in. When the
 * node refuses the address nothing arrives; when it does not, the request does.
 */
function plainHttpStorage(api, baseUrl) {
	const origin = `http://storage-${new URL(baseUrl).port}.filefeed.test`;
	harness.mapOrigin(origin, baseUrl);
	api.state.storageBaseUrl = origin;
}

/** The credential holds an https address that leads to the stand-in. */
function httpsApi(baseUrl) {
	const origin = `https://api-${new URL(baseUrl).port}.filefeed.test`;
	harness.mapOrigin(origin, baseUrl);
	return origin;
}

const file = (connection, operation, rest = {}) => ({
	resource: 'file',
	operation,
	connectionId: byId(connection.id),
	...rest,
});

const binaryItem = (bytes, fileName = 'report.csv', mimeType = 'text/csv') => ({
	json: {},
	binary: { data: { data: Buffer.from(bytes).toString('base64'), fileName, mimeType } },
});

// ---------------------------------------------------------------- Get Many

test('File: Get Many lists folders and files of a folder', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'inbox/a.csv', 'aaa');
	api.putFile(connection.id, 'inbox/b.csv', 'bbbb');
	api.putFile(connection.id, 'inbox/2026/c.csv', 'c');
	api.putFile(connection.id, 'other.txt', 'x');

	const items = await run(baseUrl, file(connection, 'getAll', { folderPath: '/inbox/', returnAll: true }));
	assert.deepEqual(
		items.map((item) => [item.json.type, item.json.path, item.json.size]),
		[
			['folder', 'inbox/2026', undefined],
			['file', 'inbox/a.csv', 3],
			['file', 'inbox/b.csv', 4],
		],
	);
	assert.equal(items[0].json.connectionId, connection.id);
	assert.equal(api.calls('GET', /browse/)[0].query.path, 'inbox');

	// "/" is the root: no path is sent.
	const root = await run(baseUrl, file(connection, 'getAll', { folderPath: '/', returnAll: true }));
	assert.deepEqual(root.map((item) => item.json.name), ['inbox', 'other.txt']);
	assert.ok(!('path' in api.calls('GET', /browse/)[1].query));
});

test('File: Get Many follows the page token until the folder is read', async (t) => {
	const { api, baseUrl } = await standIn(t, { browsePageSize: 2 });
	const connection = api.addConnection('Acme');
	for (let n = 1; n <= 5; n++) api.putFile(connection.id, `f${n}.csv`, 'x');

	const all = await run(baseUrl, file(connection, 'getAll', { returnAll: true }));
	assert.deepEqual(all.map((item) => item.json.name), ['f1.csv', 'f2.csv', 'f3.csv', 'f4.csv', 'f5.csv']);
	const calls = api.calls('GET', /browse/);
	assert.equal(calls.length, 3);
	assert.equal(calls[0].query.token, undefined);
	assert.ok(calls[1].query.token && calls[2].query.token && calls[1].query.token !== calls[2].query.token);
});

test('File: Get Many stops asking when the limit is reached', async (t) => {
	const { api, baseUrl } = await standIn(t, { browsePageSize: 2 });
	const connection = api.addConnection('Acme');
	for (let n = 1; n <= 9; n++) api.putFile(connection.id, `f${n}.csv`, 'x');

	const some = await run(baseUrl, file(connection, 'getAll', { returnAll: false, limit: 3 }));
	assert.deepEqual(some.map((item) => item.json.name), ['f1.csv', 'f2.csv', 'f3.csv']);
	assert.equal(api.calls('GET', /browse/).length, 2);
});

test('File: Get Many can return files only or folders only', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'a.csv', 'a');
	api.putFile(connection.id, 'sub/b.csv', 'b');

	const files = await run(baseUrl, file(connection, 'getAll', { returnAll: true, options: { return: 'files' } }));
	assert.deepEqual(files.map((item) => item.json.path), ['a.csv']);
	const folders = await run(baseUrl, file(connection, 'getAll', { returnAll: true, options: { return: 'folders' } }));
	assert.deepEqual(folders.map((item) => item.json.path), ['sub']);
});

// ---------------------------------------------------------------- Download

test('File: Download returns the bytes as binary data', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const bytes = crypto.randomBytes(70_000);
	api.putFile(connection.id, 'inbox/photo.bin', bytes, 'application/x-test');

	const items = await run(baseUrl, file(connection, 'download', { filePath: '/inbox/photo.bin', binaryPropertyName: 'attachment' }));
	assert.equal(items.length, 1);
	const binary = items[0].binary.attachment;
	assert.ok(Buffer.from(binary.data, 'base64').equals(bytes));
	assert.equal(binary.fileName, 'photo.bin');
	assert.equal(binary.mimeType, 'application/x-test');
	assert.deepEqual(items[0].json, {
		connectionId: connection.id,
		path: 'inbox/photo.bin',
		filename: 'photo.bin',
		mimetype: 'application/x-test',
		size: 70_000,
	});
	// The signed address is not part of the output, and storage never sees the key.
	assert.ok(!JSON.stringify(items[0].json).includes('/storage/'));
	const storageCall = api.calls('GET', /^\/storage\/get\//)[0];
	assert.equal(storageCall.headers['x-api-key'], undefined);
	assert.equal(api.state.keyLeakedToStorage, undefined);
});

test('File: Download of a missing file says the file was not found', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const error = await failure(baseUrl, file(connection, 'download', { filePath: 'nope.csv', binaryPropertyName: 'data' }));
	assert.equal(error.message, 'The file was not found');
	assert.equal(error.httpCode, '404');
	assert.match(error.description, /File not found\. Check that it exists/);
});

test('File: Download reports when storage refuses the signed address', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'a.csv', 'abc');
	api.failNext('GET', /^\/storage\/get\//, 403, '<Error/>');
	const error = await failure(baseUrl, file(connection, 'download', { filePath: 'a.csv', binaryPropertyName: 'data' }));
	assert.equal(error.message, 'Could not read the file from storage');
	assert.match(error.description, /Storage answered HTTP 403/);
	assert.ok(!error.description.includes('/storage/'));
});

test('File: Get Download Link returns the link and its lifetime', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'a.csv', 'abc', 'text/csv');
	const items = await run(baseUrl, file(connection, 'getDownloadLink', { filePath: 'a.csv' }));
	assert.match(items[0].json.url, /\/storage\/get\//);
	assert.equal(items[0].json.expiresIn, 900);
	assert.equal(items[0].json.filename, 'a.csv');
	assert.equal(items[0].json.path, 'a.csv');
	assert.equal(api.calls('GET', /^\/storage\//).length, 0);
});

// ---------------------------------------------------------------- Upload

test('File: Upload sends a small file with one PUT', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const bytes = Buffer.from('id,name\n1,Ann\n');

	const items = await run(
		baseUrl,
		file(connection, 'upload', { folderPath: '/inbox/2026/', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem(bytes)] },
	);
	const stored = api.state.files.get(connection.id).get('inbox/2026/report.csv');
	assert.ok(stored.bytes.equals(bytes));
	assert.equal(stored.contentType, 'text/csv');
	assert.deepEqual(items[0].json, {
		connectionId: connection.id,
		path: 'inbox/2026/report.csv',
		filename: 'report.csv',
		size: bytes.length,
		parts: 1,
	});
	const ticket = api.calls('POST', /upload-url/)[0].body;
	assert.deepEqual(ticket, {
		connectionId: connection.id,
		path: 'inbox/2026',
		filename: 'report.csv',
		size: bytes.length,
		contentType: 'text/csv',
	});
	const put = api.calls('PUT', /^\/storage\/single\//)[0];
	assert.equal(put.headers['content-type'], 'text/csv');
	assert.equal(put.headers['x-api-key'], undefined);
	assert.equal(api.state.keyLeakedToStorage, undefined);
	assert.equal(api.calls('POST', /upload-complete/).length, 0);
});

test('File: Upload to the root folder sends no path, and takes a file name from the options', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const items = await run(
		baseUrl,
		file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: { fileName: 'renamed.csv' } }),
		{ items: [binaryItem('abc')] },
	);
	assert.equal(items[0].json.path, 'renamed.csv');
	assert.ok(!('path' in api.calls('POST', /upload-url/)[0].body));
	assert.ok(api.state.files.get(connection.id).has('renamed.csv'));
});

test('File: Upload sends a large file in parts, from memory', async (t) => {
	const { api, baseUrl } = await standIn(t, { multipartThreshold: 1000, partSize: 400 });
	const connection = api.addConnection('Acme');
	const bytes = crypto.randomBytes(1850);

	const items = await run(
		baseUrl,
		file(connection, 'upload', { folderPath: 'big', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem(bytes, 'big.bin', 'application/octet-stream')] },
	);
	assert.ok(api.state.files.get(connection.id).get('big/big.bin').bytes.equals(bytes));
	assert.equal(items[0].json.parts, 5);
	assert.equal(items[0].json.size, 1850);
	assert.deepEqual(api.calls('PUT', /^\/storage\/part\//).map((call) => call.size), [400, 400, 400, 400, 250]);
	const complete = api.calls('POST', /upload-complete/)[0].body;
	assert.deepEqual(complete.parts.map((part) => part.partNumber), [1, 2, 3, 4, 5]);
	assert.ok(complete.parts.every((part) => /^"[0-9a-f]{32}"$/.test(part.etag)));
	assert.equal(complete.path, 'big/big.bin');
	assert.equal(api.calls('POST', /upload-abort/).length, 0);
});

test('File: Upload reads a large file from the binary store as a stream, whatever the chunk size', async (t) => {
	const { api, baseUrl } = await standIn(t, { multipartThreshold: 1000, partSize: 400 });
	const connection = api.addConnection('Acme');
	const bytes = crypto.randomBytes(2000);
	const binaryStore = new Map([['filesystem:abc', bytes]]);

	for (const streamChunkSize of [64, 333, 400, 5000]) {
		api.state.requests.length = 0;
		const capture = {};
		const items = await run(
			baseUrl,
			file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: { overwrite: true } }),
			{
				items: [{ json: {}, binary: { data: { id: 'filesystem:abc', data: 'filesystem', fileName: 'stream.bin', mimeType: 'application/octet-stream' } } }],
				binaryStore,
				streamChunkSize,
				capture,
			},
		);
		assert.ok(api.state.files.get(connection.id).get('stream.bin').bytes.equals(bytes), `chunk size ${streamChunkSize}`);
		assert.equal(items[0].json.parts, 5);
		assert.deepEqual(api.calls('PUT', /^\/storage\/part\//).map((call) => call.size), [400, 400, 400, 400, 400]);
		// The file is never read into memory as a whole.
		assert.equal(capture.context.wholeFileReads, 0);
	}
});

test('File: Upload tries a part again when storage answers 500 once', async (t) => {
	const { api, baseUrl } = await standIn(t, { multipartThreshold: 1000, partSize: 400 });
	const connection = api.addConnection('Acme');
	const bytes = crypto.randomBytes(1200);
	api.failNext('PUT', /^\/storage\/part\//, 500, '<Error/>');

	await run(
		baseUrl,
		file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem(bytes, 'retry.bin')] },
	);
	assert.ok(api.state.files.get(connection.id).get('retry.bin').bytes.equals(bytes));
	assert.equal(api.calls('PUT', /^\/storage\/part\//).length, 4);
});

test('File: Upload stops and aborts when storage refuses a part', async (t) => {
	const { api, baseUrl } = await standIn(t, { multipartThreshold: 1000, partSize: 400 });
	const connection = api.addConnection('Acme');
	api.failNext('PUT', /^\/storage\/part\//, 403, '<Error/>', 5);

	const error = await failure(
		baseUrl,
		file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem(crypto.randomBytes(1200), 'refused.bin')] },
	);
	assert.equal(error.message, 'Could not send refused.bin (part 1 of 3) to storage');
	assert.match(error.description, /Storage answered HTTP 403/);
	// A 403 is final: one attempt, then the upload is aborted so no part stays behind.
	assert.equal(api.calls('PUT', /^\/storage\/part\//).length, 1);
	const abort = api.calls('POST', /upload-abort/);
	assert.equal(abort.length, 1);
	assert.equal(abort[0].body.path, 'refused.bin');
	assert.equal([...api.state.uploads.values()][0].state, 'aborted');
	assert.ok(!api.state.files.get(connection.id).has('refused.bin'));
	assert.equal(api.calls('POST', /upload-complete/).length, 0);
});

test('File: Upload gives up after three attempts when storage keeps answering 500', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.failNext('PUT', /^\/storage\/single\//, 503, '<Error/>', 10);
	const error = await failure(
		baseUrl,
		file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem('abc')] },
	);
	assert.equal(error.message, 'Could not send report.csv to storage');
	assert.equal(api.calls('PUT', /^\/storage\/single\//).length, 3);
});

test('File: Upload stops when storage gives no ETag for a part', async (t) => {
	const { api, baseUrl } = await standIn(t, { multipartThreshold: 1000, partSize: 400 });
	const connection = api.addConnection('Acme');
	api.state.omitEtag = true;
	const error = await failure(
		baseUrl,
		file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem(crypto.randomBytes(1200), 'noetag.bin')] },
	);
	assert.match(error.description, /Storage gave no ETag/);
	assert.equal(api.calls('POST', /upload-abort/).length, 1);
	assert.equal(api.calls('POST', /upload-complete/).length, 0);
});

test('File: Upload refuses a storage address that is not https', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	plainHttpStorage(api, baseUrl);
	const error = await failure(
		baseUrl,
		file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem('abc')] },
	);
	assert.equal(error.message, 'FileFeed sent a storage address that is not https');
	assert.equal(api.calls('PUT', /./).length, 0);
	assert.equal(api.state.files.get(connection.id).size, 0);
});

test('File: Upload in parts refuses a part address that is not https, and aborts', async (t) => {
	const { api, baseUrl } = await standIn(t, { multipartThreshold: 1000, partSize: 400 });
	const connection = api.addConnection('Acme');
	plainHttpStorage(api, baseUrl);
	const error = await failure(
		baseUrl,
		file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem(crypto.randomBytes(1200), 'big.bin')] },
	);
	assert.equal(error.message, 'FileFeed sent a storage address that is not https');
	assert.equal(api.calls('PUT', /./).length, 0);
	assert.equal(api.calls('POST', /upload-abort/).length, 1);
	assert.equal(api.calls('POST', /upload-complete/).length, 0);
});

test('File: Download refuses a storage address that is not https', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'inbox/report.csv', 'a,b\n1,2\n', 'text/csv');
	plainHttpStorage(api, baseUrl);
	const error = await failure(baseUrl, file(connection, 'download', { filePath: 'inbox/report.csv', binaryPropertyName: 'data' }));
	assert.equal(error.message, 'FileFeed sent a storage address that is not https');
	assert.equal(api.calls('GET', /^\/storage\//).length, 0);
});

test('File: with an https API, a storage address on http is refused even for the local machine', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'inbox/report.csv', 'a,b\n1,2\n', 'text/csv');
	const secure = httpsApi(baseUrl);

	// The https address works for the API itself.
	const listed = await run(secure, file(connection, 'getAll', { folderPath: 'inbox', returnAll: true, options: {} }));
	assert.equal(listed.length, 1);

	// The stand-in hands out storage addresses on http://127.0.0.1.
	const down = await failure(secure, file(connection, 'download', { filePath: 'inbox/report.csv', binaryPropertyName: 'data' }));
	assert.equal(down.message, 'FileFeed sent a storage address that is not https');
	const up = await failure(
		secure,
		file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem('abc')] },
	);
	assert.equal(up.message, 'FileFeed sent a storage address that is not https');
	assert.equal(api.state.requests.filter((entry) => entry.path.startsWith('/storage/')).length, 0);
});

test('File: Upload in parts stops and aborts when the file is shorter or longer than n8n said', async (t) => {
	const { api, baseUrl } = await standIn(t, { multipartThreshold: 1000, partSize: 400 });
	const connection = api.addConnection('Acme');
	const binaryStore = new Map([['filesystem:abc', crypto.randomBytes(1000)]]);
	const items = [{ json: {}, binary: { data: { id: 'filesystem:abc', data: 'filesystem', fileName: 'moving.bin', mimeType: 'application/octet-stream' } } }];
	const upload = file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: {} });

	// n8n said 2000 bytes (five parts), the stream gives 1000 (three parts).
	const shorter = await failure(baseUrl, upload, { items, binaryStore, reportedSize: 2000 });
	assert.equal(shorter.message, 'The file changed while it was being sent');
	assert.equal(api.calls('POST', /upload-abort/).length, 1);

	// n8n said 1100 bytes (three parts), the stream gives 1000: the count of parts fits, the size does not.
	const sameCount = await failure(baseUrl, upload, { items, binaryStore, reportedSize: 1100 });
	assert.equal(sameCount.message, 'The file changed while it was being sent');
	assert.equal(api.calls('POST', /upload-abort/).length, 2);

	// n8n said 1000 bytes, the stream gives 2000: there is no address for part four.
	binaryStore.set('filesystem:abc', crypto.randomBytes(2000));
	const longer = await failure(baseUrl, upload, { items, binaryStore, reportedSize: 1000 });
	assert.equal(longer.message, 'The file is larger than the size n8n reported for it');
	assert.equal(api.calls('POST', /upload-abort/).length, 3);

	assert.equal(api.calls('POST', /upload-complete/).length, 0);
	assert.equal(api.state.files.get(connection.id).size, 0);
});

test('File: Upload sends an empty file as one empty part when the API answers with parts', async (t) => {
	// The API answers with parts for any size when the folder belongs to a pipeline.
	const { api, baseUrl } = await standIn(t, { multipartThreshold: -1, partSize: 400 });
	const connection = api.addConnection('Acme');
	const upload = (name) => file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: { fileName: name } });

	const fromMemory = await run(baseUrl, upload('empty-1.csv'), { items: [binaryItem('', 'empty.csv')] });
	assert.deepEqual(fromMemory[0].json, { connectionId: connection.id, path: 'empty-1.csv', filename: 'empty-1.csv', size: 0, parts: 1 });

	const binaryStore = new Map([['filesystem:empty', Buffer.alloc(0)]]);
	const fromStore = await run(baseUrl, upload('empty-2.csv'), {
		items: [{ json: {}, binary: { data: { id: 'filesystem:empty', data: 'filesystem', fileName: 'empty.csv', mimeType: 'text/csv' } } }],
		binaryStore,
	});
	assert.equal(fromStore[0].json.parts, 1);

	assert.deepEqual(api.calls('PUT', /^\/storage\/part\//).map((call) => call.size), [0, 0]);
	assert.equal(api.state.files.get(connection.id).get('empty-1.csv').bytes.length, 0);
	assert.equal(api.state.files.get(connection.id).get('empty-2.csv').bytes.length, 0);
	assert.equal(api.calls('POST', /upload-abort/).length, 0);
});

test('File: Upload without Overwrite stops when the name is taken, on the API that is live today', async (t) => {
	const { api, baseUrl } = await standIn(t, { contract: 'old' });
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'inbox/report.csv', 'old content');

	const error = await failure(
		baseUrl,
		file(connection, 'upload', { folderPath: 'inbox', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem('new content')] },
	);
	assert.equal(error.message, 'A file named "inbox/report.csv" already exists');
	assert.match(error.description, /Turn on 'Overwrite'/);
	assert.equal(error.httpCode, '409');
	assert.equal(api.state.files.get(connection.id).get('inbox/report.csv').bytes.toString(), 'old content');
	// Nothing was asked of the upload routes.
	assert.equal(api.calls('POST', /upload-url/).length, 0);
	assert.equal(api.calls('PUT', /./).length, 0);
});

test('File: Upload to an unknown connection stops at the look, before any upload route', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const error = await failure(
		baseUrl,
		{ resource: 'file', operation: 'upload', connectionId: byId('unknown-id'), folderPath: '/', binaryPropertyName: 'data', options: {} },
		{ items: [binaryItem('abc')] },
	);
	assert.equal(error.message, 'The connection was not found');
	assert.equal(error.httpCode, '404');
	// "Connection not found" is not "the name is free".
	assert.equal(api.calls('POST', /upload-url/).length, 0);
});

test('File: Upload with Overwrite replaces the file, on the API that is live today', async (t) => {
	const { api, baseUrl } = await standIn(t, { contract: 'old' });
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'report.csv', 'old content');

	await run(
		baseUrl,
		file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: { overwrite: true } }),
		{ items: [binaryItem('new content')] },
	);
	assert.equal(api.state.files.get(connection.id).get('report.csv').bytes.toString(), 'new content');
	// First with the field, which that API refuses, then without it.
	const tickets = api.calls('POST', /upload-url/);
	assert.equal(tickets.length, 2);
	assert.equal(tickets[0].body.overwrite, true);
	assert.ok(!('overwrite' in tickets[1].body));
	assert.equal(api.calls('GET', /metadata/).length, 0);
});

test('File: Upload with Overwrite sends the field once, on the API that refuses a taken name', async (t) => {
	const { api, baseUrl } = await standIn(t, { contract: 'new' });
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'report.csv', 'old content');

	await run(
		baseUrl,
		file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: { overwrite: true } }),
		{ items: [binaryItem('new content')] },
	);
	assert.equal(api.state.files.get(connection.id).get('report.csv').bytes.toString(), 'new content');
	assert.equal(api.calls('POST', /upload-url/).length, 1);
});

test('File: Upload maps a 409 DESTINATION_EXISTS of the API', async (t) => {
	const { api, baseUrl } = await standIn(t, { contract: 'new' });
	const connection = api.addConnection('Acme');
	// The name is taken between the look and the ticket.
	api.failNext('POST', /upload-url/, 409, {
		statusCode: 409,
		message: 'A folder already exists at x/report.csv',
		error: 'Conflict',
		code: 'DESTINATION_EXISTS',
		kind: 'folder',
		path: 'x/report.csv',
	});
	const error = await failure(
		baseUrl,
		file(connection, 'upload', { folderPath: 'x', binaryPropertyName: 'data', options: {} }),
		{ items: [binaryItem('abc')] },
	);
	assert.equal(error.message, 'A folder named "x/report.csv" already exists');
	assert.equal(error.httpCode, '409');
});

test('File: Upload says when the input item has no binary data, or no file name', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const parameters = file(connection, 'upload', { folderPath: '/', binaryPropertyName: 'data', options: {} });

	const missing = await failure(baseUrl, parameters, { items: [{ json: {} }] });
	assert.match(missing.message, /binary file 'data'/);

	const nameless = await failure(baseUrl, parameters, {
		items: [{ json: {}, binary: { data: { data: Buffer.from('a').toString('base64'), mimeType: 'text/plain' } } }],
	});
	assert.equal(nameless.message, `'File Name' must be a name without "/" or "\\"`);
	assert.equal(api.state.requests.length, 0);
});

test('File: a path with ".." is refused before any request', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const error = await failure(baseUrl, file(connection, 'download', { filePath: 'inbox/../../other/secret.csv', binaryPropertyName: 'data' }));
	assert.equal(error.message, `'File Path' must not contain "." or ".."`);
	for (const filePath of ['inbox/./report.csv', './report.csv', 'inbox/ . /report.csv', '..']) {
		const dotted = await failure(baseUrl, file(connection, 'download', { filePath, binaryPropertyName: 'data' }));
		assert.equal(dotted.message, `'File Path' must not contain "." or ".."`, filePath);
	}
	const empty = await failure(baseUrl, file(connection, 'delete', { filePath: ' / ' }));
	assert.equal(empty.message, "'File Path' is empty");
	assert.equal(api.state.requests.length, 0);
});

// What a path that is an expression becomes when the earlier node found nothing.
const ROOT_FORMS = ['', '/', '//', '   ', ' / ', `/${''}`, null];
const HOLES = ['inbox/', 'inbox//a.csv', '//inbox/a.csv', 'inbox/ /a.csv', `inbox/${''}`];
// Every field that names one file or folder an operation reads, changes, removes or hands out.
const ONE_TARGET = [
	['delete', 'filePath', 'File Path', {}],
	['download', 'filePath', 'File Path', { binaryPropertyName: 'data' }],
	['getDownloadLink', 'filePath', 'File Path', {}],
	['move', 'fromPath', 'Path', { toPath: 'archive/a.csv', options: { overwrite: true } }],
	['move', 'toPath', 'New Path', { fromPath: 'inbox/a.csv', options: { overwrite: true } }],
	['rename', 'path', 'Path', { newName: 'b.csv', options: { overwrite: true } }],
];

test('File: an empty path never means the root folder for an operation on one file or folder', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'inbox/a.csv', 'aaa');
	api.putFile(connection.id, 'a.csv', 'root');
	for (const [operation, field, label, rest] of [...ONE_TARGET, ['createFolder', 'newFolderPath', 'Folder Path', {}]]) {
		for (const path of ROOT_FORMS) {
			const error = await failure(baseUrl, file(connection, operation, { ...rest, [field]: path }));
			assert.equal(error.message, `'${label}' is empty`, JSON.stringify([operation, field, path]));
		}
	}
	assert.equal(api.state.requests.length, 0);
	assert.deepEqual([...api.state.files.get(connection.id).keys()], ['inbox/a.csv', 'a.csv']);
});

test('File: a path with an empty part is refused for an operation on one file or folder', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'inbox/a.csv', 'aaa');
	api.putFile(connection.id, 'a.csv', 'root');
	// "inbox/{{name}}" with no name is the folder in place of one file, and
	// "inbox/{{sub}}/a.csv" with no sub is another file than the one meant.
	for (const [operation, field, label, rest] of ONE_TARGET) {
		for (const path of HOLES) {
			const error = await failure(baseUrl, file(connection, operation, { ...rest, [field]: path }));
			assert.equal(error.message, `'${label}' has an empty part`, JSON.stringify([operation, field, path]));
			assert.match(error.description, /expression/);
		}
	}
	assert.equal(api.state.requests.length, 0);
	assert.deepEqual([...api.state.files.get(connection.id).keys()], ['inbox/a.csv', 'a.csv']);

	// One "/" in front and spaces around the path are fine.
	const items = await run(baseUrl, file(connection, 'getDownloadLink', { filePath: ' /inbox/a.csv ' }));
	assert.equal(items[0].json.path, 'inbox/a.csv');
});

test('File: a part of a path that starts or ends with a space is refused, so the node never acts on a neighbour', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	// Two objects whose names differ only by a space.
	api.putFile(connection.id, 'inbox/a.csv', 'the neighbour');
	api.putFile(connection.id, 'inbox/ a.csv', 'the one that was written');
	for (const [operation, field, label, rest] of ONE_TARGET) {
		for (const [path, part] of [['inbox/ a.csv', ' a.csv'], ['inbox /a.csv', 'inbox '], ['/inbox/a.csv /b', 'a.csv '], ['inbox/\ta.csv', '\ta.csv']]) {
			const error = await failure(baseUrl, file(connection, operation, { ...rest, [field]: path }));
			assert.equal(error.message, `'${label}' has a part that starts or ends with a space`, JSON.stringify([operation, field, path]));
			assert.ok(error.description.includes(`The part "${part}" of the path`), error.description);
		}
	}
	for (const [operation, field, rest] of [['getAll', 'folderPath', { returnAll: true }], ['upload', 'folderPath', { binaryPropertyName: 'data', options: {} }], ['createFolder', 'newFolderPath', {}]]) {
		const error = await failure(baseUrl, file(connection, operation, { ...rest, [field]: 'inbox /2027' }), { items: [binaryItem('x')] });
		assert.equal(error.message, "'Folder Path' has a part that starts or ends with a space", operation);
	}
	assert.equal(api.state.requests.length, 0);
	assert.deepEqual([...api.state.files.get(connection.id).keys()], ['inbox/a.csv', 'inbox/ a.csv']);
});

test('File: a folder path with "//" inside is refused for Get Many, Upload and Create Folder', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'clients/in/old.csv', 'x');
	// "clients/{{id}}/in" with no id would read from, or write into, "clients/in".
	for (const [operation, field, rest] of [['getAll', 'folderPath', { returnAll: true }], ['upload', 'folderPath', { binaryPropertyName: 'data', options: {} }], ['createFolder', 'newFolderPath', {}]]) {
		for (const path of ['clients//in', '/clients//in/', 'clients/ /in', 'clients/in//', `clients/${''}/in`]) {
			const error = await failure(baseUrl, file(connection, operation, { ...rest, [field]: path }), { items: [binaryItem('x')] });
			assert.equal(error.message, "'Folder Path' has an empty part", JSON.stringify([operation, path]));
			assert.match(error.description, /has "\/\/" in it\. When a part of the path comes from an expression/);
		}
	}
	assert.equal(api.state.requests.length, 0);
	assert.deepEqual([...api.state.files.get(connection.id).keys()], ['clients/in/old.csv']);
});

test('File: Get Many, Upload and Create Folder take one "/" at the end of a folder path, and Get Many and Upload the root', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'inbox/a.csv', 'aaa');
	api.putFile(connection.id, 'a.csv', 'root');
	// The root is the default of these fields, and a "/" at the end is how a folder is often written.
	for (const folderPath of ['', '/', ' / ']) {
		const listed = await run(baseUrl, file(connection, 'getAll', { folderPath, returnAll: true }));
		assert.deepEqual(listed.map((item) => item.json.path ?? item.json.name).sort(), ['a.csv', 'inbox'], JSON.stringify(folderPath));
	}
	const inbox = await run(baseUrl, file(connection, 'getAll', { folderPath: 'inbox/', returnAll: true }));
	assert.equal(inbox.length, 1);
	await run(baseUrl, file(connection, 'upload', { folderPath: 'inbox/', binaryPropertyName: 'data', options: {} }), { items: [binaryItem('x', 'new.csv')] });
	assert.ok(api.state.files.get(connection.id).has('inbox/new.csv'));
	await run(baseUrl, file(connection, 'createFolder', { newFolderPath: 'inbox/2027/' }));
	assert.ok(api.state.folders.get(connection.id).has('inbox/2027'));
});

// ---------------------------------------------------------------- Move, Rename, Create Folder, Delete

test('File: Move moves a file and reports the new path', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'inbox/a.csv', 'aaa');

	const items = await run(baseUrl, file(connection, 'move', { fromPath: '/inbox/a.csv', toPath: 'archive/a.csv', options: {} }));
	assert.deepEqual(items[0].json, { moved: true, connectionId: connection.id, from: 'inbox/a.csv', path: 'archive/a.csv' });
	assert.deepEqual([...api.state.files.get(connection.id).keys()], ['archive/a.csv']);
	assert.deepEqual(api.calls('POST', /move/)[0].body, { connectionId: connection.id, from: 'inbox/a.csv', to: 'archive/a.csv' });
});

test('File: Move without Overwrite keeps a file that has the new name', async (t) => {
	for (const contract of ['old', 'new']) {
		const { api, baseUrl } = await standIn(t, { contract });
		const connection = api.addConnection('Acme');
		api.putFile(connection.id, 'inbox/a.csv', 'moving');
		api.putFile(connection.id, 'archive/a.csv', 'keep me');

		const error = await failure(baseUrl, file(connection, 'move', { fromPath: 'inbox/a.csv', toPath: 'archive/a.csv', options: {} }));
		assert.equal(error.message, 'A file named "archive/a.csv" already exists', contract);
		assert.equal(api.state.files.get(connection.id).get('archive/a.csv').bytes.toString(), 'keep me', contract);
		assert.ok(api.state.files.get(connection.id).has('inbox/a.csv'), contract);
	}
});

test('File: Move with Overwrite replaces the file on both API versions', async (t) => {
	for (const contract of ['old', 'new']) {
		const { api, baseUrl } = await standIn(t, { contract });
		const connection = api.addConnection('Acme');
		api.putFile(connection.id, 'inbox/a.csv', 'moving');
		api.putFile(connection.id, 'archive/a.csv', 'replace me');

		await run(baseUrl, file(connection, 'move', { fromPath: 'inbox/a.csv', toPath: 'archive/a.csv', options: { overwrite: true } }));
		assert.equal(api.state.files.get(connection.id).get('archive/a.csv').bytes.toString(), 'moving', contract);
		assert.equal(api.calls('POST', /move/).length, contract === 'old' ? 2 : 1, contract);
	}
});

test('File: Move of a missing source says it was not found', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const error = await failure(baseUrl, file(connection, 'move', { fromPath: 'nope.csv', toPath: 'b.csv', options: {} }));
	assert.equal(error.message, 'The file or folder was not found');
	assert.match(error.description, /Source not found/);
});

test('File: Rename gives a new name in the same folder', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'inbox/a.csv', 'aaa');
	api.putFile(connection.id, 'inbox/taken.csv', 'keep me');

	const items = await run(baseUrl, file(connection, 'rename', { path: 'inbox/a.csv', newName: 'final.csv', options: {} }));
	assert.deepEqual(items[0].json, { renamed: true, connectionId: connection.id, from: 'inbox/a.csv', path: 'inbox/final.csv' });
	assert.deepEqual(api.calls('POST', /rename/)[0].body, { connectionId: connection.id, path: 'inbox/a.csv', newName: 'final.csv' });

	const taken = await failure(baseUrl, file(connection, 'rename', { path: 'inbox/final.csv', newName: 'taken.csv', options: {} }));
	assert.equal(taken.message, 'A file named "inbox/taken.csv" already exists');
	assert.equal(api.state.files.get(connection.id).get('inbox/taken.csv').bytes.toString(), 'keep me');

	const slash = await failure(baseUrl, file(connection, 'rename', { path: 'inbox/final.csv', newName: 'sub/x.csv', options: {} }));
	assert.equal(slash.message, `'New Name' must be a name without "/" or "\\"`);
});

test('File: Create Folder creates the folder', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const items = await run(baseUrl, file(connection, 'createFolder', { newFolderPath: '/archive/2026/' }));
	assert.deepEqual(items[0].json, { created: true, connectionId: connection.id, path: 'archive/2026' });
	assert.ok(api.state.folders.get(connection.id).has('archive/2026'));
});

test('File: Delete removes one file and answers { deleted: true }', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	api.putFile(connection.id, 'inbox/a.csv', 'aaa');
	api.putFile(connection.id, 'inbox/b.csv', 'bbb');

	const items = await run(baseUrl, file(connection, 'delete', { filePath: 'inbox/a.csv' }));
	assert.deepEqual(items[0].json, { deleted: true });
	assert.deepEqual([...api.state.files.get(connection.id).keys()], ['inbox/b.csv']);
	const call = api.calls('DELETE', /./)[0];
	assert.equal(call.path, '/documents/object');
	assert.deepEqual(call.query, { connectionId: connection.id, path: 'inbox/a.csv' });
});

test('File: each input item is handled on its own', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const items = await run(
		baseUrl,
		[
			file(connection, 'upload', { folderPath: 'in', binaryPropertyName: 'data', options: {} }),
			file(connection, 'upload', { folderPath: 'in', binaryPropertyName: 'data', options: {} }),
		],
		{ items: [binaryItem('one', 'one.txt', 'text/plain'), binaryItem('two', 'two.txt', 'text/plain')] },
	);
	assert.deepEqual(items.map((item) => [item.json.path, item.pairedItem.item]), [['in/one.txt', 0], ['in/two.txt', 1]]);
	assert.equal(api.state.files.get(connection.id).get('in/two.txt').bytes.toString(), 'two');
});
