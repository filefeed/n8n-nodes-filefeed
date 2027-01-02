import type {
	IDataObject,
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IWebhookFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';

export const CREDENTIAL_NAME = 'fileFeedApi';
// No version in it: a release would have to change it by hand, and would forget.
const USER_AGENT = 'n8n-nodes-filefeed';
const API_TIMEOUT_MS = 60_000;

/**
 * How long a clean-up waits before its second attempt. The API counts
 * requests per second, so a shorter wait meets the same full second. An
 * object, so that a test can shorten the wait.
 */
export const apiSettings = { cleanupRetryDelayMs: 1500 };

export type FileFeedContext =
	| IExecuteFunctions
	| IHookFunctions
	| ILoadOptionsFunctions
	| IWebhookFunctions;

export interface ApiAnswer {
	status: number;
	body: IDataObject;
}

interface RequestInput {
	qs?: IDataObject;
	body?: IDataObject;
	itemIndex?: number;
	/** What a 404 means for this call, for example "connection". */
	subject?: string;
	/** Path that a 409 DESTINATION_EXISTS is about, when the answer does not name it. */
	destination?: string;
}

function isLoopback(hostname: string): boolean {
	return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

/**
 * The API key goes to this address, so it must be https. Plain http is
 * accepted for the local machine only, for tests against a stand-in.
 */
export function parseBaseUrl(context: FileFeedContext, raw: unknown): URL {
	let url: URL;
	try {
		url = new URL(String(raw ?? '').trim());
	} catch {
		throw new NodeOperationError(
			context.getNode(),
			"The 'Base URL' of the credential is not a URL",
			{
				description: 'Use https://api.sftpsync.io unless FileFeed gave you another address.',
			},
		);
	}
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
		throw new NodeOperationError(
			context.getNode(),
			"The 'Base URL' of the credential must start with https://",
			{ description: 'The API key is sent to this address, so it has to be encrypted.' },
		);
	}
	return url;
}

export async function getBaseUrl(context: FileFeedContext): Promise<URL> {
	const credentials = await context.getCredentials(CREDENTIAL_NAME);
	return parseBaseUrl(context, credentials.baseUrl);
}

function readMessage(body: IDataObject): string {
	const message = body.message;
	if (Array.isArray(message)) return message.join('; ');
	return typeof message === 'string' ? message : '';
}

function sentence(text: string): string {
	const trimmed = text.trim().replace(/[.\s]+$/, '');
	return trimmed ? `${trimmed}.` : '';
}

/** Turn an answer of the API into a message a user can act on. */
export function describeFailure(
	status: number,
	body: IDataObject,
	input: RequestInput = {},
): { message: string; description: string } {
	const apiMessage = readMessage(body);
	const subject = input.subject ?? 'item';

	if (body.code === 'DESTINATION_EXISTS') {
		const path = typeof body.path === 'string' && body.path ? body.path : input.destination;
		const kind = body.kind === 'folder' ? 'folder' : 'file';
		return {
			message: path
				? `A ${kind} named "${path}" already exists`
				: `A ${kind} with this name already exists`,
			description:
				"Turn on 'Overwrite' in the options of this node to replace it, or choose another name.",
		};
	}
	if (body.code === 'PLAN_LIMIT_REACHED') {
		return {
			message: 'The plan limit of this FileFeed workspace is reached',
			description:
				`${sentence(apiMessage)} Upgrade the plan in the FileFeed dashboard, or remove what you no longer need.`.trim(),
		};
	}
	if (status === 401) {
		return {
			message: 'FileFeed did not accept the API key',
			description:
				"Check the 'API Key' of the FileFeed credential. In the FileFeed dashboard, open My Account, Security Settings to read the key.",
		};
	}
	if (status === 403) {
		return {
			message: 'This API key is not allowed to do this',
			description:
				`${sentence(apiMessage)} Use the key of a user who may manage this workspace.`.trim(),
		};
	}
	if (status === 404) {
		// A feature that is off has a code, or answers like a route that does not exist.
		if (body.code === 'FEATURE_OFF' || /^Cannot [A-Z]+ \//.test(apiMessage)) {
			return {
				message: 'This feature is not turned on for the FileFeed workspace',
				description:
					'FileFeed answers "not found" for a feature that is off. Ask FileFeed to turn it on.',
			};
		}
		if (/not eligible for acknowledgement/i.test(apiMessage)) {
			return {
				message: 'The pipeline run cannot be acknowledged',
				description:
					"Only a run with the status completed or delivered can be acknowledged. Check the 'Pipeline Run ID' and the status of the run.",
			};
		}
		return {
			message: `The ${subject} was not found`,
			description:
				`${sentence(apiMessage)} Check that it exists in the workspace of this API key.`.trim(),
		};
	}
	if (status === 409 && /is a pipeline folder/i.test(apiMessage)) {
		return {
			message: 'This folder belongs to a pipeline and is protected',
			description: `${sentence(apiMessage.replace(/\s*Re-try with force=true[^.]*\.?/i, ''))} This node cannot change a pipeline folder. Use another folder, or make the change in the FileFeed dashboard.`,
		};
	}
	if (status === 409) {
		return {
			message: apiMessage || `The ${subject} is in conflict with an existing one`,
			description: 'Choose another name, or change the existing one first.',
		};
	}
	if (status === 429) {
		return {
			message: 'FileFeed is receiving too many requests',
			description: 'Wait a moment and run the node again.',
		};
	}
	if (status >= 500) {
		return {
			message: `FileFeed could not handle the request (HTTP ${status})`,
			description:
				`${sentence(apiMessage)} Run the node again in a moment. If it keeps happening, write to FileFeed support.`.trim(),
		};
	}
	// The first text comes from the check of the field (localhost, a private
	// address), the second from the look-up of the host name.
	if (
		/pointing to a public address/i.test(apiMessage) ||
		/webhook url is not allowed/i.test(apiMessage)
	) {
		return {
			message: 'FileFeed cannot call the webhook address of this n8n instance',
			description: `${sentence(apiMessage)} FileFeed must reach n8n from the internet. Set the public address of n8n (WEBHOOK_URL), or use a tunnel while you test.`,
		};
	}
	return {
		message: apiMessage || `FileFeed answered HTTP ${status}`,
		description: 'Check the values of this node.',
	};
}

export function apiError(
	context: FileFeedContext,
	answer: ApiAnswer,
	input: RequestInput = {},
): NodeApiError {
	const { message, description } = describeFailure(answer.status, answer.body, input);
	return new NodeApiError(context.getNode(), answer.body as JsonObject, {
		message,
		description,
		httpCode: String(answer.status),
		...(input.itemIndex !== undefined ? { itemIndex: input.itemIndex } : {}),
	});
}

function toBody(raw: unknown): IDataObject {
	if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw)) return raw as IDataObject;
	if (typeof raw === 'string' && raw.trim()) {
		try {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === 'object') return parsed as IDataObject;
		} catch {
			return { message: raw.slice(0, 200) };
		}
	}
	return {};
}

/**
 * One call to the FileFeed API. It never throws for an HTTP status: the
 * caller decides what a 404 or a 400 means.
 */
export async function fileFeedApiCall(
	this: FileFeedContext,
	method: IHttpRequestMethods,
	path: string,
	input: RequestInput = {},
): Promise<ApiAnswer> {
	const baseUrl = await getBaseUrl(this);
	const options: IHttpRequestOptions = {
		method,
		url: `${baseUrl.toString().replace(/\/+$/, '')}${path}`,
		headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
		json: true,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		// Redirects are switched off by the credential, which adds the key:
		// the key goes to the address of the credential and nowhere else.
		timeout: API_TIMEOUT_MS,
	};
	if (input.qs && Object.keys(input.qs).length > 0) options.qs = input.qs;
	if (input.body !== undefined) options.body = input.body;

	let response: { statusCode: number; body: unknown };
	try {
		response = await this.helpers.httpRequestWithAuthentication.call(
			this,
			CREDENTIAL_NAME,
			options,
		);
	} catch (error) {
		throw new NodeApiError(this.getNode(), error as JsonObject, {
			message: 'Could not reach FileFeed',
			description: `Check the 'Base URL' of the FileFeed credential (${baseUrl.origin}) and the network of this n8n instance.`,
			...(input.itemIndex !== undefined ? { itemIndex: input.itemIndex } : {}),
		});
	}
	return { status: Number(response.statusCode), body: toBody(response.body) };
}

/** One call to the FileFeed API that must succeed. */
export async function fileFeedApiRequest(
	this: FileFeedContext,
	method: IHttpRequestMethods,
	path: string,
	input: RequestInput = {},
): Promise<IDataObject> {
	const answer = await fileFeedApiCall.call(this, method, path, input);
	if (answer.status < 200 || answer.status >= 300) throw apiError(this, answer, input);
	return answer.body;
}

/** Same, for a route that answers with a list. */
export async function fileFeedApiList(
	this: FileFeedContext,
	path: string,
	input: RequestInput = {},
): Promise<IDataObject[]> {
	const body = (await fileFeedApiRequest.call(this, 'GET', path, input)) as unknown;
	return Array.isArray(body) ? (body as IDataObject[]) : [];
}

export function encodeSegment(value: string): string {
	return encodeURIComponent(value);
}

/**
 * An ID becomes one segment of a path. "." and ".." survive the encoding and
 * would point the request at another route, so they are refused here.
 */
export function isUsableId(id: string): boolean {
	return id !== '' && id !== '.' && id !== '..';
}

/** An error of this node as it is, anything else wrapped so that n8n can show it. */
export function toNodeError(
	context: FileFeedContext,
	error: unknown,
	itemIndex?: number,
): NodeApiError | NodeOperationError {
	if (error instanceof NodeApiError || error instanceof NodeOperationError) return error;
	return new NodeOperationError(
		context.getNode(),
		error as Error,
		itemIndex !== undefined ? { itemIndex } : {},
	);
}
