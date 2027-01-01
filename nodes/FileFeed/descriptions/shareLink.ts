import type { INodeProperties } from 'n8n-workflow';
import { connectionLocator, limit, returnAll, simplify } from './shared';

const resource = ['shareLink'];

export const shareLinkDescription: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource } },
		options: [
			{
				name: 'Create',
				value: 'create',
				action: 'Create share link',
				description: 'Create a web link to download files from, or upload files to, a connection',
			},
			{
				name: 'Get',
				value: 'get',
				action: 'Get share link',
				description: 'Retrieve a share link',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				action: 'Get many share links',
				description: 'Retrieve a list of share links',
			},
			{
				name: 'Revoke',
				value: 'revoke',
				action: 'Revoke share link',
				description: 'Switch a share link off permanently',
			},
		],
		default: 'getAll',
	},

	// create
	connectionLocator(
		{ show: { resource, operation: ['create'] } },
		'searchSftpConnections',
		'The connection whose files the link opens',
	),
	{
		displayName: 'Link Type',
		name: 'linkType',
		type: 'options',
		required: true,
		default: 'SHARE',
		displayOptions: { show: { resource, operation: ['create'] } },
		options: [
			{
				name: 'Download Link for a File or Folder',
				value: 'SHARE',
				description: 'The visitor downloads one file, or the files of one folder',
			},
			{
				name: 'Download Link for the Whole Connection',
				value: 'SHARE_ALL',
				description: 'The visitor can download every file of the connection',
			},
			{
				name: 'Upload Link',
				value: 'UPLOAD',
				description: 'The visitor uploads files into a folder and sees no file',
			},
		],
	},
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. reports/2026-12.csv',
		description:
			'The file or folder to share. It must exist. An empty path is refused: to share everything, choose the link type for the whole connection.',
		displayOptions: { show: { resource, operation: ['create'], linkType: ['SHARE'] } },
	},
	{
		displayName: 'Folder Path',
		name: 'uploadFolderPath',
		type: 'string',
		required: true,
		default: '/',
		placeholder: 'e.g. inbox',
		description: 'The folder that receives the files. "/" is the root folder.',
		displayOptions: { show: { resource, operation: ['create'], linkType: ['UPLOAD'] } },
	},
	{
		displayName: 'Additional Fields',
		name: 'additionalFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: { show: { resource, operation: ['create'] } },
		options: [
			{
				displayName: 'Expires At',
				name: 'expiresAt',
				type: 'dateTime',
				default: '',
				description:
					'When the link stops working, at most 365 days from now. Empty means 30 days from now.',
			},
			{
				displayName: 'Max File Size (Bytes)',
				name: 'maxFileSizeBytes',
				type: 'number',
				typeOptions: { minValue: 1 },
				default: 1073741824,
				description: 'Largest file an upload link accepts. Not used for a download link.',
			},
			{
				displayName: 'Max Uses',
				name: 'maxUses',
				type: 'number',
				typeOptions: { minValue: 1 },
				default: 1,
				description: 'Number of downloads, or of uploads, after which the link stops working',
			},
			{
				displayName: 'Name',
				name: 'name',
				type: 'string',
				default: '',
				description: 'Label shown in the dashboard and on the page of the link',
			},
			{
				displayName: 'Never Expires',
				name: 'neverExpires',
				type: 'boolean',
				default: false,
				description:
					"Whether the link works until it is revoked. When on, 'Expires At' is not used.",
			},
			{
				displayName: 'Password',
				name: 'password',
				type: 'string',
				typeOptions: { password: true },
				default: '',
				description: 'Password the visitor must type, 8 characters or more',
			},
		],
	},

	// get, revoke
	{
		displayName: 'Share Link ID',
		name: 'shareLinkId',
		type: 'string',
		required: true,
		default: '',
		description: 'ID of the share link, as returned by Create or Get Many',
		displayOptions: { show: { resource, operation: ['get', 'revoke'] } },
	},

	// getAll
	returnAll({ show: { resource, operation: ['getAll'] } }),
	limit({ resource, operation: ['getAll'] }),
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
				description: 'Only links of the connection with this ID',
			},
			{
				displayName: 'Link Type',
				name: 'type',
				type: 'options',
				default: 'SHARE',
				options: [
					{ name: 'Download Link', value: 'SHARE' },
					{ name: 'Upload Link', value: 'UPLOAD' },
				],
			},
			{
				displayName: 'Status',
				name: 'status',
				type: 'options',
				default: 'active',
				options: [
					{ name: 'Active', value: 'active' },
					{ name: 'Exhausted', value: 'exhausted' },
					{ name: 'Expired', value: 'expired' },
					{ name: 'Locked', value: 'locked' },
					{ name: 'Revoked', value: 'revoked' },
				],
			},
		],
	},

	simplify({ show: { resource, operation: ['create', 'get', 'getAll'] } }),
];
