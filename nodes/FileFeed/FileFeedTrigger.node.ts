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

interface Registration extends IDataObject {
	event?: string;
	connectionId?: string;
	webhookId?: string;
	subscriptionId?: string;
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
	delete registration.subscriptionId;
	delete registration.secret;
}

/** Remove in FileFeed what this node created. Something that is gone already is fine. */
async function unregister(context: IHookFunctions, registration: Registration): Promise<void> {
	const targets: Array<[string | undefined, string, string]> = [
		[registration.subscriptionId, '/storage-events/subscriptions/', 'subscription'],
		[registration.webhookId, '/webhooks/', 'webhook'],
	];
	for (const [id, route, subject] of targets) {
		if (!id) continue;
		const answer = await fileFeedApiCall.call(context, 'DELETE', `${route}${encodeSegment(id)}`);
		const gone = answer.status === 404 || (answer.status >= 200 && answer.status < 300);
		if (!gone) throw apiError(context, answer, { subject });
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
	const label = String(workflow.name || workflow.id || 'workflow').slice(0, 70);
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
					(registration.connectionId ?? '') === watchedConnection(this);
				// A subscription can be removed in the dashboard while the webhook
				// stays. Without it no file event is sent, so it is looked for too.
				// Only when the rest is current: a fault of the list must not stand
				// in the way of the clean-up below.
				if (current) {
					const subscribed =
						registration.event !== 'fileUploaded' ||
						(await fileFeedApiList.call(this, '/storage-events/subscriptions')).some(
							(subscription) => subscription.id === registration.subscriptionId,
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
				const url = this.getNodeWebhookUrl('default');
				const name = webhookName(this);
				const description =
					'Made by the FileFeed Trigger node of n8n. It is removed when the workflow is switched off.';
				const created: Registration = { event };

				try {
					if (event === 'fileUploaded') {
						const connectionId = watchedConnection(this);
						const webhook = await fileFeedApiRequest.call(this, 'POST', '/webhooks', {
							body: { name, description, url },
							subject: 'webhook',
						});
						created.webhookId = String(webhook.id);
						created.secret = String(webhook.secret ?? '');
						assertSecret(this, created);
						const subscription = await fileFeedApiRequest.call(
							this,
							'POST',
							'/storage-events/subscriptions',
							{
								body: { webhookId: created.webhookId, ...(connectionId ? { connectionId } : {}) },
								subject: 'connection',
							},
						);
						created.subscriptionId = String(subscription.id);
						created.connectionId = connectionId;
					} else {
						// The only route that sends every pipeline run of a workspace to one
						// address carries the name of another product. It answers without
						// the secret, so the secret is read in a second call.
						const webhook = await fileFeedApiRequest.call(
							this,
							'POST',
							'/webhooks/zapier/pipeline-run-events/subscribe',
							{ body: { targetUrl: url }, subject: 'webhook' },
						);
						created.webhookId = String(webhook.id);
						const path = `/webhooks/${encodeSegment(created.webhookId)}`;
						const secret = await fileFeedApiRequest.call(this, 'GET', `${path}/secret`, {
							subject: 'webhook',
						});
						created.secret = String(secret.secret ?? '');
						assertSecret(this, created);
						await fileFeedApiRequest.call(this, 'PATCH', path, {
							body: { name, description, headers: {} },
							subject: 'webhook',
						});
					}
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

		if (this.getNodeParameter('event') === 'fileUploaded') {
			if (event !== 'FILE_UPLOADED') return ignored;
		} else {
			if (event !== 'PIPELINE_RUN_EVENT') return ignored;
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
