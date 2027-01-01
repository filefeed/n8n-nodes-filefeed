'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { NodeApiError } = require('n8n-workflow');
const { standIn, harness, API_KEY, FileFeedTrigger, apiSettings, shipped } = require('./setup.js');
const { signedDelivery } = require('./stand-in.js');

const WEBHOOK_URL = 'https://n8n.example.com/webhook/abc/webhook';
const lifecycle = new FileFeedTrigger().webhookMethods.default;

function hook(baseUrl, parameters, staticData = {}, extra = {}) {
	return harness.createHookContext({ apiKey: API_KEY, baseUrl, parameters, staticData, webhookUrl: WEBHOOK_URL, ...extra });
}

const fileEvent = (connectionId) =>
	connectionId
		? { event: 'fileUploaded', watch: 'one', connectionId: { mode: 'id', value: connectionId } }
		: { event: 'fileUploaded', watch: 'all' };
const runEvent = (statuses = ['completed', 'delivered', 'failed']) => ({ event: 'pipelineRunFinished', statuses });

// ---------------------------------------------------------------- register

test('Trigger: activation for "File Uploaded" creates a webhook and a subscription for all connections', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const context = hook(baseUrl, fileEvent(), {}, { workflowName: 'New files to Slack' });

	assert.equal(await lifecycle.checkExists.call(context), false);
	assert.equal(await lifecycle.create.call(context), true);

	const [webhookCall] = api.calls('POST', /^\/webhooks$/);
	assert.equal(webhookCall.body.url, WEBHOOK_URL);
	assert.match(webhookCall.body.name, /^n8n: New files to Slack \([0-9a-f]{6}\)$/);
	assert.deepEqual(Object.keys(webhookCall.body).sort(), ['description', 'name', 'url']);
	const webhook = [...api.state.webhooks.values()][0];
	const [subscriptionCall] = api.calls('POST', /subscriptions$/);
	assert.deepEqual(subscriptionCall.body, { webhookId: webhook.id });
	const subscription = [...api.state.subscriptions.values()][0];

	assert.deepEqual(context.staticData, {
		event: 'fileUploaded',
		webhookId: webhook.id,
		secret: webhook.secret,
		subscriptionId: subscription.id,
		connectionId: '',
	});
	assert.equal(await lifecycle.checkExists.call(context), true);
});

test('Trigger: activation for one connection subscribes to that connection only', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');
	const context = hook(baseUrl, fileEvent(connection.id));
	await lifecycle.create.call(context);
	assert.deepEqual(api.calls('POST', /subscriptions$/)[0].body, {
		webhookId: context.staticData.webhookId,
		connectionId: connection.id,
	});
	assert.equal(context.staticData.connectionId, connection.id);
});

test('Trigger: two registrations of one workflow get different webhook names', async (t) => {
	const { api, baseUrl } = await standIn(t);
	await lifecycle.create.call(hook(baseUrl, fileEvent()));
	await lifecycle.create.call(hook(baseUrl, fileEvent()));
	const names = [...api.state.webhooks.values()].map((webhook) => webhook.name);
	assert.equal(new Set(names).size, 2);
});

test('Trigger: when the subscription cannot be made, the new webhook is removed again', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const context = hook(baseUrl, fileEvent('no-such-connection'));
	const error = await lifecycle.create.call(context).catch((problem) => problem);
	assert.ok(error instanceof NodeApiError);
	assert.equal(error.message, 'The connection was not found');
	assert.equal(api.state.webhooks.size, 0);
	assert.equal(api.calls('DELETE', /^\/webhooks\//).length, 1);
	assert.deepEqual(context.staticData, {});
});

test('Trigger: when the feature is off, activation says so and leaves nothing behind', async (t) => {
	const { api, baseUrl } = await standIn(t);
	api.state.features.storageEvents = false;
	const context = hook(baseUrl, fileEvent());
	const error = await lifecycle.create.call(context).catch((problem) => problem);
	assert.equal(error.message, 'This feature is not turned on for the FileFeed workspace');
	assert.equal(api.state.webhooks.size, 0);
});

test('Trigger: an n8n address that FileFeed cannot call gives a message about the address', async (t) => {
	const { api, baseUrl } = await standIn(t);
	// The stand-in answers with the texts of the backend: one from the check of
	// the field (localhost, a private address), one from the look-up of the name.
	const cases = [
		['http://localhost:5678/webhook/abc/webhook', /pointing to a public address/],
		['http://192.168.1.20:5678/webhook/abc/webhook', /pointing to a public address/],
		['https://n8n.private.test/webhook/abc/webhook', /resolves to IP 10\.0\.0\.5/],
		['https://n8n.nowhere.test/webhook/abc/webhook', /Could not resolve hostname/],
	];
	for (const [webhookUrl, reason] of cases) {
		for (const parameters of [fileEvent(), runEvent()]) {
			const context = hook(baseUrl, parameters, {}, { webhookUrl });
			const error = await lifecycle.create.call(context).catch((problem) => problem);
			assert.equal(error.message, 'FileFeed cannot call the webhook address of this n8n instance', webhookUrl);
			assert.match(error.description, reason);
			assert.match(error.description, /WEBHOOK_URL/);
			assert.deepEqual(context.staticData, {});
		}
	}
	assert.equal(api.state.webhooks.size, 0);
});

test('Trigger: FileFeed accepts a public address on plain http', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const context = hook(baseUrl, fileEvent(), {}, { webhookUrl: 'http://n8n.example.com/webhook/abc/webhook' });
	assert.equal(await lifecycle.create.call(context), true);
	assert.equal(api.state.webhooks.size, 1);
});

test('Trigger: a webhook that comes back without a signing secret is removed again', async (t) => {
	for (const parameters of [fileEvent(), runEvent()]) {
		const { api, baseUrl } = await standIn(t);
		if (parameters.event === 'fileUploaded') {
			api.failNext('POST', /^\/webhooks$/, 201, { id: 'w-no-secret', name: 'x', url: WEBHOOK_URL, isActive: true });
		} else {
			api.failNext('GET', /\/secret$/, 200, { secret: '' });
		}
		const context = hook(baseUrl, parameters);
		const error = await lifecycle.create.call(context).catch((problem) => problem);
		assert.equal(error.message, 'FileFeed did not return the signing secret of the webhook', parameters.event);
		// Nothing is stored, so no request can ever pass the signature check by accident.
		assert.deepEqual(context.staticData, {});
		assert.equal(api.calls('DELETE', /^\/webhooks\//).length, 1);
		assert.equal(api.state.webhooks.size, 0);
	}
});

test('Trigger: a connection ID of "." or ".." is refused before any request', async (t) => {
	const { api, baseUrl } = await standIn(t);
	for (const id of ['.', '..']) {
		const error = await lifecycle.create.call(hook(baseUrl, fileEvent(id))).catch((problem) => problem);
		assert.equal(error.message, "'Connection' is not an ID");
	}
	assert.equal(api.state.requests.length, 0);
});

test('Trigger: activation for "Pipeline Run Finished" subscribes, reads the secret and names the webhook', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const context = hook(baseUrl, runEvent(), {}, { workflowName: 'Runs' });
	assert.equal(await lifecycle.create.call(context), true);

	assert.deepEqual(api.calls('POST', /pipeline-run-events\/subscribe$/)[0].body, { targetUrl: WEBHOOK_URL });
	const webhook = [...api.state.webhooks.values()][0];
	assert.equal(webhook.eventType, 'PIPELINE_RUN_EVENT');
	assert.match(webhook.name, /^n8n: Runs \(/);
	// The header that marks the webhook as another product's is taken off.
	assert.deepEqual(webhook.headers, {});
	assert.equal(api.calls('GET', /\/secret$/).length, 1);
	assert.deepEqual(context.staticData, { event: 'pipelineRunFinished', webhookId: webhook.id, secret: webhook.secret });
	assert.equal(api.state.subscriptions.size, 0);
	assert.equal(await lifecycle.checkExists.call(context), true);
});

test('Trigger: when the secret cannot be read, the run subscription is removed again', async (t) => {
	const { api, baseUrl } = await standIn(t);
	api.failNext('GET', /\/secret$/, 500, { statusCode: 500, message: 'Internal server error' });
	const context = hook(baseUrl, runEvent());
	const error = await lifecycle.create.call(context).catch((problem) => problem);
	assert.equal(error.httpCode, '500');
	assert.equal(api.state.webhooks.size, 0);
	assert.deepEqual(context.staticData, {});
});

const TOO_MANY = { statusCode: 429, message: 'ThrottlerException: Too Many Requests' };
// The call after which a start is half done: a webhook exists, and the rest is still to come.
const SECOND_STEPS = [
	['the subscription', fileEvent(), 'POST', /^\/storage-events\/subscriptions$/],
	['the read of the secret', runEvent(), 'GET', /\/secret$/],
	['the new name', runEvent(), 'PATCH', /^\/webhooks\//],
];

test('Trigger: a start that meets "too many requests" half way removes the webhook again', async (t) => {
	for (const [step, parameters, method, route] of SECOND_STEPS) {
		const { api, baseUrl } = await standIn(t);
		api.failNext(method, route, 429, TOO_MANY);
		const context = hook(baseUrl, parameters);
		const error = await lifecycle.create.call(context).catch((problem) => problem);
		assert.ok(error instanceof NodeApiError, step);
		assert.equal(error.httpCode, '429', step);
		assert.equal(error.message, 'FileFeed is receiving too many requests', step);
		assert.equal(api.state.webhooks.size, 0, step);
		assert.equal(api.state.subscriptions.size, 0, step);
		assert.deepEqual(context.staticData, {}, step);
	}
});

test('Trigger: a clean-up that meets "too many requests" too is tried once more, and then given up with a warning', async (t) => {
	for (const [step, parameters, method, route] of SECOND_STEPS) {
		const { api, baseUrl } = await standIn(t);
		api.failNext(method, route, 429, TOO_MANY);
		api.failNext('DELETE', /^\/webhooks\//, 429, TOO_MANY);
		const context = hook(baseUrl, parameters);
		const error = await lifecycle.create.call(context).catch((problem) => problem);
		// The error of the start is the one to report, not the one of the clean-up.
		assert.equal(error.message, 'FileFeed is receiving too many requests', step);
		assert.equal(api.calls('DELETE', /^\/webhooks\//).length, 2, step);
		assert.equal(api.state.webhooks.size, 0, step);
		assert.deepEqual(context.warnings, [], step);
		assert.deepEqual(context.staticData, {}, step);
	}

	// Two refusals in a row: the webhook stays, and the log says which one.
	const { api, baseUrl } = await standIn(t);
	api.failNext('POST', /^\/storage-events\/subscriptions$/, 429, TOO_MANY);
	api.failNext('DELETE', /^\/webhooks\//, 429, TOO_MANY, 2);
	const context = hook(baseUrl, fileEvent());
	const error = await lifecycle.create.call(context).catch((problem) => problem);
	assert.equal(error.httpCode, '429');
	assert.equal(api.calls('DELETE', /^\/webhooks\//).length, 2);
	assert.equal(api.state.webhooks.size, 1);
	assert.equal(context.warnings.length, 1);
	assert.equal(context.warnings[0].meta.webhookId, [...api.state.webhooks.keys()][0]);
	// Nothing is stored, so the leftover webhook starts no workflow.
	assert.deepEqual(context.staticData, {});
});

test('Trigger: the clean-up is tried a second time only when a wait can help', async (t) => {
	// 0 stands for a connection that breaks before any answer.
	for (const [status, attempts] of [[401, 1], [403, 1], [400, 1], [429, 2], [500, 2], [503, 2], [0, 2]]) {
		const { api, baseUrl } = await standIn(t);
		api.failNext('POST', /^\/storage-events\/subscriptions$/, 429, TOO_MANY);
		api.failNext('DELETE', /^\/webhooks\//, status, { statusCode: status, message: 'refused' });
		const context = hook(baseUrl, fileEvent());
		const error = await lifecycle.create.call(context).catch((problem) => problem);
		assert.equal(error.httpCode, '429', String(status));
		assert.equal(api.calls('DELETE', /^\/webhooks\//).length, attempts, String(status));
		// A second attempt removes the webhook. Without one it stays, and the log says so.
		assert.equal(api.state.webhooks.size, attempts === 2 ? 0 : 1, String(status));
		assert.equal(context.warnings.length, attempts === 2 ? 0 : 1, String(status));
	}
});

test('Trigger: the second clean-up attempt waits first, and the package ships a wait of one and a half seconds', async (t) => {
	assert.equal(shipped.cleanupRetryDelayMs, 1500);
	const { api, baseUrl } = await standIn(t);
	const before = apiSettings.cleanupRetryDelayMs;
	apiSettings.cleanupRetryDelayMs = 60;
	t.after(() => {
		apiSettings.cleanupRetryDelayMs = before;
	});
	api.failNext('POST', /^\/storage-events\/subscriptions$/, 429, TOO_MANY);
	api.failNext('DELETE', /^\/webhooks\//, 429, TOO_MANY);
	await lifecycle.create.call(hook(baseUrl, fileEvent())).catch(() => {});
	const [first, second] = api.calls('DELETE', /^\/webhooks\//);
	assert.ok(second.at - first.at >= 50, `the second attempt came ${second.at - first.at} ms after the first`);
	assert.equal(api.state.webhooks.size, 0);
});

// ---------------------------------------------------------------- checkExists

test('Trigger: a webhook that was deleted in FileFeed is registered again', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const context = hook(baseUrl, fileEvent());
	await lifecycle.create.call(context);
	api.state.webhooks.clear();
	api.state.subscriptions.clear();
	assert.equal(await lifecycle.checkExists.call(context), false);
	assert.deepEqual(context.staticData, {});
});

test('Trigger: a registration for another address, event or connection is replaced', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const connection = api.addConnection('Acme');

	const moved = {};
	await lifecycle.create.call(hook(baseUrl, fileEvent(), moved));
	const other = hook(baseUrl, fileEvent(), moved, { webhookUrl: 'https://other.example.com/webhook/x' });
	assert.equal(await lifecycle.checkExists.call(other), false);
	assert.equal(api.state.webhooks.size, 0);
	assert.equal(api.state.subscriptions.size, 0);

	const changedEvent = {};
	await lifecycle.create.call(hook(baseUrl, fileEvent(), changedEvent));
	assert.equal(await lifecycle.checkExists.call(hook(baseUrl, runEvent(), changedEvent)), false);
	assert.equal(api.state.webhooks.size, 0);

	const changedConnection = {};
	await lifecycle.create.call(hook(baseUrl, fileEvent(), changedConnection));
	assert.equal(await lifecycle.checkExists.call(hook(baseUrl, fileEvent(connection.id), changedConnection)), false);
	assert.equal(api.state.webhooks.size, 0);

	const inactive = {};
	const context = hook(baseUrl, fileEvent(), inactive);
	await lifecycle.create.call(context);
	[...api.state.webhooks.values()][0].isActive = false;
	assert.equal(await lifecycle.checkExists.call(context), false);
});

test('Trigger: a subscription that was removed in FileFeed is noticed, and all is registered again', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const context = hook(baseUrl, fileEvent());
	await lifecycle.create.call(context);
	assert.equal(await lifecycle.checkExists.call(context), true);

	// Removed in the dashboard: the webhook stays, but no file event is sent any more.
	api.state.subscriptions.clear();
	assert.equal(await lifecycle.checkExists.call(context), false);
	assert.equal(api.state.webhooks.size, 0);
	assert.deepEqual(context.staticData, {});

	assert.equal(await lifecycle.create.call(context), true);
	assert.equal(api.state.subscriptions.size, 1);
	assert.equal(await lifecycle.checkExists.call(context), true);
});

test('Trigger: the subscription of another webhook does not count as this one', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const mine = hook(baseUrl, fileEvent());
	await lifecycle.create.call(mine);
	await lifecycle.create.call(hook(baseUrl, fileEvent()));
	api.state.subscriptions.delete(mine.staticData.subscriptionId);
	assert.equal(api.state.subscriptions.size, 1);
	assert.equal(await lifecycle.checkExists.call(mine), false);
});

test('Trigger: checkExists for "Pipeline Run Finished" asks for no subscription list', async (t) => {
	const { api, baseUrl } = await standIn(t);
	api.state.features.storageEvents = false;
	const context = hook(baseUrl, runEvent());
	await lifecycle.create.call(context);
	assert.equal(await lifecycle.checkExists.call(context), true);
	assert.equal(api.calls('GET', /^\/storage-events\//).length, 0);
});

test('Trigger: checkExists does not hide a fault of the subscription list', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const context = hook(baseUrl, fileEvent());
	await lifecycle.create.call(context);
	api.failNext('GET', /^\/storage-events\/subscriptions$/, 500, { statusCode: 500, message: 'Internal server error' });
	const error = await lifecycle.checkExists.call(context).catch((problem) => problem);
	assert.ok(error instanceof NodeApiError);
	assert.equal(api.state.webhooks.size, 1);
	assert.equal(api.state.subscriptions.size, 1);
});

test('Trigger: a registration that is no longer current is removed without a look at the subscription list', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const staticData = {};
	await lifecycle.create.call(hook(baseUrl, fileEvent(), staticData));
	// The list would fail. It is not needed to see that the address changed, so it must not block the clean-up.
	api.failNext('GET', /^\/storage-events\/subscriptions$/, 500, { statusCode: 500, message: 'Internal server error' });
	const moved = hook(baseUrl, fileEvent(), staticData, { webhookUrl: 'https://other.example.com/webhook/x' });
	assert.equal(await lifecycle.checkExists.call(moved), false);
	assert.equal(api.calls('GET', /^\/storage-events\/subscriptions$/).length, 0);
	assert.equal(api.state.webhooks.size, 0);
	assert.equal(api.state.subscriptions.size, 0);
	assert.deepEqual(staticData, {});
});

test('Trigger: checkExists does not hide an API fault', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const context = hook(baseUrl, fileEvent());
	await lifecycle.create.call(context);
	api.failNext('GET', /^\/webhooks\//, 500, { statusCode: 500, message: 'Internal server error' });
	const error = await lifecycle.checkExists.call(context).catch((problem) => problem);
	assert.ok(error instanceof NodeApiError);
	assert.equal(api.state.webhooks.size, 1);
});

// ---------------------------------------------------------------- unregister

test('Trigger: deactivation removes the subscription and the webhook it created, and nothing else', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const foreign = hook(baseUrl, fileEvent());
	await lifecycle.create.call(foreign);
	const context = hook(baseUrl, fileEvent());
	await lifecycle.create.call(context);
	const { webhookId, subscriptionId } = context.staticData;
	api.state.requests.length = 0;

	assert.equal(await lifecycle.delete.call(context), true);
	assert.deepEqual(
		api.calls('DELETE', /./).map((call) => call.path),
		[`/storage-events/subscriptions/${subscriptionId}`, `/webhooks/${webhookId}`],
	);
	assert.deepEqual([...api.state.webhooks.keys()], [foreign.staticData.webhookId]);
	assert.deepEqual([...api.state.subscriptions.keys()], [foreign.staticData.subscriptionId]);
	assert.deepEqual(context.staticData, {});
});

test('Trigger: deactivation removes the run subscription', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const context = hook(baseUrl, runEvent());
	await lifecycle.create.call(context);
	assert.equal(await lifecycle.delete.call(context), true);
	assert.equal(api.state.webhooks.size, 0);
	assert.deepEqual(context.staticData, {});
});

test('Trigger: deactivation is fine when FileFeed has nothing left, and loud when FileFeed fails', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const gone = hook(baseUrl, fileEvent());
	await lifecycle.create.call(gone);
	api.state.webhooks.clear();
	api.state.subscriptions.clear();
	assert.equal(await lifecycle.delete.call(gone), true);
	assert.deepEqual(gone.staticData, {});

	const failing = hook(baseUrl, fileEvent());
	await lifecycle.create.call(failing);
	api.failNext('DELETE', /^\/webhooks\//, 500, { statusCode: 500, message: 'Internal server error' });
	const error = await lifecycle.delete.call(failing).catch((problem) => problem);
	assert.ok(error instanceof NodeApiError);
	// The id is kept, so that the next deactivation can try again.
	assert.ok(failing.staticData.webhookId);
});

// ---------------------------------------------------------------- incoming requests

const SECRET = crypto.randomBytes(32).toString('hex');
const fileUploaded = {
	event: 'FILE_UPLOADED',
	timestamp: '2026-12-29T10:15:07.412Z',
	workspaceId: 'w-1',
	data: {
		id: 'evt-1',
		connectionId: 'c-1',
		connectionName: 'Acme Payroll',
		path: 'inbox/2026-12/report.csv',
		filename: 'report.csv',
		size: 48213,
		etag: '9b2cf535f27731c974343645a3985328',
		lastModified: '2026-12-29T10:14:01.000Z',
		detectedAt: '2026-12-29T10:15:07.201Z',
	},
	text: 'File inbox/2026-12/report.csv was uploaded to Acme Payroll',
};
const runEventBody = (status) => ({
	event: 'PIPELINE_RUN_EVENT',
	timestamp: '2026-12-29T10:16:00.000Z',
	workspaceId: 'w-1',
	data: { id: 'run-1', status, filename: 'orders.csv', clientId: 'c-1', pipelineId: 'p-1', workspaceId: 'w-1' },
	text: `Pipeline run run-1 status is ${status}`,
});

function receive(parameters, payload, overrides = {}) {
	const delivery = signedDelivery(payload, overrides.signWith || SECRET);
	const context = harness.createWebhookContext({
		apiKey: API_KEY,
		baseUrl: 'http://127.0.0.1:1',
		parameters,
		staticData: 'staticData' in overrides ? overrides.staticData : { secret: SECRET },
		rawBody: overrides.rawBody || delivery.raw,
		parsedBody: overrides.parsedBody,
		rawBodyAvailable: overrides.rawBodyAvailable,
		headers: {
			'X-FileFeed-Event': payload.event,
			'X-FileFeed-Delivery-ID': 'delivery-1',
			...('signature' in overrides
				? overrides.signature === undefined
					? {}
					: { 'X-FileFeed-Signature': overrides.signature }
				: { 'X-FileFeed-Signature': delivery.signature }),
		},
	});
	return new FileFeedTrigger().webhook.call(context).then((result) => ({ result, response: context.response }));
}

test('Trigger: a signed "File Uploaded" request starts the workflow with the fields of the file', async () => {
	const { result, response } = await receive(fileEvent(), fileUploaded);
	assert.equal(response.statusCode, undefined);
	assert.deepEqual(result.workflowData, [[{
		json: {
			event: 'FILE_UPLOADED',
			deliveryId: 'delivery-1',
			sentAt: '2026-12-29T10:15:07.412Z',
			...fileUploaded.data,
		},
	}]]);
});

test('Trigger: a request with a wrong, missing or foreign signature is answered 401 and starts nothing', async () => {
	const cases = {
		'signed with another secret': { signWith: crypto.randomBytes(32).toString('hex') },
		'no signature header': { signature: undefined },
		'empty signature': { signature: '' },
		'not hex': { signature: 'z'.repeat(64) },
		'too short': { signature: 'abc123' },
	};
	for (const [name, overrides] of Object.entries(cases)) {
		const { result, response } = await receive(fileEvent(), fileUploaded, overrides);
		assert.equal(response.statusCode, 401, name);
		assert.deepEqual(result, { noWebhookResponse: true }, name);
	}
});

test('Trigger: a body that was changed after it was signed is refused', async () => {
	const delivery = signedDelivery(fileUploaded, SECRET);
	const tampered = Buffer.from(delivery.raw.toString().replace('inbox/2026-12/report.csv', 'inbox/2026-12/other.csv'));
	const { result, response } = await receive(fileEvent(), fileUploaded, { rawBody: tampered, signature: delivery.signature });
	assert.equal(response.statusCode, 401);
	assert.equal(result.workflowData, undefined);
});

test('Trigger: the signature is checked over the bytes received, not over a rebuilt body', async () => {
	// The same JSON with other spacing has another signature.
	const spaced = Buffer.from(JSON.stringify(fileUploaded, null, 2));
	const signature = crypto.createHmac('sha256', SECRET).update(spaced).digest('hex');
	const accepted = await receive(fileEvent(), fileUploaded, { rawBody: spaced, signature });
	assert.equal(accepted.response.statusCode, undefined);
	assert.equal(accepted.result.workflowData[0][0].json.path, 'inbox/2026-12/report.csv');

	const compact = signedDelivery(fileUploaded, SECRET);
	const refused = await receive(fileEvent(), fileUploaded, { rawBody: spaced, signature: compact.signature });
	assert.equal(refused.response.statusCode, 401);
});

test('Trigger: a node that holds no secret refuses every request', async () => {
	for (const staticData of [{}, { secret: '' }]) {
		const emptyKey = crypto.createHmac('sha256', '').update(signedDelivery(fileUploaded, SECRET).raw).digest('hex');
		const { result, response } = await receive(fileEvent(), fileUploaded, { staticData, signature: emptyKey });
		assert.equal(response.statusCode, 401);
		assert.deepEqual(result, { noWebhookResponse: true });
	}
});

test('Trigger: an upper case signature is accepted', async () => {
	const delivery = signedDelivery(fileUploaded, SECRET);
	const { result } = await receive(fileEvent(), fileUploaded, { signature: delivery.signature.toUpperCase() });
	assert.equal(result.workflowData.length, 1);
});

test('Trigger: a signed request of another kind is answered but starts nothing', async () => {
	const testEvent = { event: 'TEST', timestamp: 'x', workspaceId: 'w-1', data: { hello: 'world' }, text: 'Test' };
	const onFile = await receive(fileEvent(), testEvent);
	assert.equal(onFile.result.workflowData, undefined);
	assert.deepEqual(onFile.result.webhookResponse, { received: true, started: false });
	assert.equal(onFile.response.statusCode, undefined);

	const runOnFile = await receive(fileEvent(), runEventBody('completed'));
	assert.equal(runOnFile.result.workflowData, undefined);
	const fileOnRun = await receive(runEvent(), fileUploaded);
	assert.equal(fileOnRun.result.workflowData, undefined);
});

test('Trigger: "Pipeline Run Finished" starts for the chosen statuses only', async () => {
	for (const status of ['completed', 'delivered', 'failed']) {
		const { result } = await receive(runEvent(), runEventBody(status));
		assert.equal(result.workflowData[0][0].json.status, status);
		assert.equal(result.workflowData[0][0].json.id, 'run-1');
		assert.equal(result.workflowData[0][0].json.event, 'PIPELINE_RUN_EVENT');
	}
	for (const status of ['pending', 'processing', 'acknowledged']) {
		const { result } = await receive(runEvent(), runEventBody(status));
		assert.equal(result.workflowData, undefined, status);
	}
	const onlyFailed = await receive(runEvent(['failed']), runEventBody('completed'));
	assert.equal(onlyFailed.result.workflowData, undefined);
	const failed = await receive(runEvent(['failed']), runEventBody('failed'));
	assert.equal(failed.result.workflowData.length, 1);
});

test('Trigger: the secret that FileFeed returned verifies what FileFeed signs', async (t) => {
	const { api, baseUrl } = await standIn(t);
	const context = hook(baseUrl, fileEvent());
	await lifecycle.create.call(context);
	const webhook = [...api.state.webhooks.values()][0];
	const { result } = await receive(fileEvent(), fileUploaded, { staticData: context.staticData, signWith: webhook.secret });
	assert.equal(result.workflowData[0][0].json.filename, 'report.csv');
});

test('Trigger: without the raw bytes the body is rebuilt the way FileFeed builds it, and still checked', async () => {
	const accepted = await receive(fileEvent(), fileUploaded, { rawBodyAvailable: false });
	assert.equal(accepted.result.workflowData.length, 1);
	const refused = await receive(fileEvent(), fileUploaded, { rawBodyAvailable: false, signWith: 'another-secret' });
	assert.equal(refused.response.statusCode, 401);
});

test('Trigger: the raw bytes are read from the request when n8n has not read them yet', async () => {
	const delivery = signedDelivery(fileUploaded, SECRET);
	const context = harness.createWebhookContext({
		apiKey: API_KEY,
		baseUrl: 'http://127.0.0.1:1',
		parameters: fileEvent(),
		staticData: { secret: SECRET },
		rawBody: delivery.raw,
		// What n8n parsed differs from the bytes, so only the bytes can pass.
		parsedBody: { ...fileUploaded, text: 'changed after parsing' },
		rawBodyAvailable: false,
		headers: { 'X-FileFeed-Signature': delivery.signature },
	});
	const request = context.getRequestObject();
	let reads = 0;
	request.readRawBody = async () => {
		reads += 1;
		request.rawBody = delivery.raw;
	};
	const result = await new FileFeedTrigger().webhook.call(context);
	assert.equal(reads, 1);
	assert.equal(result.workflowData.length, 1);
});

test('Trigger: the workflow gets the bytes that were checked, not what was parsed elsewhere', async () => {
	// n8n hands over a parsed body next to the raw bytes. Only the bytes are signed.
	const forged = { ...fileUploaded, data: { ...fileUploaded.data, path: 'inbox/other.csv', filename: 'other.csv' } };
	const { result } = await receive(fileEvent(), fileUploaded, { parsedBody: forged });
	assert.equal(result.workflowData[0][0].json.path, 'inbox/2026-12/report.csv');
	assert.equal(result.workflowData[0][0].json.filename, 'report.csv');
});

test('Trigger: signed bytes that are not a JSON object start nothing', async () => {
	for (const text of ['hello', '[1,2]', '"FILE_UPLOADED"', 'null', '']) {
		const rawBody = Buffer.from(text);
		const signature = crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
		const { result, response } = await receive(fileEvent(), fileUploaded, { rawBody, signature, parsedBody: fileUploaded });
		assert.equal(response.statusCode, undefined, text);
		assert.deepEqual(result, { webhookResponse: { received: true, started: false } }, text);
	}
});
