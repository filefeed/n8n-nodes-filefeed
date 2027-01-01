'use strict';

// Stand-ins for the objects n8n hands to a node: execute, hook, webhook and
// load-options contexts. The HTTP helpers make real requests, so the node code
// runs unchanged against the stand-in server.

const { Readable } = require('node:stream');
const { NodeOperationError } = require('n8n-workflow');
const { FileFeedApi } = require('../dist/credentials/FileFeedApi.credentials.js');

const NODE = {
	id: 'node-1',
	name: 'FileFeed',
	type: 'n8n-nodes-filefeed.fileFeed',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

function readPath(source, path) {
	return path.split('.').reduce((value, key) => (value == null ? undefined : value[key]), source);
}

/**
 * Tests that need an https API give the credential an https address and map
 * it to the stand-in here, the way a TLS proxy in front of it would.
 */
const originMap = new Map();

function mapOrigin(from, to) {
	originMap.set(from, to);
}

/** Join a base address and a path the way n8n's HTTP client does. */
function addressOf(options) {
	const raw = String(options.url);
	const full = /^[a-z][a-z\d+.-]*:\/\//i.test(raw)
		? raw
		: `${String(options.baseURL || '').replace(/\/+$/, '')}/${raw.replace(/^\/+/, '')}`;
	const url = new URL(full);
	const mapped = originMap.get(url.origin);
	return mapped ? new URL(`${mapped}${url.pathname}${url.search}`) : url;
}

async function httpRequest(options) {
	const url = addressOf(options);
	for (const [key, value] of Object.entries(options.qs || {})) {
		if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
	}
	const headers = {};
	for (const [key, value] of Object.entries(options.headers || {})) headers[key] = String(value);
	let body;
	if (Buffer.isBuffer(options.body)) {
		body = options.body;
	} else if (options.body !== undefined) {
		body = JSON.stringify(options.body);
		if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
			headers['content-type'] = 'application/json';
		}
	}
	let response;
	try {
		response = await fetch(url, {
			method: options.method || 'GET',
			headers,
			body,
			redirect: options.disableFollowRedirect ? 'manual' : 'follow',
		});
	} catch (error) {
		const failure = new Error(error.cause?.message || error.message);
		failure.code = error.cause?.code || 'ECONNREFUSED';
		throw failure;
	}
	if (!options.ignoreHttpStatusErrors && response.status >= 400) {
		const failure = new Error(`Request failed with status code ${response.status}`);
		failure.response = { status: response.status };
		throw failure;
	}
	let parsed;
	if (options.encoding === 'stream') {
		parsed = Readable.fromWeb(response.body);
	} else if (options.encoding === 'arraybuffer') {
		parsed = Buffer.from(await response.arrayBuffer());
	} else {
		const text = await response.text();
		try {
			parsed = text ? JSON.parse(text) : '';
		} catch {
			parsed = text;
		}
	}
	if (!options.returnFullResponse) return parsed;
	return {
		body: parsed,
		statusCode: response.status,
		statusMessage: response.statusText,
		headers: Object.fromEntries(response.headers),
	};
}

function createBase(input) {
	const credentials = { apiKey: input.apiKey, baseUrl: input.baseUrl };
	const binaryStore = input.binaryStore || new Map();
	const parameters = input.parameters || {};
	const warnings = [];

	const context = {
		warnings,
		getNode: () => NODE,
		getWorkflow: () => ({ id: 'wf-1', name: input.workflowName || 'Test workflow', active: true }),
		getCredentials: async (name) => {
			if (name !== 'fileFeedApi') throw new Error(`Unknown credential ${name}`);
			return credentials;
		},
		logger: {
			warn: (message, meta) => warnings.push({ message, meta }),
			error: (message, meta) => warnings.push({ message, meta }),
			info: () => {},
			debug: () => {},
		},
		helpers: {
			httpRequest,
			async httpRequestWithAuthentication(credentialType, options) {
				if (credentialType !== 'fileFeedApi') throw new Error(`Unknown credential ${credentialType}`);
				// As in n8n: the credential changes the request, then the request is sent.
				return await httpRequest(await new FileFeedApi().authenticate(credentials, options));
			},
			returnJsonArray: (data) => (Array.isArray(data) ? data : [data]).map((json) => ({ json })),
		},
	};
	return { context, credentials, binaryStore, parameters };
}

function parameterReader(parametersFor) {
	return (name, itemIndex, fallback, options) => {
		const value = readPath(parametersFor(itemIndex), name);
		if (value === undefined) {
			if (fallback === undefined) throw new Error(`Could not get parameter "${name}"`);
			return fallback;
		}
		// A resource locator is stored as { mode, value }.
		if (options?.extractValue && value && typeof value === 'object' && 'value' in value) {
			return value.value;
		}
		return value;
	};
}

/**
 * @param input.parameters one object for every item, or a list with one object per item
 * @param input.items input items; default is one empty item
 */
function createExecuteContext(input) {
	const { context, binaryStore, parameters } = createBase(input);
	const items = input.items || [{ json: {} }];
	const parametersFor = (index) => (Array.isArray(parameters) ? parameters[index] : parameters);

	context.wholeFileReads = 0;
	context.getInputData = () => items;
	context.continueOnFail = () => input.continueOnFail === true;
	context.getNodeParameter = parameterReader(parametersFor);

	Object.assign(context.helpers, {
		assertBinaryData(itemIndex, propertyName) {
			const binary = items[itemIndex].binary?.[propertyName];
			if (!binary) {
				throw new NodeOperationError(NODE, `This operation expects the node's input data to contain a binary file '${propertyName}', but none was found [item ${itemIndex}]`, { itemIndex });
			}
			return binary;
		},
		async getBinaryDataBuffer(itemIndex, propertyName) {
			context.wholeFileReads += 1;
			const binary = items[itemIndex].binary[propertyName];
			if (binary.id) return binaryStore.get(binary.id);
			return Buffer.from(binary.data, 'base64');
		},
		async getBinaryMetadata(id) {
			return { fileSize: input.reportedSize ?? binaryStore.get(id).length };
		},
		// The real store hands out chunks of any size up to chunkSize.
		async getBinaryStream(id, chunkSize) {
			const bytes = binaryStore.get(id);
			const step = input.streamChunkSize || chunkSize || 64 * 1024;
			return Readable.from(
				(function* () {
					for (let start = 0; start < bytes.length; start += step) {
						yield bytes.subarray(start, start + step);
					}
				})(),
			);
		},
		async prepareBinaryData(source, fileName, mimeType) {
			let bytes = source;
			if (!Buffer.isBuffer(source)) {
				const chunks = [];
				for await (const chunk of source) chunks.push(chunk);
				bytes = Buffer.concat(chunks);
			}
			return {
				data: bytes.toString('base64'),
				fileName,
				mimeType: mimeType || 'application/octet-stream',
				fileSize: String(bytes.length),
			};
		},
	});
	return context;
}

function createLoadOptionsContext(input) {
	const { context } = createBase(input);
	return context;
}

/** Context of the webhook lifecycle (checkExists, create, delete). */
function createHookContext(input) {
	const { context, parameters } = createBase(input);
	const staticData = input.staticData || {};
	context.staticData = staticData;
	context.getWorkflowStaticData = () => staticData;
	context.getNodeWebhookUrl = () => input.webhookUrl || 'https://n8n.example.com/webhook/abc/webhook';
	const read = parameterReader(() => parameters);
	context.getNodeParameter = (name, fallback, options) => read(name, 0, fallback, options);
	return context;
}

/** Context of one incoming webhook request. */
function createWebhookContext(input) {
	const { context, parameters } = createBase(input);
	const staticData = input.staticData || {};
	const response = { statusCode: undefined, body: undefined };
	const headers = {};
	for (const [key, value] of Object.entries(input.headers || {})) headers[key.toLowerCase()] = value;
	const parsed = input.parsedBody !== undefined ? input.parsedBody : JSON.parse(input.rawBody.toString('utf8'));
	const request = { headers, body: parsed };
	if (input.rawBodyAvailable !== false) request.rawBody = input.rawBody;

	context.response = response;
	context.getWorkflowStaticData = () => staticData;
	context.getRequestObject = () => request;
	context.getHeaderData = () => headers;
	context.getBodyData = () => parsed;
	context.getResponseObject = () => ({
		status(code) {
			response.statusCode = code;
			return this;
		},
		json(body) {
			response.body = body;
			return this;
		},
	});
	const read = parameterReader(() => parameters);
	context.getNodeParameter = (name, fallback, options) => read(name, 0, fallback, options);
	return context;
}

module.exports = {
	mapOrigin,
	createExecuteContext,
	createHookContext,
	createLoadOptionsContext,
	createWebhookContext,
	httpRequest,
};
