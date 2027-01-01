import type { INodeProperties } from 'n8n-workflow';
import { limit, returnAll, simplify } from './shared';

const resource = ['pipelineRun'];

export const pipelineRunDescription: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource } },
		options: [
			{
				name: 'Acknowledge',
				value: 'acknowledge',
				action: 'Acknowledge pipeline run',
				description: 'Mark a finished pipeline run as handled by your side',
			},
			{
				name: 'Get',
				value: 'get',
				action: 'Get pipeline run',
				description: 'Retrieve a pipeline run',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				action: 'Get many pipeline runs',
				description: 'Retrieve a list of pipeline runs',
			},
			{
				name: 'Get Rows',
				value: 'getRows',
				action: 'Get rows of pipeline run',
				description: 'List the rows that a pipeline run made from its file',
			},
		],
		default: 'getAll',
	},

	{
		displayName: 'Pipeline Run ID',
		name: 'pipelineRunId',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. f6274972-936a-4552-87aa-e5ec0c4081e2',
		description: 'ID of the pipeline run. The FileFeed Trigger gives it as "ID".',
		displayOptions: { show: { resource, operation: ['acknowledge', 'get', 'getRows'] } },
	},

	returnAll({ show: { resource, operation: ['getAll', 'getRows'] } }),
	limit({ resource, operation: ['getAll', 'getRows'] }),

	{
		displayName: 'Filters',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: { show: { resource, operation: ['getAll'] } },
		options: [
			{
				displayName: 'Connection ID',
				name: 'connectionId',
				type: 'string',
				default: '',
				description: 'Only runs of the connection with this ID',
			},
			{
				displayName: 'Connection Name Contains',
				name: 'connectionName',
				type: 'string',
				default: '',
				description: 'Only runs of connections whose name contains this text',
			},
			{
				displayName: 'Pipeline ID',
				name: 'pipelineId',
				type: 'string',
				default: '',
				description: 'Only runs of the pipeline with this ID',
			},
			{
				displayName: 'Pipeline Name Contains',
				name: 'pipelineName',
				type: 'string',
				default: '',
				description: 'Only runs of pipelines whose name contains this text',
			},
			{
				displayName: 'Status',
				name: 'status',
				type: 'options',
				default: 'completed',
				description: 'Only runs with this status',
				options: [
					{ name: 'Acknowledged', value: 'acknowledged' },
					{ name: 'Completed', value: 'completed' },
					{ name: 'Delivered', value: 'delivered' },
					{ name: 'Failed', value: 'failed' },
					{ name: 'Pending', value: 'pending' },
					{ name: 'Processing', value: 'processing' },
				],
			},
		],
	},

	simplify({ show: { resource, operation: ['acknowledge', 'get', 'getAll'] } }),
];
