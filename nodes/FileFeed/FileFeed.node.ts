import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodeListSearchResult,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import { connectionDescription } from './descriptions/connection';
import { fileDescription } from './descriptions/file';
import { pipelineRunDescription } from './descriptions/pipelineRun';
import { shareLinkDescription } from './descriptions/shareLink';
import { operations } from './shared/operations';
import { fileFeedApiList, toNodeError } from './shared/transport';

async function listConnections(
	context: ILoadOptionsFunctions,
	filter: string | undefined,
	sftpOnly: boolean,
): Promise<INodeListSearchResult> {
	const connections = await fileFeedApiList.call(context, '/connections');
	const needle = (filter ?? '').trim().toLowerCase();
	const results = connections
		.filter((connection) => !sftpOnly || connection.type === 'SFTP')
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
}

export class FileFeed implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'FileFeed',
		name: 'fileFeed',
		icon: { light: 'file:../../icons/filefeed.svg', dark: 'file:../../icons/filefeed.dark.svg' },
		group: ['transform'],
		version: [1],
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Work with hosted SFTP connections, files, share links and pipeline runs in FileFeed',
		defaults: {
			name: 'FileFeed',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'fileFeedApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Connection',
						value: 'connection',
						description: 'One SFTP login or one email inbox, with a private folder',
					},
					{
						name: 'File',
						value: 'file',
						description: 'A file or a folder in the storage of a connection',
					},
					{
						name: 'Pipeline Run',
						value: 'pipelineRun',
						description: 'One file that a pipeline turned into rows',
					},
					{
						name: 'Share Link',
						value: 'shareLink',
						description: 'A web link to download files from, or upload files to, a connection',
					},
				],
				default: 'file',
			},
			...connectionDescription,
			...fileDescription,
			...pipelineRunDescription,
			...shareLinkDescription,
		],
	};

	methods = {
		listSearch: {
			async searchConnections(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				return await listConnections(this, filter, false);
			},
			async searchSftpConnections(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				return await listConnections(this, filter, true);
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				const handler = operations[resource]?.[operation];
				if (!handler) {
					throw new NodeOperationError(
						this.getNode(),
						`The operation "${operation}" is not known for the resource "${resource}"`,
						{ itemIndex: i },
					);
				}

				const result = await handler(this, i);
				const rows = Array.isArray(result.json) ? result.json : [result.json];
				for (const json of rows) {
					returnData.push({
						json,
						...(result.binary ? { binary: result.binary } : {}),
						pairedItem: { item: i },
					});
				}
			} catch (error) {
				if (this.continueOnFail()) {
					const failure: IDataObject = { error: (error as Error).message };
					const description = (error as { description?: string }).description;
					if (description) failure.description = description;
					returnData.push({ json: failure, pairedItem: { item: i } });
					continue;
				}
				throw toNodeError(this, error, i);
			}
		}

		return [returnData];
	}
}
