import { randomBytes } from 'crypto';
import type {
	IDataObject,
	IHookFunctions,
	ILoadOptionsFunctions,
	INodeListSearchResult,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { jsonParse, NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';
import { connectionLocator } from './descriptions/shared';
import { isValidSignature } from './shared/signature';
import {
	apiError,
	apiSettings,
	encodeSegment,
	fileFeedApiCall,
	fileFeedApiList,
	fileFeedApiRequest,
	isUsableId,
	toNodeError,
} from './shared/transport';

const FINISHED_STATUSES = ['completed', 'delivered', 'failed'];

/** What FileFeed calls the two events of this node. */
const FILEFEED_EVENTS: Record<string, string> = {
	fileUploaded: 'FILE_UPLOADED',
	pipelineRunFinished: 'PIPELINE_RUN_FINISHED',
};

interface Registration extends IDataObject {
	event?: string;
	connectionId?: string;
	webhookId?: string;
	secret?: string;
}

function watchedConnection(context: IHookFunctions): string {
	if (context.getNodeParameter('event') !== 'fileUploaded') return '';
	if (context.getNodeParameter('watch', 'all') !== 'one') return '';
	const id = String(
		context.getNodeParameter('connectionId', '', { extractValue: true }) ?? '',
	).trim();
	if (!id) {
		throw new NodeOperationError(context.getNode(), "'Connection' is empty", {
			description: "Pick a connection, or set 'Connections to Watch' to all connections.",
		});
	}
	if (!isUsableId(id)) {
		throw new NodeOperationError(context.getNode(), "'Connection' is not an ID", {
			description: 'Pick a connection from the list, or give its ID.',
		});
	}
	return id;
}

function forget(registration: Registration): void {
	delete registration.event;
	delete registration.connectionId;
	delete registration.webhookId;
	delete registration.secret;
}

/** Remove in FileFeed what this node created. Something that is gone already is fine. */
async function unregister(context: IHookFunctions, registration: Registration): Promise<void> {
	if (registration.webhookId) {
		// FileFeed removes the subscription of the webhook with it.
		const path = `/webhooks/${encodeSegment(registration.webhookId)}`;
		let answer = await fileFeedApiCall.call(context, 'DELETE', path);
		if (answer.status === 409) {
			// FileFeed keeps a webhook that somebody has put into a pipeline, so it is
			// switched off. Its address belongs to this node, so nobody else loses a call.
			answer = await fileFeedApiCall.call(context, 'PATCH', path, { body: { isActive: false } });
		}
		const gone = answer.status === 404 || (answer.status >= 200 && answer.status < 300);
		if (!gone) throw apiError(context, answer, { subject: 'webhook' });
	}
	forget(registration);
}

/**
 * A rate limit, a fault of the server and a broken connection can be over a
 * moment later. Another refusal, a wrong key for one, stays what it is.
 */
function mayPassSoon(error: unknown): boolean {
	const status = Number((error as { httpCode?: string | null }).httpCode);
	return status === 429 || !(status >= 400 && status < 500);
}

/** Without the secret no request can be checked, so a webhook without one is not kept. */
function assertSecret(context: IHookFunctions, created: Registration): void {
	if (created.secret) return;
	throw new NodeOperationError(
		context.getNode(),
		'FileFeed did not return the signing secret of the webhook',
		{ description: 'Without it no request can be checked. Activate the workflow again.' },
	);
}

function webhookName(context: IHookFunctions): string {
	const workflow = context.getWorkflow();
	// Cut between characters: FileFeed refuses a text that ends in half an emoji.
	const label = Array.from(String(workflow.name || workflow.id || 'workflow')).slice(0, 70).join('');
	// Webhook names are unique in a workspace. A test listener and the active
	// workflow register at the same time, so each gets its own suffix.
	return `n8n: ${label} (${randomBytes(3).toString('hex')})`;
}

export class FileFeedTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'FileFeed Trigger',
		name: 'fileFeedTrigger',
		icon: { light: 'file:../../icons/filefeed.svg', dark: 'file:../../icons/filefeed.dark.svg' },
		group: ['trigger'],
		version: [1],
		subtitle: '={{$parameter["event"]}}',
		description: 'Start a workflow when a file arrives in FileFeed or a pipeline run finishes',
		defaults: {
			name: 'FileFeed Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'fileFeedApi',
				required: true,
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: 'onReceived',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName: 'Event',
				name: 'event',
				type: 'options',
				noDataExpression: true,
				required: true,
				default: 'fileUploaded',
				options: [
					{
						name: 'File Uploaded',
						value: 'fileUploaded',
						description:
							'A file arrived in the folder of a hosted SFTP connection, outside a pipeline folder',
					},
					{
						name: 'Pipeline Run Finished',
						value: 'pipelineRunFinished',
						description: 'A pipeline finished a file, with or without success',
					},
				],
			},
			{
				displayName: 'Connections to Watch',
				name: 'watch',
				type: 'options',
				required: true,
				default: 'all',
				displayOptions: { show: { event: ['fileUploaded'] } },
				options: [
					{
						name: 'All Connections',
						value: 'all',
						description: 'Every hosted SFTP connection of the workspace, also those made later',
					},
					{ name: 'One Connection', value: 'one' },
				],
			},
			connectionLocator(
				{ show: { event: ['fileUploaded'], watch: ['one'] } },
				'searchSftpConnections',
				'The connection whose uploads start the workflow',
			),
			{
				displayName: 'Statuses',
				name: 'statuses',
				type: 'multiOptions',
				required: true,
				default: ['completed', 'delivered', 'failed'],
				description: 'The workflow starts when a run reaches one of these statuses',
				displayOptions: { show: { event: ['pipelineRunFinished'] } },
				options: [
					{
						name: 'Completed',
						value: 'completed',
						description: 'An inbound file was turned into rows',
					},
					{
						name: 'Delivered',
						value: 'delivered',
						description: 'An outbound file reached its destination',
					},
					{ name: 'Failed', value: 'failed' },
				],
			},
		],
	};

	methods = {
		listSearch: {
			async searchSftpConnections(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				const connections = await fileFeedApiList.call(this, '/connections');
				const needle = (filter ?? '').trim().toLowerCase();
				const results = connections
					.filter((connection) => connection.type === 'SFTP')
					.filter(
						(connection) =>
							!needle ||
							String(connection.name ?? '')
								.toLowerCase()
								.includes(needle),
					)
					.map((connection) => ({
						name: String(connection.name ?? connection.id),
						value: String(connection.id),
					}))
					.sort((a, b) => a.name.localeCompare(b.name));
				return { results };
			},
		},
	};

	webhookMethods = {
		default: {
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const registration = this.getWorkflowStaticData('node') as Registration;
				if (!registration.webhookId) return false;

				const answer = await fileFeedApiCall.call(
					this,
					'GET',
					`/webhooks/${encodeSegment(registration.webhookId)}`,
				);
				if (answer.status === 404) {
					forget(registration);
					return false;
				}
				if (answer.status < 200 || answer.status >= 300) {
					throw apiError(this, answer, { subject: 'webhook' });
				}

				const current =
					answer.body.url === this.getNodeWebhookUrl('default') &&
					answer.body.isActive !== false &&
					registration.event === this.getNodeParameter('event') &&
					// A webhook of an older version of this node gets other run events.
					(registration.event !== 'pipelineRunFinished' ||
						answer.body.eventType === FILEFEED_EVENTS.pipelineRunFinished) &&
					(registration.connectionId ?? '') === watchedConnection(this);
				// A subscription can be removed in the dashboard while the webhook
				// stays. Without it no file event is sent, so it is looked for too.
				// Only when the rest is current: a fault of the list must not stand
				// in the way of the clean-up below.
				if (current) {
					const subscribed =
						registration.event !== 'fileUploaded' ||
						(await fileFeedApiList.call(this, '/storage-events/subscriptions')).some(
							(subscription) => subscription.webhookId === registration.webhookId,
						);
					if (subscribed) return true;
				}

				// The node was changed since it registered, or a part is gone: start again from nothing.
				await unregister(this, registration);
				return false;
			},

			async create(this: IHookFunctions): Promise<boolean> {
				const registration = this.getWorkflowStaticData('node') as Registration;
				const event = this.getNodeParameter('event') as string;
				const connectionId = watchedConnection(this);
				const created: Registration = { event, connectionId };

				try {
					// One call makes the webhook and its subscription, or nothing.
					const webhook = await fileFeedApiRequest.call(this, 'POST', '/webhooks/subscriptions', {
						body: {
							targetUrl: this.getNodeWebhookUrl('default'),
							events: [FILEFEED_EVENTS[event]],
							name: webhookName(this),
							description:
								'Made by the FileFeed Trigger node of n8n. It is removed when the workflow is switched off.',
							...(connectionId ? { connectionId } : {}),
						},
						subject: 'connection',
					});
					created.webhookId = String(webhook.id);
					created.secret = String(webhook.secret ?? '');
					assertSecret(this, created);
				} catch (error) {
					// Leave nothing half made in FileFeed. What stopped the start, a
					// rate limit for one, can stop the clean-up too, so it is tried
					// once more after a short wait when the wait can help.
					try {
						await unregister(this, created).catch(async (firstError) => {
							if (!mayPassSoon(firstError)) throw firstError;
							await sleep(apiSettings.cleanupRetryDelayMs);
							await unregister(this, created);
						});
					} catch (cleanupError) {
						this.logger.warn('FileFeed Trigger: could not remove a half made webhook', {
							webhookId: created.webhookId,
							message: (cleanupError as Error).message,
						});
					}
					throw toNodeError(this, error);
				}

				forget(registration);
				Object.assign(registration, created);
				return true;
			},

			async delete(this: IHookFunctions): Promise<boolean> {
				const registration = this.getWorkflowStaticData('node') as Registration;
				await unregister(this, registration);
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const request = this.getRequestObject();
		const headers = this.getHeaderData();
		const registration = this.getWorkflowStaticData('node') as Registration;

		if (!request.rawBody && typeof request.readRawBody === 'function') {
			await request.readRawBody();
		}
		const rawBody = Buffer.isBuffer(request.rawBody)
			? request.rawBody
			: Buffer.from(JSON.stringify(request.body ?? {}));

		if (!isValidSignature(rawBody, headers['x-filefeed-signature'], registration.secret)) {
			this.getResponseObject().status(401).json({ message: 'Signature check failed' });
			return { noWebhookResponse: true };
		}

		// The workflow gets what was checked: the same bytes, parsed here.
		const parsed = jsonParse<unknown>(rawBody.toString('utf8'), { fallbackValue: null });
		const body = (
			parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
		) as IDataObject;
		const event = String(body.event ?? '');
		const data = (body.data ?? {}) as IDataObject;
		const ignored: IWebhookResponseData = { webhookResponse: { received: true, started: false } };

		const wanted = this.getNodeParameter('event') as string;
		if (event !== FILEFEED_EVENTS[wanted]) return ignored;
		if (wanted === 'pipelineRunFinished') {
			const statuses = this.getNodeParameter('statuses', FINISHED_STATUSES) as string[];
			if (!statuses.includes(String(data.status ?? ''))) return ignored;
		}

		return {
			workflowData: [
				this.helpers.returnJsonArray([
					{
						event,
						deliveryId: String(headers['x-filefeed-delivery-id'] ?? ''),
						sentAt: body.timestamp ?? null,
						...data,
					},
				]),
			],
		};
	}
}
