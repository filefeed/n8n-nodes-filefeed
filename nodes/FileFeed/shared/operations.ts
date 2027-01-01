import type { IBinaryKeyData, IDataObject, IExecuteFunctions } from 'n8n-workflow';
import { jsonParse, NodeOperationError } from 'n8n-workflow';
import {
	assertFileName,
	getDownloadLink,
	normalizePath,
	postWithOverwrite,
	readFileBytes,
	uploadFile,
} from './files';
import { encodeSegment, fileFeedApiList, fileFeedApiRequest, isUsableId } from './transport';

export interface OperationResult {
	json: IDataObject | IDataObject[];
	binary?: IBinaryKeyData;
}

const RUNS_PAGE_SIZE = 100;
const ROWS_PAGE_SIZE = 1000;

function connectionIdOf(context: IExecuteFunctions, itemIndex: number): string {
	const value = context.getNodeParameter('connectionId', itemIndex, '', { extractValue: true });
	const id = String(value ?? '').trim();
	if (!id) {
		throw new NodeOperationError(context.getNode(), "'Connection' is empty", {
			itemIndex,
			description: 'Pick a connection from the list, or give its ID.',
		});
	}
	if (!isUsableId(id)) {
		throw new NodeOperationError(context.getNode(), "'Connection' is not an ID", {
			itemIndex,
			description: 'Pick a connection from the list, or give its ID.',
		});
	}
	return id;
}

function requiredId(
	context: IExecuteFunctions,
	name: string,
	displayName: string,
	itemIndex: number,
): string {
	const id = String(context.getNodeParameter(name, itemIndex, '') ?? '').trim();
	if (!id) {
		throw new NodeOperationError(context.getNode(), `'${displayName}' is empty`, { itemIndex });
	}
	if (!isUsableId(id)) {
		throw new NodeOperationError(context.getNode(), `'${displayName}' is not an ID`, {
			itemIndex,
		});
	}
	return id;
}

/** How many results the user asked for. Undefined means all of them. */
function wantedCount(context: IExecuteFunctions, itemIndex: number): number | undefined {
	if (context.getNodeParameter('returnAll', itemIndex, false)) return undefined;
	return Math.max(1, Number(context.getNodeParameter('limit', itemIndex, 50)));
}

function splitList(raw: unknown): string[] {
	return String(raw ?? '')
		.split(/[\s,]+/)
		.map((entry) => entry.trim())
		.filter((entry) => entry !== '');
}

// ---------------------------------------------------------------------------
// Simplified output: at most ten fields, the most used first.
// ---------------------------------------------------------------------------

/** The API answers with the allow list as JSON text; older answers hold a list. */
function allowListOf(raw: unknown): string[] {
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw !== 'string' || raw.trim() === '') return [];
	const parsed = jsonParse<unknown>(raw, { fallbackValue: null });
	return Array.isArray(parsed) ? parsed.map(String) : splitList(raw);
}

function simplifyConnection(connection: IDataObject): IDataObject {
	const server = (connection.sftpServer ?? {}) as IDataObject;
	const inbox = (connection.emailInbox ?? {}) as IDataObject;
	return {
		id: connection.id,
		name: connection.name,
		type: connection.type,
		sftpHost: server.host ?? connection.sftpHost ?? null,
		sftpPort: server.port ?? connection.sftpPort ?? null,
		sftpUsername: connection.awsUserName ?? connection.sftpUsername ?? null,
		emailAddress: inbox.inboundAddress ?? null,
		ipAllowList: allowListOf(connection.ipWhitelist),
		createdAt: connection.createdAt,
		updatedAt: connection.updatedAt,
	};
}

function simplifyRun(run: IDataObject): IDataObject {
	const metadata = (run.metadata ?? {}) as IDataObject;
	return {
		id: run.id,
		status: run.status,
		filename: run.filename,
		size: run.size,
		rowCount: metadata.recordCount ?? null,
		connectionId: run.clientId,
		pipelineId: run.pipelineId ?? null,
		pipelineName: run.pipelineName ?? null,
		errorMessage: run.errorMessage ?? null,
		createdAt: run.createdAt,
	};
}

function simplifyLink(link: IDataObject): IDataObject {
	return {
		id: link.id,
		type: link.type,
		url: link.url ?? null,
		status: link.status,
		name: link.name ?? null,
		connectionId: link.connectionId,
		path: link.path,
		expiresAt: link.expiresAt ?? null,
		maxUses: link.maxUses ?? null,
		useCount: link.useCount ?? 0,
	};
}

function shaped(
	context: IExecuteFunctions,
	itemIndex: number,
	data: IDataObject,
	simplifier: (value: IDataObject) => IDataObject,
): IDataObject {
	return context.getNodeParameter('simplify', itemIndex, true) ? simplifier(data) : data;
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

async function connectionCreate(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const method = context.getNodeParameter('signInMethod', i, 'password') as string;
	const additional = context.getNodeParameter('additionalFields', i, {}) as IDataObject;
	const body: IDataObject = {
		name: String(context.getNodeParameter('name', i)).trim(),
		type: 'SFTP',
		useHostedSFTP: true,
	};
	if (method === 'password' || method === 'both') {
		body.awsPassword = context.getNodeParameter('password', i) as string;
	}
	if (method === 'publicKey' || method === 'both') {
		body.awsPublicKey = String(context.getNodeParameter('publicKeys', i)).trim();
	}
	const allowed = splitList(additional.ipAllowList);
	if (allowed.length > 0) body.ipWhitelist = allowed;

	const created = await fileFeedApiRequest.call(context, 'POST', '/connections', {
		body,
		itemIndex: i,
		subject: 'connection',
	});
	return { json: shaped(context, i, created, simplifyConnection) };
}

async function connectionGet(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const id = connectionIdOf(context, i);
	const connection = await fileFeedApiRequest.call(
		context,
		'GET',
		`/connections/${encodeSegment(id)}`,
		{ itemIndex: i, subject: 'connection' },
	);
	return { json: shaped(context, i, connection, simplifyConnection) };
}

async function connectionGetAll(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	// The route has no paging: it answers with every connection of the workspace.
	const all = await fileFeedApiList.call(context, '/connections', { itemIndex: i });
	const wanted = wantedCount(context, i);
	const list = wanted === undefined ? all : all.slice(0, wanted);
	return { json: list.map((connection) => shaped(context, i, connection, simplifyConnection)) };
}

async function connectionUpdate(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const id = connectionIdOf(context, i);
	const fields = context.getNodeParameter('updateFields', i, {}) as IDataObject;
	const body: IDataObject = {};
	if (fields.name !== undefined && String(fields.name).trim() !== '') {
		body.name = String(fields.name).trim();
	}
	if (fields.password !== undefined && fields.password !== '') body.awsPassword = fields.password;
	// An empty value is a request too: it removes the keys or the restriction.
	if (fields.publicKeys !== undefined) body.awsPublicKey = String(fields.publicKeys).trim();
	if (fields.ipAllowList !== undefined) body.ipWhitelist = splitList(fields.ipAllowList);
	if (Object.keys(body).length === 0) {
		throw new NodeOperationError(context.getNode(), "'Update Fields' is empty", {
			itemIndex: i,
			description: 'Add at least one field to change.',
		});
	}
	const updated = await fileFeedApiRequest.call(
		context,
		'PATCH',
		`/connections/${encodeSegment(id)}`,
		{ body, itemIndex: i, subject: 'connection' },
	);
	return { json: shaped(context, i, updated, simplifyConnection) };
}

// ---------------------------------------------------------------------------
// File
// ---------------------------------------------------------------------------

async function fileGetAll(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const connectionId = connectionIdOf(context, i);
	const folder = normalizePath(
		context,
		context.getNodeParameter('folderPath', i, '/'),
		'Folder Path',
		i,
		{
			allowRoot: true,
		},
	);
	const options = context.getNodeParameter('options', i, {}) as IDataObject;
	const which = (options.return as string) ?? 'all';
	const wanted = wantedCount(context, i);

	const entries: IDataObject[] = [];
	let token: string | undefined;
	do {
		const page = await fileFeedApiRequest.call(context, 'GET', '/documents/browse', {
			qs: { connectionId, ...(folder ? { path: folder } : {}), ...(token ? { token } : {}) },
			itemIndex: i,
			subject: 'connection',
		});
		if (which !== 'files') {
			for (const folderEntry of (page.folders as IDataObject[]) ?? []) {
				entries.push({ type: 'folder', connectionId, ...folderEntry });
			}
		}
		if (which !== 'folders') {
			for (const fileEntry of (page.files as IDataObject[]) ?? []) {
				entries.push({ type: 'file', connectionId, ...fileEntry });
			}
		}
		token = typeof page.nextToken === 'string' && page.nextToken ? page.nextToken : undefined;
	} while (token && (wanted === undefined || entries.length < wanted));

	return { json: wanted === undefined ? entries : entries.slice(0, wanted) };
}

async function fileDownload(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const connectionId = connectionIdOf(context, i);
	const path = normalizePath(context, context.getNodeParameter('filePath', i), 'File Path', i, {
		exact: true,
	});
	const field = String(context.getNodeParameter('binaryPropertyName', i, 'data')) || 'data';
	const link = await getDownloadLink(context, i, connectionId, path);
	const bytes = await readFileBytes(context, i, link);
	const filename = (link.filename as string) || path.split('/').pop() || 'file';
	const binary = await context.helpers.prepareBinaryData(
		bytes,
		filename,
		(link.mimetype as string) || undefined,
	);
	return {
		json: {
			connectionId,
			path,
			filename,
			mimetype: link.mimetype ?? null,
			size: link.size ?? null,
		},
		binary: { [field]: binary },
	};
}

async function fileGetDownloadLink(
	context: IExecuteFunctions,
	i: number,
): Promise<OperationResult> {
	const connectionId = connectionIdOf(context, i);
	const path = normalizePath(context, context.getNodeParameter('filePath', i), 'File Path', i, {
		exact: true,
	});
	const link = await getDownloadLink(context, i, connectionId, path);
	return { json: { connectionId, path, ...link } };
}

async function fileUpload(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const connectionId = connectionIdOf(context, i);
	const folder = normalizePath(
		context,
		context.getNodeParameter('folderPath', i, '/'),
		'Folder Path',
		i,
		{
			allowRoot: true,
		},
	);
	const options = context.getNodeParameter('options', i, {}) as IDataObject;
	const result = await uploadFile(context, i, {
		connectionId,
		folder,
		binaryPropertyName: String(context.getNodeParameter('binaryPropertyName', i, 'data')) || 'data',
		fileName: options.fileName ? String(options.fileName) : undefined,
		overwrite: options.overwrite === true,
	});
	return { json: result };
}

async function fileMove(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const connectionId = connectionIdOf(context, i);
	const from = normalizePath(context, context.getNodeParameter('fromPath', i), 'Path', i, {
		exact: true,
	});
	const to = normalizePath(context, context.getNodeParameter('toPath', i), 'New Path', i, {
		exact: true,
	});
	const options = context.getNodeParameter('options', i, {}) as IDataObject;
	await postWithOverwrite(
		context,
		'/documents/move',
		{ connectionId, from, to },
		options.overwrite === true,
		to,
		i,
		'file or folder',
	);
	return { json: { moved: true, connectionId, from, path: to } };
}

async function fileRename(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const connectionId = connectionIdOf(context, i);
	const path = normalizePath(context, context.getNodeParameter('path', i), 'Path', i, {
		exact: true,
	});
	const newName = assertFileName(context, context.getNodeParameter('newName', i), 'New Name', i);
	const options = context.getNodeParameter('options', i, {}) as IDataObject;
	const parent = path.split('/').slice(0, -1).join('/');
	const destination = parent ? `${parent}/${newName}` : newName;
	const answer = await postWithOverwrite(
		context,
		'/documents/rename',
		{ connectionId, path, newName },
		options.overwrite === true,
		destination,
		i,
		'file or folder',
	);
	return {
		json: { renamed: true, connectionId, from: path, path: (answer.path as string) || destination },
	};
}

async function fileCreateFolder(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const connectionId = connectionIdOf(context, i);
	const path = normalizePath(
		context,
		context.getNodeParameter('newFolderPath', i),
		'Folder Path',
		i,
	);
	const answer = await fileFeedApiRequest.call(context, 'POST', '/documents/folders', {
		body: { connectionId, path },
		itemIndex: i,
		subject: 'connection',
	});
	return { json: { created: true, connectionId, path: (answer.path as string) || path } };
}

async function fileDelete(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const connectionId = connectionIdOf(context, i);
	const path = normalizePath(context, context.getNodeParameter('filePath', i), 'File Path', i, {
		exact: true,
	});
	// One file only. The route for a whole folder is not used by this node.
	await fileFeedApiRequest.call(context, 'DELETE', '/documents/object', {
		qs: { connectionId, path },
		itemIndex: i,
		subject: 'file',
	});
	return { json: { deleted: true } };
}

// ---------------------------------------------------------------------------
// Pipeline run
// ---------------------------------------------------------------------------

async function runGetAll(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const filters = context.getNodeParameter('filters', i, {}) as IDataObject;
	const wanted = wantedCount(context, i);
	const qs: IDataObject = {};
	if (filters.connectionId) qs.clientId = String(filters.connectionId).trim();
	if (filters.connectionName) qs.connectionName = filters.connectionName;
	if (filters.pipelineId) qs.pipelineId = String(filters.pipelineId).trim();
	if (filters.pipelineName) qs.pipelineName = filters.pipelineName;
	if (filters.status) qs.status = filters.status;

	const runs: IDataObject[] = [];
	// One page size for the whole listing, or the pages would overlap.
	const pageSize = wanted === undefined ? RUNS_PAGE_SIZE : Math.min(RUNS_PAGE_SIZE, wanted);
	let page = 1;
	let totalPages = 1;
	do {
		const answer = await fileFeedApiRequest.call(context, 'GET', '/pipeline-runs', {
			qs: { ...qs, page, limit: pageSize },
			itemIndex: i,
		});
		const data = (answer.data as IDataObject[]) ?? [];
		runs.push(...data);
		totalPages = Number(answer.totalPages ?? 1);
		if (data.length === 0) break;
		page += 1;
	} while (page <= totalPages && (wanted === undefined || runs.length < wanted));

	const list = wanted === undefined ? runs : runs.slice(0, wanted);
	return { json: list.map((run) => shaped(context, i, run, simplifyRun)) };
}

async function runGet(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const id = requiredId(context, 'pipelineRunId', 'Pipeline Run ID', i);
	const run = await fileFeedApiRequest.call(context, 'GET', `/pipeline-runs/${encodeSegment(id)}`, {
		itemIndex: i,
		subject: 'pipeline run',
	});
	return { json: shaped(context, i, run, simplifyRun) };
}

async function runGetRows(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const id = requiredId(context, 'pipelineRunId', 'Pipeline Run ID', i);
	const wanted = wantedCount(context, i);
	const rows: IDataObject[] = [];
	let offset = 0;
	let total = Infinity;
	while (offset < total && (wanted === undefined || rows.length < wanted)) {
		const limit =
			wanted === undefined ? ROWS_PAGE_SIZE : Math.min(ROWS_PAGE_SIZE, wanted - rows.length);
		const answer = (await fileFeedApiRequest.call(
			context,
			'GET',
			`/files/pipeline-runs/${encodeSegment(id)}`,
			{ qs: { offset, limit }, itemIndex: i, subject: 'pipeline run' },
		)) as unknown;
		// Without paging information the answer is the whole list.
		const paged = !Array.isArray(answer) && Array.isArray((answer as IDataObject).data);
		const data = (paged ? (answer as IDataObject).data : answer) as unknown[];
		if (!Array.isArray(data) || data.length === 0) break;
		for (const row of data) {
			rows.push(
				row && typeof row === 'object' && !Array.isArray(row)
					? (row as IDataObject)
					: ({ value: row } as IDataObject),
			);
		}
		if (!paged) break;
		const pagination = ((answer as IDataObject).pagination ?? {}) as IDataObject;
		total = Number(pagination.total ?? rows.length);
		offset += data.length;
	}
	return { json: wanted === undefined ? rows : rows.slice(0, wanted) };
}

async function runAcknowledge(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const id = requiredId(context, 'pipelineRunId', 'Pipeline Run ID', i);
	const run = await fileFeedApiRequest.call(
		context,
		'PATCH',
		`/pipeline-runs/${encodeSegment(id)}/status`,
		{ body: { status: 'acknowledged' }, itemIndex: i, subject: 'pipeline run' },
	);
	return { json: shaped(context, i, run, simplifyRun) };
}

// ---------------------------------------------------------------------------
// Share link
// ---------------------------------------------------------------------------

/**
 * A download link for the root folder hands out every file of the connection.
 * A path that is an expression is empty when the earlier node found nothing,
 * so an empty path must never mean "everything": the whole connection is a
 * link type of its own, and only that type leads to the root.
 */
function linkPath(context: IExecuteFunctions, linkType: string, i: number): string {
	if (linkType === 'SHARE_ALL') return '';
	if (linkType === 'UPLOAD') {
		// An upload link shows no file and replaces none, so the root is a valid folder for it.
		return normalizePath(
			context,
			context.getNodeParameter('uploadFolderPath', i, '/'),
			'Folder Path',
			i,
			{ allowRoot: true },
		);
	}
	if (linkType !== 'SHARE') {
		throw new NodeOperationError(context.getNode(), "'Link Type' is not a known link type", {
			itemIndex: i,
			description: "Use 'SHARE', 'SHARE_ALL' or 'UPLOAD'.",
		});
	}
	return normalizePath(context, context.getNodeParameter('path', i, ''), 'Path', i, {
		exact: true,
		whenEmpty: {
			message: "'Path' is empty, so the link would open every file of the connection",
			description:
				"Write the path of one file or folder, for example \"reports/2026-12.csv\". When a part of the path comes from an expression, check that it has a value. To share everything, set 'Link Type' to 'Download Link for the Whole Connection'.",
		},
	});
}

async function linkCreate(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const connectionId = connectionIdOf(context, i);
	const additional = context.getNodeParameter('additionalFields', i, {}) as IDataObject;
	const linkType = context.getNodeParameter('linkType', i, 'SHARE') as string;
	const type = linkType === 'UPLOAD' ? 'UPLOAD' : 'SHARE';
	const body: IDataObject = { connectionId, type, path: linkPath(context, linkType, i) };
	if (additional.name) body.name = String(additional.name);
	if (additional.password) body.password = additional.password;
	if (additional.neverExpires === true) {
		body.expiresAt = null;
	} else if (additional.expiresAt) {
		const date = new Date(String(additional.expiresAt));
		if (Number.isNaN(date.getTime())) {
			throw new NodeOperationError(context.getNode(), "'Expires At' is not a date", {
				itemIndex: i,
			});
		}
		body.expiresAt = date.toISOString();
	}
	if (additional.maxUses !== undefined) body.maxUses = Number(additional.maxUses);
	if (additional.maxFileSizeBytes !== undefined && type === 'UPLOAD') {
		body.maxFileSizeBytes = Number(additional.maxFileSizeBytes);
	}
	const link = await fileFeedApiRequest.call(context, 'POST', '/storage-links', {
		body,
		itemIndex: i,
		subject: 'connection, file or folder',
	});
	return { json: shaped(context, i, link, simplifyLink) };
}

async function linkGet(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const id = requiredId(context, 'shareLinkId', 'Share Link ID', i);
	const link = await fileFeedApiRequest.call(
		context,
		'GET',
		`/storage-links/${encodeSegment(id)}`,
		{
			itemIndex: i,
			subject: 'share link',
		},
	);
	return { json: shaped(context, i, link, simplifyLink) };
}

async function linkGetAll(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const filters = context.getNodeParameter('filters', i, {}) as IDataObject;
	const qs: IDataObject = {};
	if (filters.connectionId) qs.connectionId = String(filters.connectionId).trim();
	if (filters.type) qs.type = filters.type;
	if (filters.status) qs.status = filters.status;
	// The route has no paging: it answers with the newest links, at most 1000.
	const answer = await fileFeedApiRequest.call(context, 'GET', '/storage-links', {
		qs,
		itemIndex: i,
	});
	const all = (answer.data as IDataObject[]) ?? [];
	const wanted = wantedCount(context, i);
	const list = wanted === undefined ? all : all.slice(0, wanted);
	return { json: list.map((link) => shaped(context, i, link, simplifyLink)) };
}

async function linkRevoke(context: IExecuteFunctions, i: number): Promise<OperationResult> {
	const id = requiredId(context, 'shareLinkId', 'Share Link ID', i);
	await fileFeedApiRequest.call(context, 'DELETE', `/storage-links/${encodeSegment(id)}`, {
		itemIndex: i,
		subject: 'share link',
	});
	// The link stays in the list, with the status revoked.
	return { json: { revoked: true, id } };
}

type Handler = (context: IExecuteFunctions, itemIndex: number) => Promise<OperationResult>;

export const operations: Record<string, Record<string, Handler>> = {
	connection: {
		create: connectionCreate,
		get: connectionGet,
		getAll: connectionGetAll,
		update: connectionUpdate,
	},
	file: {
		createFolder: fileCreateFolder,
		delete: fileDelete,
		download: fileDownload,
		getAll: fileGetAll,
		getDownloadLink: fileGetDownloadLink,
		move: fileMove,
		rename: fileRename,
		upload: fileUpload,
	},
	pipelineRun: {
		acknowledge: runAcknowledge,
		get: runGet,
		getAll: runGetAll,
		getRows: runGetRows,
	},
	shareLink: {
		create: linkCreate,
		get: linkGet,
		getAll: linkGetAll,
		revoke: linkRevoke,
	},
};
