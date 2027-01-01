'use strict';

// A stand-in for the FileFeed API and for its storage, in memory.
// It follows the controllers of the backend for the routes the node calls:
// same paths, same field names, same status codes, same error bodies.

const http = require('node:http');
const crypto = require('node:crypto');

const API_KEY = 'ff-test-key';
const uuid = () => crypto.randomUUID();
const now = () => new Date().toISOString();

class HttpProblem extends Error {
	constructor(status, body) {
		super(typeof body.message === 'string' ? body.message : 'problem');
		this.status = status;
		this.body = body;
	}
}

const ERROR_NAMES = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict' };

function problem(status, message, extra = {}) {
	return new HttpProblem(status, { statusCode: status, message, error: ERROR_NAMES[status] || 'Error', ...extra });
}

function createStandIn(options = {}) {
	const state = {
		apiKey: API_KEY,
		// "old": the API that is live today. It refuses the field "overwrite" and
		// replaces a taken name without a word. "new": it answers 409 DESTINATION_EXISTS.
		contract: options.contract || 'old',
		multipartThreshold: options.multipartThreshold || 16 * 1024 * 1024,
		partSize: options.partSize || 8 * 1024 * 1024,
		browsePageSize: options.browsePageSize || 1000,
		features: { storageLinks: true, storageEvents: true },
		connections: new Map(),
		files: new Map(),
		folders: new Map(),
		tickets: new Map(),
		uploads: new Map(),
		webhooks: new Map(),
		subscriptions: new Map(),
		links: new Map(),
		runs: [],
		rows: new Map(),
		requests: [],
		faults: [],
		baseUrl: '',
		storageBaseUrl: undefined,
	};

	function addConnection(name, type = 'SFTP') {
		const id = uuid();
		const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
		const connection = {
			id,
			name,
			type,
			createdAt: now(),
			updatedAt: now(),
			...(type === 'SFTP'
				? {
						sftpUsername: null,
						awsUserName: `${slug}--example`,
						awsPublicKey: null,
						useHostedSFTP: true,
						inboundPollingEnabled: false,
						sftpServerDataId: 'server-1',
						lastModifiedById: null,
						ipWhitelist: null,
						sftpServer: {
							id: 'server-1',
							name: 'Hosted',
							host: 'sftp.filefeed.io',
							port: 22,
							isAwsHosted: true,
							awsServerId: 's-123',
							status: 'ONLINE',
						},
					}
				: {
						emailInbox: {
							inboundAddress: `${slug}@in.filefeed.io`,
							allowedSenders: [],
							allowedFormats: ['csv'],
							subjectFilter: null,
						},
					}),
		};
		state.connections.set(id, connection);
		state.files.set(id, new Map());
		state.folders.set(id, new Set());
		return connection;
	}

	function addRun(fields = {}) {
		const run = {
			id: uuid(),
			filename: 'data.csv',
			path: 'acme/data.csv',
			mimetype: 'text/csv',
			size: 120,
			clientId: 'c-1',
			schemaId: 's-1',
			pipelineId: 'p-1',
			pipelineName: 'Orders',
			pipelineDirection: 'inbound',
			isPipelineDeleted: false,
			metadata: { recordCount: 3 },
			status: 'completed',
			errorMessage: null,
			createdAt: now(),
			updatedAt: now(),
			processedAt: now(),
			client: { id: 'c-1', name: 'Acme' },
			pipeline: { id: 'p-1', name: 'Orders' },
			...fields,
		};
		state.runs.push(run);
		return run;
	}

	function putFile(connectionId, path, bytes, contentType) {
		state.files.get(connectionId).set(path, {
			bytes: Buffer.from(bytes),
			contentType: contentType || 'application/octet-stream',
			lastModified: now(),
		});
	}

	function failNext(method, match, status, body, times = 1, headers = {}) {
		state.faults.push({ method, match, status, body, times, headers });
	}

	function storageUrl(kind, token) {
		return `${state.storageBaseUrl || state.baseUrl}/storage/${kind}/${token}`;
	}

	function connectionOf(id) {
		const connection = state.connections.get(String(id));
		if (!connection) throw problem(404, 'Connection not found');
		return connection;
	}

	function cleanPath(raw) {
		return String(raw || '')
			.split('/')
			.filter(Boolean)
			.join('/');
	}

	function existsAt(connectionId, path) {
		if (state.files.get(connectionId).has(path)) return 'file';
		if (state.folders.get(connectionId).has(path)) return 'folder';
		for (const key of state.files.get(connectionId).keys()) {
			if (key.startsWith(`${path}/`)) return 'folder';
		}
		return null;
	}

	/** The two contracts of upload ticket, move and rename. */
	function checkOverwrite(body, connectionId, destination) {
		if (state.contract === 'old') {
			if ('overwrite' in body) throw problem(400, ['property overwrite should not exist']);
			return;
		}
		const kind = existsAt(connectionId, destination);
		if (kind && body.overwrite !== true) {
			throw problem(409, `A ${kind} already exists at ${destination}`, {
				code: 'DESTINATION_EXISTS',
				kind,
				path: destination,
			});
		}
	}

	function requireFields(body, fields) {
		const missing = fields.filter((field) => body[field] === undefined || body[field] === '');
		if (missing.length > 0) throw problem(400, missing.map((field) => `${field} should not be empty`));
	}

	// The two refusals of the backend for an address it will not call
	// (src/common/utils/ssrf-protection.ts and webhooks.service.ts). Plain http
	// to a public address is accepted.
	function refuseUnsafeShape(raw) {
		let url;
		try {
			url = new URL(String(raw));
		} catch {
			url = undefined;
		}
		const host = url ? url.hostname.toLowerCase().replace(/^\[|\]$/g, '') : '';
		const privateLiteral = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host) || host === '::1';
		if (!url || !['http:', 'https:'].includes(url.protocol) || host === 'localhost' || host.endsWith('.localhost') || privateLiteral) {
			// The check of the field, before the service runs.
			throw problem(400, [
				'URL must be a valid http/https URL pointing to a public address. Private IPs, localhost, and metadata endpoints are not allowed.',
			]);
		}
	}

	function refuseUnsafeName(raw) {
		const host = new URL(String(raw)).hostname.toLowerCase();
		// Names that the stand-in "resolves" to a private address, or not at all.
		if (host.endsWith('.private.test')) {
			throw problem(400, `Webhook URL is not allowed: Webhook URL blocked: hostname "${host}" resolves to IP 10.0.0.5 is not a public address`);
		}
		if (host.endsWith('.nowhere.test')) {
			throw problem(400, `Webhook URL is not allowed: Could not resolve hostname "${host}" - no DNS records found.`);
		}
	}

	function publicWebhook(webhook) {
		const { secret: _secret, ...rest } = webhook;
		return rest;
	}

	function linkStatus(link) {
		return link.revokedAt ? 'revoked' : 'active';
	}

	function publicLink(link) {
		const { token: _token, revokedAt: _revokedAt, ...rest } = link;
		return { ...rest, url: null, status: linkStatus(link) };
	}

	// Production answers with the allow list as JSON text, and null when there is none.
	const allowListText = (list) => (Array.isArray(list) && list.length > 0 ? JSON.stringify(list) : null);

	const routes = [
		['GET', /^\/account$/, () => ({
			user: { id: 'u-1', email: 'dev@example.com', name: 'Dev', role: 'admin' },
			workspace: { id: 'w-1', name: 'Example', subdomain: 'example', isVerified: true, apiVersion: '2026-05-25' },
		})],

		// ---- connections
		['GET', /^\/connections$/, () => [...state.connections.values()]],
		['POST', /^\/connections$/, ({ body }) => {
			requireFields(body, ['name']);
			if ([...state.connections.values()].some((c) => c.name === body.name)) {
				throw problem(409, `Client with name ${body.name} already exists in this workspace`);
			}
			if (body.useHostedSFTP && !body.awsPassword && !body.awsPublicKey) {
				throw problem(400, 'Either password or SSH public key must be provided for SFTP authentication');
			}
			const connection = addConnection(body.name, body.type || 'SFTP');
			connection.useHostedSFTP = !!body.useHostedSFTP;
			connection.awsPublicKey = body.awsPublicKey || null;
			connection.ipWhitelist = allowListText(body.ipWhitelist);
			connection.received = body;
			return [201, connection];
		}],
		['GET', /^\/connections\/([^/]+)$/, ({ params }) => connectionOf(params[0])],
		['PATCH', /^\/connections\/([^/]+)$/, ({ params, body }) => {
			const connection = connectionOf(params[0]);
			const known = ['name', 'awsPassword', 'awsPublicKey', 'ipWhitelist'];
			if (!known.some((field) => body[field] !== undefined)) {
				throw problem(400, `At least one of these fields must be provided: ${known.join(', ')}`);
			}
			if (body.name !== undefined) connection.name = body.name;
			if (body.awsPublicKey !== undefined) connection.awsPublicKey = body.awsPublicKey || null;
			if (body.ipWhitelist !== undefined) connection.ipWhitelist = allowListText(body.ipWhitelist);
			connection.received = body;
			connection.updatedAt = now();
			return connection;
		}],

		// ---- documents
		['GET', /^\/documents\/browse$/, ({ query }) => {
			if (!query.connectionId) throw problem(400, 'connectionId is required');
			connectionOf(query.connectionId);
			const folder = cleanPath(query.path);
			const prefix = folder ? `${folder}/` : '';
			const folders = new Map();
			const files = [];
			for (const [path, file] of state.files.get(query.connectionId)) {
				if (!path.startsWith(prefix)) continue;
				const rest = path.slice(prefix.length);
				if (rest.includes('/')) {
					const name = rest.split('/')[0];
					folders.set(name, { name, path: `${prefix}${name}`, isPipelineProtected: false });
				} else {
					files.push({
						name: rest,
						path,
						size: file.bytes.length,
						lastModified: file.lastModified,
						isPipelineProtected: false,
					});
				}
			}
			for (const path of state.folders.get(query.connectionId)) {
				if (!path.startsWith(prefix)) continue;
				const name = path.slice(prefix.length).split('/')[0];
				if (name) folders.set(name, { name, path: `${prefix}${name}`, isPipelineProtected: false });
			}
			const entries = [
				...[...folders.values()].sort((a, b) => a.name.localeCompare(b.name)).map((entry) => ['folder', entry]),
				...files.sort((a, b) => a.name.localeCompare(b.name)).map((entry) => ['file', entry]),
			];
			const start = query.token ? Number(Buffer.from(query.token, 'base64').toString()) : 0;
			const page = entries.slice(start, start + state.browsePageSize);
			const next = start + state.browsePageSize;
			return {
				folders: page.filter(([kind]) => kind === 'folder').map(([, entry]) => entry),
				files: page.filter(([kind]) => kind === 'file').map(([, entry]) => entry),
				...(next < entries.length ? { nextToken: Buffer.from(String(next)).toString('base64') } : {}),
				breadcrumb: { connectionId: query.connectionId, segments: folder ? folder.split('/') : [] },
			};
		}],
		['GET', /^\/documents\/metadata$/, ({ query }) => {
			if (!query.connectionId || !query.path) throw problem(400, 'connectionId and path are required');
			connectionOf(query.connectionId);
			const path = cleanPath(query.path);
			const file = state.files.get(query.connectionId).get(path);
			if (!file) throw problem(404, 'File not found');
			return { path, name: path.split('/').pop(), size: file.bytes.length, contentType: file.contentType };
		}],
		['GET', /^\/documents\/download$/, ({ query }) => {
			if (!query.connectionId || !query.path) throw problem(400, 'connectionId and path are required');
			connectionOf(query.connectionId);
			const path = cleanPath(query.path);
			const file = state.files.get(query.connectionId).get(path);
			if (!file) throw problem(404, 'File not found');
			const token = uuid();
			state.tickets.set(token, { kind: 'get', connectionId: query.connectionId, path });
			return {
				url: storageUrl('get', token),
				filename: path.split('/').pop(),
				mimetype: file.contentType,
				size: file.bytes.length,
				expiresIn: 900,
			};
		}],
		['POST', /^\/documents\/upload-url$/, ({ body }) => {
			requireFields(body, ['connectionId', 'filename']);
			if (!Number.isInteger(body.size) || body.size < 0) throw problem(400, ['size must be an integer number']);
			connectionOf(body.connectionId);
			const folder = cleanPath(body.path);
			const path = folder ? `${folder}/${body.filename}` : body.filename;
			checkOverwrite(body, body.connectionId, path);
			if (body.size < state.multipartThreshold) {
				const token = uuid();
				state.tickets.set(token, {
					kind: 'single',
					connectionId: body.connectionId,
					path,
					contentType: body.contentType,
				});
				return [201, {
					mode: 'single',
					path,
					url: storageUrl('single', token),
					headers: body.contentType ? { 'Content-Type': body.contentType } : {},
				}];
			}
			const uploadId = uuid();
			const count = Math.max(1, Math.ceil(body.size / state.partSize));
			state.uploads.set(uploadId, {
				connectionId: body.connectionId,
				path,
				contentType: body.contentType,
				parts: new Map(),
				state: 'open',
			});
			const parts = [];
			for (let partNumber = 1; partNumber <= count; partNumber++) {
				const token = uuid();
				state.tickets.set(token, { kind: 'part', uploadId, partNumber });
				parts.push({ partNumber, url: storageUrl('part', token) });
			}
			return [201, { mode: 'multipart', path, uploadId, parts, partSize: state.partSize }];
		}],
		['POST', /^\/documents\/upload-complete$/, ({ body }) => {
			requireFields(body, ['connectionId', 'path', 'uploadId', 'parts']);
			const upload = state.uploads.get(body.uploadId);
			if (!upload || upload.state !== 'open') throw problem(404, 'Upload not found');
			const buffers = [];
			body.parts.forEach((part, index) => {
				const stored = upload.parts.get(part.partNumber);
				if (part.partNumber !== index + 1 || !stored || stored.etag !== part.etag) {
					throw problem(400, `Part ${part.partNumber} does not match what storage holds`);
				}
				buffers.push(stored.bytes);
			});
			const bytes = Buffer.concat(buffers);
			putFile(upload.connectionId, upload.path, bytes, upload.contentType);
			upload.state = 'completed';
			return [201, { path: upload.path, size: bytes.length, etag: 'final' }];
		}],
		['POST', /^\/documents\/upload-abort$/, ({ body }) => {
			requireFields(body, ['connectionId', 'path', 'uploadId']);
			const upload = state.uploads.get(body.uploadId);
			if (upload) upload.state = 'aborted';
			return [201, { aborted: true }];
		}],
		['POST', /^\/documents\/folders$/, ({ body }) => {
			requireFields(body, ['connectionId', 'path']);
			connectionOf(body.connectionId);
			const path = cleanPath(body.path);
			state.folders.get(body.connectionId).add(path);
			return [201, { created: true, path }];
		}],
		['POST', /^\/documents\/move$/, ({ body }) => {
			requireFields(body, ['connectionId', 'from', 'to']);
			connectionOf(body.connectionId);
			const files = state.files.get(body.connectionId);
			const from = cleanPath(body.from);
			const to = cleanPath(body.to);
			if (!existsAt(body.connectionId, from)) throw problem(404, 'Source not found');
			checkOverwrite(body, body.connectionId, to);
			if (files.has(from)) {
				files.set(to, files.get(from));
				files.delete(from);
			} else {
				for (const key of [...files.keys()]) {
					if (!key.startsWith(`${from}/`)) continue;
					files.set(`${to}/${key.slice(from.length + 1)}`, files.get(key));
					files.delete(key);
				}
			}
			return [201, { moved: true }];
		}],
		['POST', /^\/documents\/rename$/, ({ body }) => {
			requireFields(body, ['connectionId', 'path', 'newName']);
			connectionOf(body.connectionId);
			const files = state.files.get(body.connectionId);
			const path = cleanPath(body.path);
			if (String(body.newName).includes('/')) throw problem(400, 'Invalid name');
			if (!files.has(path)) throw problem(404, 'Source not found');
			const parent = path.split('/').slice(0, -1).join('/');
			const to = parent ? `${parent}/${body.newName}` : body.newName;
			checkOverwrite(body, body.connectionId, to);
			files.set(to, files.get(path));
			files.delete(path);
			return [201, { renamed: true, path: to }];
		}],
		['DELETE', /^\/documents\/object$/, ({ query }) => {
			if (!query.connectionId || !query.path) throw problem(400, 'connectionId and path are required');
			connectionOf(query.connectionId);
			const path = cleanPath(query.path);
			if (!state.files.get(query.connectionId).delete(path)) throw problem(404, 'File not found');
			return { deleted: true };
		}],

		// ---- pipeline runs
		['GET', /^\/pipeline-runs$/, ({ query }) => {
			const page = Number(query.page || 1);
			const limit = Number(query.limit || 10);
			if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
				throw problem(400, ['limit must not be greater than 100']);
			}
			const allowedStatus = ['pending', 'processing', 'completed', 'delivered', 'failed', 'acknowledged'];
			if (query.status && !allowedStatus.includes(query.status)) {
				throw problem(400, ['status must be one of the following values: ' + allowedStatus.join(', ')]);
			}
			const matches = state.runs.filter(
				(run) =>
					(!query.clientId || run.clientId === query.clientId) &&
					(!query.pipelineId || run.pipelineId === query.pipelineId) &&
					(!query.status || run.status === query.status) &&
					(!query.pipelineName || run.pipelineName.toLowerCase().includes(query.pipelineName.toLowerCase())) &&
					(!query.connectionName || run.client.name.toLowerCase().includes(query.connectionName.toLowerCase())),
			);
			return {
				data: matches.slice((page - 1) * limit, page * limit),
				total: matches.length,
				page,
				limit,
				totalPages: Math.ceil(matches.length / limit),
			};
		}],
		['GET', /^\/pipeline-runs\/([^/]+)$/, ({ params }) => {
			const run = state.runs.find((candidate) => candidate.id === params[0]);
			if (!run) throw problem(404, `Pipeline run with ID ${params[0]} not found`);
			return run;
		}],
		['PATCH', /^\/pipeline-runs\/([^/]+)\/status$/, ({ params, body }) => {
			requireFields(body, ['status']);
			const run = state.runs.find((candidate) => candidate.id === params[0]);
			if (!run || !['completed', 'delivered', 'acknowledged'].includes(run.status)) {
				throw problem(404, 'Pipeline run not found or not eligible for acknowledgement.');
			}
			run.status = body.status;
			return run;
		}],
		['GET', /^\/files\/pipeline-runs\/([^/]+)$/, ({ params, query }) => {
			const rows = state.rows.get(params[0]);
			if (!rows) throw problem(404, `Pipeline run with ID ${params[0]} not found`);
			if (query.offset === undefined && query.limit === undefined) return rows;
			const offset = Number(query.offset || 0);
			const limit = query.limit === undefined ? rows.length - offset : Number(query.limit);
			const data = rows.slice(offset, offset + limit);
			return { data, pagination: { total: rows.length, offset, limit, returned: data.length } };
		}],

		// ---- storage links
		['GET', /^\/storage-links\/enabled$/, () => ({ enabled: state.features.storageLinks })],
		['POST', /^\/storage-links$/, ({ body }) => {
			requireFields(body, ['connectionId', 'type']);
			if (!['SHARE', 'UPLOAD'].includes(body.type)) throw problem(400, ['type must be one of the following values: SHARE, UPLOAD']);
			const connection = connectionOf(body.connectionId);
			const path = cleanPath(body.path);
			if (body.type === 'SHARE' && path && !existsAt(body.connectionId, path)) {
				throw problem(404, 'File or folder not found');
			}
			const token = crypto.randomBytes(32).toString('base64url');
			const link = {
				id: uuid(),
				type: body.type,
				connectionId: connection.id,
				connectionName: connection.name,
				path,
				isFolder: !state.files.get(connection.id).has(path),
				name: body.name ?? null,
				tokenPrefix: token.slice(0, 6),
				hasPassword: !!body.password,
				expiresAt: body.expiresAt === undefined ? new Date(Date.now() + 30 * 864e5).toISOString() : body.expiresAt,
				maxUses: body.maxUses ?? null,
				useCount: 0,
				maxFileSizeBytes: body.maxFileSizeBytes ?? null,
				lastUsedAt: null,
				createdAt: now(),
				token,
				received: body,
			};
			state.links.set(link.id, link);
			return [201, { ...publicLink(link), url: `https://example.filefeed.io/l/${token}`, token }];
		}],
		['GET', /^\/storage-links$/, ({ query }) => ({
			data: [...state.links.values()]
				.filter(
					(link) =>
						(!query.connectionId || link.connectionId === query.connectionId) &&
						(!query.type || link.type === query.type) &&
						(!query.status || linkStatus(link) === query.status),
				)
				.map(publicLink),
		})],
		['GET', /^\/storage-links\/([^/]+)$/, ({ params }) => {
			const link = state.links.get(params[0]);
			if (!link) throw problem(404, 'Storage link not found');
			return publicLink(link);
		}],
		['DELETE', /^\/storage-links\/([^/]+)$/, ({ params }) => {
			const link = state.links.get(params[0]);
			if (!link) throw problem(404, 'Storage link not found');
			link.revokedAt = now();
			return [204, undefined];
		}],

		// ---- storage events
		['GET', /^\/storage-events\/enabled$/, () => ({ enabled: state.features.storageEvents, sweeperEnabled: true })],
		['GET', /^\/storage-events\/subscriptions$/, () => [...state.subscriptions.values()]],
		['POST', /^\/storage-events\/subscriptions$/, ({ body }) => {
			requireFields(body, ['webhookId']);
			const webhook = state.webhooks.get(body.webhookId);
			if (!webhook) throw problem(404, 'Webhook not found');
			if (body.connectionId) connectionOf(body.connectionId);
			const subscription = {
				id: uuid(),
				webhookId: webhook.id,
				webhookName: webhook.name,
				connectionId: body.connectionId ?? null,
				connectionName: body.connectionId ? state.connections.get(body.connectionId).name : null,
				createdAt: now(),
			};
			state.subscriptions.set(subscription.id, subscription);
			return [201, subscription];
		}],
		['DELETE', /^\/storage-events\/subscriptions\/([^/]+)$/, ({ params }) => {
			if (!state.subscriptions.delete(params[0])) throw problem(404, 'Subscription not found');
			return [204, undefined];
		}],

		// ---- webhooks
		['POST', /^\/webhooks\/zapier\/pipeline-run-events\/subscribe$/, ({ body }) => {
			requireFields(body, ['targetUrl']);
			refuseUnsafeShape(body.targetUrl);
			refuseUnsafeName(body.targetUrl);
			const webhook = {
				id: uuid(),
				name: `Zapier Pipeline Run Events ${now()}`,
				description: 'Zapier subscription for pipeline run events',
				url: body.targetUrl,
				eventType: 'PIPELINE_RUN_EVENT',
				headers: { 'X-FileFeed-Source': 'zapier' },
				isActive: true,
				createdAt: now(),
				updatedAt: now(),
				secret: crypto.randomBytes(32).toString('hex'),
			};
			state.webhooks.set(webhook.id, webhook);
			return [201, { id: webhook.id, targetUrl: webhook.url }];
		}],
		['POST', /^\/webhooks$/, ({ body }) => {
			requireFields(body, ['name', 'url']);
			refuseUnsafeShape(body.url);
			if ([...state.webhooks.values()].some((webhook) => webhook.name === body.name)) {
				throw problem(409, `Webhook with name ${body.name} already exists in this workspace`);
			}
			refuseUnsafeName(body.url);
			const webhook = {
				id: uuid(),
				name: body.name,
				description: body.description ?? null,
				url: body.url,
				eventType: 'GENERAL',
				headers: body.headers ?? {},
				isActive: body.isActive !== false,
				createdAt: now(),
				updatedAt: now(),
				secret: crypto.randomBytes(32).toString('hex'),
			};
			state.webhooks.set(webhook.id, webhook);
			return [201, { ...publicWebhook(webhook), secret: webhook.secret }];
		}],
		['GET', /^\/webhooks\/([^/]+)\/secret$/, ({ params }) => {
			const webhook = state.webhooks.get(params[0]);
			if (!webhook) throw problem(404, `Webhook with ID ${params[0]} not found`);
			return { secret: webhook.secret };
		}],
		['GET', /^\/webhooks\/([^/]+)$/, ({ params }) => {
			const webhook = state.webhooks.get(params[0]);
			if (!webhook) throw problem(404, `Webhook with ID ${params[0]} not found`);
			return publicWebhook(webhook);
		}],
		['PATCH', /^\/webhooks\/([^/]+)$/, ({ params, body }) => {
			const webhook = state.webhooks.get(params[0]);
			if (!webhook) throw problem(404, `Webhook with ID ${params[0]} not found`);
			const known = ['name', 'description', 'url', 'isActive', 'headers'];
			const unknown = Object.keys(body).filter((field) => !known.includes(field));
			if (unknown.length > 0) throw problem(400, unknown.map((field) => `property ${field} should not exist`));
			Object.assign(webhook, body, { updatedAt: now() });
			return publicWebhook(webhook);
		}],
		['DELETE', /^\/webhooks\/([^/]+)$/, ({ params }) => {
			if (!state.webhooks.has(params[0])) throw problem(404, `Webhook with ID ${params[0]} not found`);
			state.webhooks.delete(params[0]);
			for (const [id, subscription] of state.subscriptions) {
				if (subscription.webhookId === params[0]) state.subscriptions.delete(id);
			}
			return undefined;
		}],
	];

	function featureGate(path) {
		if (path.startsWith('/storage-links') && path !== '/storage-links/enabled') return state.features.storageLinks;
		if (path.startsWith('/storage-events') && path !== '/storage-events/enabled') return state.features.storageEvents;
		return true;
	}

	function handleStorage(request, response, path, bytes) {
		const [, , kind, token] = path.split('/');
		const ticket = state.tickets.get(token);
		if (!ticket || ticket.kind !== kind) {
			response.writeHead(403, { 'content-type': 'application/xml' });
			response.end('<Error><Code>AccessDenied</Code></Error>');
			return;
		}
		// Storage knows nothing of the API key. A request that carries it leaked it.
		if (request.headers['x-api-key']) state.keyLeakedToStorage = true;
		if (kind === 'get' && request.method === 'GET') {
			const file = state.files.get(ticket.connectionId).get(ticket.path);
			response.writeHead(200, { 'content-type': file.contentType, 'content-length': file.bytes.length });
			response.end(file.bytes);
			return;
		}
		if (kind === 'single' && request.method === 'PUT') {
			if (ticket.contentType && request.headers['content-type'] !== ticket.contentType) {
				response.writeHead(403, { 'content-type': 'application/xml' });
				response.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
				return;
			}
			putFile(ticket.connectionId, ticket.path, bytes, ticket.contentType);
			response.writeHead(200, { etag: '"single"' });
			response.end();
			return;
		}
		if (kind === 'part' && request.method === 'PUT') {
			const upload = state.uploads.get(ticket.uploadId);
			const etag = `"${crypto.createHash('md5').update(bytes).digest('hex')}"`;
			upload.parts.set(ticket.partNumber, { bytes, etag });
			response.writeHead(200, state.omitEtag ? {} : { etag });
			response.end();
			return;
		}
		response.writeHead(405);
		response.end();
	}

	const server = http.createServer((request, response) => {
		const chunks = [];
		request.on('data', (chunk) => chunks.push(chunk));
		request.on('end', () => {
			const bytes = Buffer.concat(chunks);
			const url = new URL(request.url, 'http://stand-in');
			const path = url.pathname;
			const query = Object.fromEntries(url.searchParams);
			let body = {};
			if (bytes.length > 0 && String(request.headers['content-type'] || '').includes('application/json')) {
				try {
					body = JSON.parse(bytes.toString('utf8'));
				} catch {
					body = {};
				}
			}
			state.requests.push({
				method: request.method,
				path,
				query,
				headers: request.headers,
				body: path.startsWith('/storage/') ? undefined : body,
				size: bytes.length,
				at: Date.now(),
			});

			const fault = state.faults.find(
				(candidate) => candidate.method === request.method && candidate.match.test(path) && candidate.times > 0,
			);
			if (fault) {
				fault.times -= 1;
				// Status 0 stands for a connection that breaks before any answer.
				if (fault.status === 0) {
					request.socket.destroy();
					return;
				}
				const payload = typeof fault.body === 'string' ? fault.body : JSON.stringify(fault.body ?? {});
				response.writeHead(fault.status, { 'content-type': 'application/json', ...fault.headers });
				response.end(payload);
				return;
			}

			if (path.startsWith('/storage/')) {
				handleStorage(request, response, path, bytes);
				return;
			}

			const send = (status, payload) => {
				if (payload === undefined) {
					response.writeHead(status);
					response.end();
					return;
				}
				response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
				response.end(JSON.stringify(payload));
			};

			try {
				if (request.headers['x-api-key'] !== state.apiKey) throw problem(401, 'Invalid API key');
				if (!featureGate(path)) throw problem(404, `Cannot ${request.method} ${path}`);
				for (const [method, pattern, handler] of routes) {
					const match = request.method === method && pattern.exec(path);
					if (!match) continue;
					const result = handler({ params: match.slice(1).map(decodeURIComponent), query, body });
					if (Array.isArray(result) && typeof result[0] === 'number' && result.length === 2) {
						send(result[0], result[1]);
					} else {
						send(200, result);
					}
					return;
				}
				throw problem(404, `Cannot ${request.method} ${path}`);
			} catch (error) {
				if (error instanceof HttpProblem) {
					send(error.status, error.body);
					return;
				}
				send(500, { statusCode: 500, message: 'Internal server error' });
			}
		});
	});

	return {
		state,
		addConnection,
		addRun,
		putFile,
		failNext,
		calls(method, match) {
			return state.requests.filter((entry) => entry.method === method && match.test(entry.path));
		},
		async start() {
			await new Promise((resolve) => server.listen(options.port || 0, '127.0.0.1', resolve));
			state.baseUrl = `http://127.0.0.1:${server.address().port}`;
			return state.baseUrl;
		},
		async stop() {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}

/** What the backend sends: the body it signs is JSON.stringify of the payload. */
function signedDelivery(payload, secret) {
	const raw = Buffer.from(JSON.stringify(payload));
	return { raw, signature: crypto.createHmac('sha256', secret).update(raw).digest('hex') };
}

module.exports = { createStandIn, signedDelivery, API_KEY };
