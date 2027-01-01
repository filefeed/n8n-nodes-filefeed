import type { IDataObject, IExecuteFunctions, JsonObject } from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';
import {
	apiError,
	fileFeedApiCall,
	fileFeedApiRequest,
	getBaseUrl,
	toNodeError,
} from './transport';

/** Tests shorten the wait between two attempts. */
export const transferSettings = {
	attempts: 3,
	retryDelayMs: 1000,
	putTimeoutMs: 15 * 60_000,
};

type BinarySource = Parameters<IExecuteFunctions['helpers']['prepareBinaryData']>[0];

interface UploadTicket extends IDataObject {
	mode?: string;
	path?: string;
	url?: string;
	headers?: IDataObject;
	uploadId?: string;
	partSize?: number;
	parts?: Array<{ partNumber: number; url: string }>;
}

/** "a//b/" and "/a/b" both mean "a/b". The root is the empty string. */
export function normalizePath(
	context: IExecuteFunctions,
	raw: unknown,
	displayName: string,
	itemIndex: number,
	options: { allowRoot?: boolean } = {},
): string {
	const segments = String(raw ?? '')
		.split('/')
		.map((segment) => segment.trim())
		.filter((segment) => segment !== '');
	if (segments.includes('..') || segments.includes('.')) {
		throw new NodeOperationError(
			context.getNode(),
			`'${displayName}' must not contain "." or ".."`,
			{
				itemIndex,
				description:
					'Write the path from the root folder of the connection, for example "inbox/2026/report.csv".',
			},
		);
	}
	const path = segments.join('/');
	if (!path && !options.allowRoot) {
		throw new NodeOperationError(context.getNode(), `'${displayName}' is empty`, {
			itemIndex,
			description:
				'Write the path from the root folder of the connection, for example "inbox/report.csv".',
		});
	}
	return path;
}

export function assertFileName(
	context: IExecuteFunctions,
	raw: unknown,
	displayName: string,
	itemIndex: number,
): string {
	const name = String(raw ?? '').trim();
	if (!name || name === '.' || name === '..' || /[/\\]/.test(name)) {
		throw new NodeOperationError(
			context.getNode(),
			`'${displayName}' must be a name without "/" or "\\"`,
			{ itemIndex, description: 'Give the name only, for example "report.csv".' },
		);
	}
	return name;
}

/**
 * The API that is live today replaces a file of the same name without a word.
 * A newer version refuses with 409 by itself. The node looks first, so that
 * "Overwrite: off" means the same on both.
 */
async function assertNameFree(
	context: IExecuteFunctions,
	connectionId: string,
	path: string,
	itemIndex: number,
): Promise<void> {
	const answer = await fileFeedApiCall.call(context, 'GET', '/documents/metadata', {
		qs: { connectionId, path },
		itemIndex,
	});
	if (answer.status >= 200 && answer.status < 300) {
		throw apiError(
			context,
			{ status: 409, body: { code: 'DESTINATION_EXISTS', kind: 'file', path } },
			{ itemIndex },
		);
	}
	if (answer.status === 404 && /file not found/i.test(String(answer.body.message ?? ''))) return;
	throw apiError(context, answer, { itemIndex, subject: 'connection' });
}

/**
 * POST to a route that takes "overwrite" (upload ticket, move, rename).
 * An API version that does not know the field refuses it with 400 and
 * replaces anyway, so the call is sent again without it.
 */
export async function postWithOverwrite(
	context: IExecuteFunctions,
	route: string,
	payload: IDataObject,
	overwrite: boolean,
	destination: string,
	itemIndex: number,
	subject: string,
): Promise<IDataObject> {
	const connectionId = String(payload.connectionId);
	const input = { itemIndex, subject, destination };
	if (!overwrite) {
		await assertNameFree(context, connectionId, destination, itemIndex);
		return await fileFeedApiRequest.call(context, 'POST', route, { ...input, body: payload });
	}
	const answer = await fileFeedApiCall.call(context, 'POST', route, {
		...input,
		body: { ...payload, overwrite: true },
	});
	if (answer.status >= 200 && answer.status < 300) return answer.body;
	const message = ([] as unknown[]).concat(answer.body.message ?? []).join(' ');
	if (answer.status === 400 && /overwrite should not exist/i.test(message)) {
		return await fileFeedApiRequest.call(context, 'POST', route, { ...input, body: payload });
	}
	throw apiError(context, answer, input);
}

function storageError(
	context: IExecuteFunctions,
	message: string,
	problem: string,
	itemIndex: number,
): NodeApiError {
	// The signed address is a secret for an hour: it is never put in a message.
	return new NodeApiError(context.getNode(), { message: problem } as JsonObject, {
		message,
		description: `${problem}. Run the node again.`,
		itemIndex,
	});
}

function assertStorageUrl(
	context: IExecuteFunctions,
	raw: unknown,
	allowHttp: boolean,
	itemIndex: number,
): string {
	let url: URL | undefined;
	try {
		url = new URL(String(raw));
	} catch {
		url = undefined;
	}
	const loopback = url ? ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) : false;
	if (!url || (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:' && loopback))) {
		throw new NodeOperationError(
			context.getNode(),
			'FileFeed sent a storage address that is not https',
			{
				itemIndex,
				description: 'Nothing was sent. Write to FileFeed support.',
			},
		);
	}
	return url.toString();
}

/** PUT bytes to a signed storage address. Returns the ETag that storage answers. */
async function putBytes(
	context: IExecuteFunctions,
	url: string,
	headers: IDataObject,
	bytes: Buffer,
	label: string,
	itemIndex: number,
): Promise<string | undefined> {
	let problem = 'No answer from storage';
	for (let attempt = 1; attempt <= transferSettings.attempts; attempt++) {
		try {
			const response = await context.helpers.httpRequest({
				method: 'PUT',
				url,
				headers: { ...headers, 'Content-Length': bytes.length },
				body: bytes,
				json: false,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
				timeout: transferSettings.putTimeoutMs,
			});
			const status = Number(response.statusCode);
			if (status >= 200 && status < 300) {
				const etag = (response.headers ?? {}).etag;
				return typeof etag === 'string' ? etag : undefined;
			}
			problem = `Storage answered HTTP ${status}`;
			if (status < 500 && status !== 429) break;
		} catch (error) {
			problem = `Storage could not be reached (${(error as { code?: string }).code ?? 'network'})`;
		}
		if (attempt < transferSettings.attempts) await sleep(transferSettings.retryDelayMs * attempt);
	}
	throw storageError(context, `Could not send ${label} to storage`, problem, itemIndex);
}

/** Cut a file into parts of one size, from memory or from n8n's binary store. */
async function* readParts(
	context: IExecuteFunctions,
	itemIndex: number,
	binaryPropertyName: string,
	binaryId: string | undefined,
	partSize: number,
): AsyncGenerator<Buffer> {
	if (!binaryId) {
		const all = await context.helpers.getBinaryDataBuffer(itemIndex, binaryPropertyName);
		// An empty file is one empty part: an upload in parts cannot have none.
		if (all.length === 0) yield all;
		for (let start = 0; start < all.length; start += partSize) {
			yield all.subarray(start, start + partSize);
		}
		return;
	}
	// A file in the binary store is read as a stream, so one part is in memory at a time.
	const stream = await context.helpers.getBinaryStream(binaryId, partSize);
	let pending: Buffer[] = [];
	let pendingSize = 0;
	let yielded = 0;
	for await (const chunk of stream) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
		pending.push(buffer);
		pendingSize += buffer.length;
		while (pendingSize >= partSize) {
			const joined = Buffer.concat(pending, pendingSize);
			yield joined.subarray(0, partSize);
			yielded += 1;
			const rest = joined.subarray(partSize);
			pending = rest.length > 0 ? [rest] : [];
			pendingSize = rest.length;
		}
	}
	if (pendingSize > 0 || yielded === 0) yield Buffer.concat(pending, pendingSize);
}

export async function uploadFile(
	context: IExecuteFunctions,
	itemIndex: number,
	input: {
		connectionId: string;
		folder: string;
		binaryPropertyName: string;
		fileName?: string;
		overwrite: boolean;
	},
): Promise<IDataObject> {
	const binary = context.helpers.assertBinaryData(itemIndex, input.binaryPropertyName);
	const filename = assertFileName(
		context,
		input.fileName || binary.fileName,
		'File Name',
		itemIndex,
	);
	const size = binary.id
		? Number((await context.helpers.getBinaryMetadata(binary.id)).fileSize)
		: (await context.helpers.getBinaryDataBuffer(itemIndex, input.binaryPropertyName)).length;
	const remotePath = input.folder ? `${input.folder}/${filename}` : filename;
	const allowHttp = (await getBaseUrl(context)).protocol === 'http:';

	const ticket = (await postWithOverwrite(
		context,
		'/documents/upload-url',
		{
			connectionId: input.connectionId,
			...(input.folder ? { path: input.folder } : {}),
			filename,
			size,
			...(binary.mimeType ? { contentType: binary.mimeType } : {}),
		},
		input.overwrite,
		remotePath,
		itemIndex,
		'connection',
	)) as UploadTicket;
	const path = ticket.path || remotePath;

	if (ticket.mode === 'single') {
		const url = assertStorageUrl(context, ticket.url, allowHttp, itemIndex);
		const bytes = await context.helpers.getBinaryDataBuffer(itemIndex, input.binaryPropertyName);
		await putBytes(context, url, ticket.headers ?? {}, bytes, filename, itemIndex);
		return { connectionId: input.connectionId, path, filename, size, parts: 1 };
	}

	const partSize = Number(ticket.partSize);
	const parts = Array.isArray(ticket.parts) ? ticket.parts : [];
	if (ticket.mode !== 'multipart' || !ticket.uploadId || !(partSize > 0) || parts.length === 0) {
		throw new NodeOperationError(
			context.getNode(),
			'FileFeed sent an upload ticket that this version of the node does not know',
			{ itemIndex, description: 'Update the FileFeed node to its latest version.' },
		);
	}

	const uploadId = ticket.uploadId;
	try {
		const urls = new Map(parts.map((part) => [Number(part.partNumber), part.url]));
		const done: Array<{ partNumber: number; etag: string }> = [];
		let partNumber = 0;
		let sent = 0;
		for await (const chunk of readParts(
			context,
			itemIndex,
			input.binaryPropertyName,
			binary.id,
			partSize,
		)) {
			partNumber += 1;
			const label = `${filename} (part ${partNumber} of ${parts.length})`;
			if (!urls.has(partNumber)) {
				throw new NodeOperationError(
					context.getNode(),
					'The file is larger than the size n8n reported for it',
					{ itemIndex, description: 'Nothing was stored. Run the node again.' },
				);
			}
			const url = assertStorageUrl(context, urls.get(partNumber), allowHttp, itemIndex);
			const etag = await putBytes(context, url, {}, chunk, label, itemIndex);
			if (!etag) {
				throw storageError(
					context,
					`Could not send ${label} to storage`,
					'Storage gave no ETag',
					itemIndex,
				);
			}
			done.push({ partNumber, etag });
			sent += chunk.length;
		}
		if (sent !== size || done.length !== parts.length) {
			throw new NodeOperationError(context.getNode(), 'The file changed while it was being sent', {
				itemIndex,
				description: 'Nothing was stored. Run the node again.',
			});
		}
		const completed = await fileFeedApiRequest.call(context, 'POST', '/documents/upload-complete', {
			itemIndex,
			subject: 'upload',
			body: { connectionId: input.connectionId, path, uploadId, parts: done },
		});
		return {
			connectionId: input.connectionId,
			path: (completed.path as string) || path,
			filename,
			size,
			parts: done.length,
		};
	} catch (error) {
		// Parts of an upload that is not completed stay in storage until it is aborted.
		try {
			await fileFeedApiCall.call(context, 'POST', '/documents/upload-abort', {
				itemIndex,
				body: { connectionId: input.connectionId, path, uploadId },
			});
		} catch (abortError) {
			context.logger.warn('FileFeed: the unfinished upload could not be aborted', {
				message: (abortError as Error).message,
			});
		}
		throw toNodeError(context, error, itemIndex);
	}
}

export async function getDownloadLink(
	context: IExecuteFunctions,
	itemIndex: number,
	connectionId: string,
	path: string,
): Promise<IDataObject> {
	return await fileFeedApiRequest.call(context, 'GET', '/documents/download', {
		qs: { connectionId, path },
		itemIndex,
		subject: 'file',
	});
}

/** Read a file through its signed address, as a stream that n8n stores as binary data. */
export async function readFileBytes(
	context: IExecuteFunctions,
	itemIndex: number,
	link: IDataObject,
): Promise<BinarySource> {
	const allowHttp = (await getBaseUrl(context)).protocol === 'http:';
	const url = assertStorageUrl(context, link.url, allowHttp, itemIndex);
	return await fetchBytes(context, url, itemIndex);
}

async function fetchBytes(
	context: IExecuteFunctions,
	url: string,
	itemIndex: number,
): Promise<BinarySource> {
	let response: { statusCode: number; body: unknown };
	try {
		response = await context.helpers.httpRequest({
			method: 'GET',
			url,
			encoding: 'stream',
			json: false,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			timeout: transferSettings.putTimeoutMs,
		});
	} catch (error) {
		throw storageError(
			context,
			'Could not read the file from storage',
			`Storage could not be reached (${(error as { code?: string }).code ?? 'network'})`,
			itemIndex,
		);
	}
	const status = Number(response.statusCode);
	if (status < 200 || status >= 300) {
		const body = response.body as { destroy?: () => void } | undefined;
		if (body && typeof body.destroy === 'function') body.destroy();
		throw storageError(
			context,
			'Could not read the file from storage',
			`Storage answered HTTP ${status}`,
			itemIndex,
		);
	}
	return response.body as BinarySource;
}
