'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { standIn, run, failure } = require('./setup.js');

const runs = (operation, rest = {}) => ({ resource: 'pipelineRun', operation, ...rest });

test('Pipeline Run: Get Many reads every page when all results are asked for', async (t) => {
	const { api, baseUrl } = await standIn(t);
	for (let n = 0; n < 250; n++) api.addRun({ filename: `file-${n}.csv` });

	const items = await run(baseUrl, runs('getAll', { returnAll: true, filters: {} }));
	assert.equal(items.length, 250);
	assert.equal(new Set(items.map((item) => item.json.id)).size, 250);
	assert.equal(items[249].json.filename, 'file-249.csv');
	assert.deepEqual(
		api.calls('GET', /^\/pipeline-runs$/).map((call) => [call.query.page, call.query.limit]),
		[['1', '100'], ['2', '100'], ['3', '100']],
	);
});

test('Pipeline Run: Get Many asks only for what the limit needs', async (t) => {
	const { api, baseUrl } = await standIn(t);
	for (let n = 0; n < 250; n++) api.addRun({ filename: `file-${n}.csv` });

	const thirty = await run(baseUrl, runs('getAll', { returnAll: false, limit: 30, filters: {} }));
	assert.equal(thirty.length, 30);
	assert.deepEqual(api.calls('GET', /^\/pipeline-runs$/).map((call) => [call.query.page, call.query.limit]), [['1', '30']]);

	api.state.requests.length = 0;
	const many = await run(baseUrl, runs('getAll', { returnAll: false, limit: 150, filters: {} }));
	assert.equal(many.length, 150);
	assert.equal(new Set(many.map((item) => item.json.id)).size, 150);
	assert.deepEqual(api.calls('GET', /^\/pipeline-runs$/).map((call) => [call.query.page, call.query.limit]), [['1', '100'], ['2', '100']]);
});

test('Pipeline Run: Get Many sends the filters the API has', async (t) => {
	const { api, baseUrl } = await standIn(t);
	api.addRun({ status: 'failed', clientId: 'c-9', pipelineId: 'p-9', pipelineName: 'Payroll', client: { id: 'c-9', name: 'Initech' } });
	api.addRun({ status: 'completed' });

	const items = await run(
		baseUrl,
		runs('getAll', {
			returnAll: true,
			filters: { connectionId: ' c-9 ', connectionName: 'init', pipelineId: 'p-9', pipelineName: 'pay', status: 'failed' },
		}),
	);
	assert.equal(items.length, 1);
	const query = api.calls('GET', /^\/pipeline-runs$/)[0].query;
	assert.deepEqual(query, {
		clientId: 'c-9',
		connectionName: 'init',
		pipelineId: 'p-9',
		pipelineName: 'pay',
		status: 'failed',
		page: '1',
		limit: '100',
	});
});

test('Pipeline Run: Get returns a simplified run, or the raw one', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const record = api.addRun({ metadata: { recordCount: 42 } });

	const simple = await run(baseUrl, runs('get', { pipelineRunId: record.id }));
	assert.deepEqual(Object.keys(simple[0].json), [
		'id', 'status', 'filename', 'size', 'rowCount', 'connectionId', 'pipelineId', 'pipelineName', 'errorMessage', 'createdAt',
	]);
	assert.equal(simple[0].json.rowCount, 42);
	assert.equal(simple[0].json.connectionId, 'c-1');

	const raw = await run(baseUrl, runs('get', { pipelineRunId: record.id, simplify: false }));
	assert.equal(raw[0].json.clientId, 'c-1');
	assert.ok('metadata' in raw[0].json);
});

test('Pipeline Run: Get of an unknown ID says the run was not found', async (t) => {
	const { baseUrl } = await standIn(t);
	const error = await failure(baseUrl, runs('get', { pipelineRunId: 'nope' }));
	assert.equal(error.message, 'The pipeline run was not found');
	assert.equal(error.httpCode, '404');
	const empty = await failure(baseUrl, runs('get', { pipelineRunId: ' ' }));
	assert.equal(empty.message, "'Pipeline Run ID' is empty");
});

test('Pipeline Run: Get Rows returns one item per row, over several pages', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const record = api.addRun();
	api.state.rows.set(record.id, Array.from({ length: 2300 }, (_, n) => ({ row: n, name: `Name ${n}` })));

	const all = await run(baseUrl, runs('getRows', { pipelineRunId: record.id, returnAll: true }));
	assert.equal(all.length, 2300);
	assert.deepEqual(all[2299].json, { row: 2299, name: 'Name 2299' });
	assert.deepEqual(
		api.calls('GET', /^\/files\/pipeline-runs\//).map((call) => [call.query.offset, call.query.limit]),
		[['0', '1000'], ['1000', '1000'], ['2000', '1000']],
	);

	api.state.requests.length = 0;
	const ten = await run(baseUrl, runs('getRows', { pipelineRunId: record.id, returnAll: false, limit: 10 }));
	assert.deepEqual(ten.map((item) => item.json.row), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
	assert.deepEqual(api.calls('GET', /^\/files\/pipeline-runs\//).map((call) => [call.query.offset, call.query.limit]), [['0', '10']]);

	api.state.requests.length = 0;
	const more = await run(baseUrl, runs('getRows', { pipelineRunId: record.id, returnAll: false, limit: 1500 }));
	assert.equal(more.length, 1500);
	assert.deepEqual(api.calls('GET', /^\/files\/pipeline-runs\//).map((call) => [call.query.offset, call.query.limit]), [['0', '1000'], ['1000', '500']]);
});

test('Pipeline Run: Get Rows of a run with no rows returns nothing', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const record = api.addRun();
	api.state.rows.set(record.id, []);
	const items = await run(baseUrl, runs('getRows', { pipelineRunId: record.id, returnAll: true }));
	assert.equal(items.length, 0);
});

test('Pipeline Run: Acknowledge sets the status acknowledged', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const record = api.addRun({ status: 'completed' });
	const items = await run(baseUrl, runs('acknowledge', { pipelineRunId: record.id }));
	assert.equal(items[0].json.status, 'acknowledged');
	const call = api.calls('PATCH', /status$/)[0];
	assert.equal(call.path, `/pipeline-runs/${record.id}/status`);
	assert.deepEqual(call.body, { status: 'acknowledged' });
	assert.equal(record.status, 'acknowledged');
});

test('Pipeline Run: an ID of "." or ".." is refused before any request', async (t) => {
	const { api, baseUrl } = await standIn(t);
	for (const [operation, id] of [['get', '..'], ['acknowledge', '..'], ['getRows', '.'], ['acknowledge', ' . ']]) {
		const error = await failure(baseUrl, runs(operation, { pipelineRunId: id, returnAll: true }));
		assert.equal(error.message, "'Pipeline Run ID' is not an ID", `${operation} ${id}`);
	}
	assert.equal(api.state.requests.length, 0);
});

test('Pipeline Run: an ID with a slash or a question mark stays one segment of the path', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const error = await failure(baseUrl, runs('acknowledge', { pipelineRunId: 'a/b?x=1' }));
	assert.equal(error.httpCode, '404');
	assert.equal(api.calls('PATCH', /./)[0].path, '/pipeline-runs/a%2Fb%3Fx%3D1/status');
	assert.deepEqual(api.calls('PATCH', /./)[0].query, {});
});

test('Pipeline Run: Acknowledge of a failed run explains which runs can be acknowledged', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const record = api.addRun({ status: 'failed' });
	const error = await failure(baseUrl, runs('acknowledge', { pipelineRunId: record.id }));
	assert.equal(error.message, 'The pipeline run cannot be acknowledged');
	assert.match(error.description, /completed or delivered/);
	assert.equal(record.status, 'failed');
});
