import type { INodeProperties } from 'n8n-workflow';
import { connectionLocator, limit, returnAll } from './shared';

const resource = ['file'];

const overwrite: INodeProperties = {
	displayName: 'Overwrite',
	name: 'overwrite',
	type: 'boolean',
	default: false,
	description:
		'Whether to replace a file that already has this name. When off, the node stops instead.',
};

export const fileDescription: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource } },
		options: [
			{
				name: 'Create Folder',
				value: 'createFolder',
				action: 'Create folder',
				description: 'Create a new folder in a connection',
			},
			{
				name: 'Delete',
				value: 'delete',
				action: 'Delete file',
				description: 'Delete a file permanently',
			},
			{
				name: 'Download',
				value: 'download',
				action: 'Download file',
				description: 'Read a file into n8n as binary data',
			},
			{
				name: 'Get Download Link',
				value: 'getDownloadLink',
				action: 'Get download link of file',
				description: 'Get a link that downloads a file and works for a short time',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				action: 'Get many files',
				description: 'List the files and folders in a folder of a connection',
			},
			{
				name: 'Move',
				value: 'move',
				action: 'Move file or folder',
				description: 'Move a file or a folder to another path in the same connection',
			},
			{
				name: 'Rename',
				value: 'rename',
				action: 'Rename file or folder',
				description: 'Give a file or a folder a new name in the same folder',
			},
			{
				name: 'Upload',
				value: 'upload',
				action: 'Upload file',
				description: 'Store binary data of n8n as a file in a connection',
			},
		],
		default: 'getAll',
	},

	connectionLocator(
		{ show: { resource } },
		'searchConnections',
		'The connection that holds the files',
	),

	// getAll, upload, createFolder
	{
		displayName: 'Folder Path',
		name: 'folderPath',
		type: 'string',
		required: true,
		default: '/',
		placeholder: 'e.g. inbox/2026',
		description: 'Folder inside the connection. "/" is the root folder.',
		displayOptions: { show: { resource, operation: ['getAll', 'upload'] } },
	},
	{
		displayName: 'Folder Path',
		name: 'newFolderPath',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. archive/2026',
		description: 'Path of the folder to create, from the root folder of the connection',
		displayOptions: { show: { resource, operation: ['createFolder'] } },
	},

	// download, getDownloadLink, delete
	{
		displayName: 'File Path',
		name: 'filePath',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. inbox/report.csv',
		description: 'Path of the file, from the root folder of the connection',
		displayOptions: { show: { resource, operation: ['download', 'getDownloadLink', 'delete'] } },
	},
	{
		displayName: 'Put Output File in Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		hint: 'The name of the output binary field to put the file in',
		displayOptions: { show: { resource, operation: ['download'] } },
	},

	// upload
	{
		displayName: 'Input Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		hint: 'The name of the input binary field that holds the file to upload',
		displayOptions: { show: { resource, operation: ['upload'] } },
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource, operation: ['upload'] } },
		options: [
			{
				displayName: 'File Name',
				name: 'fileName',
				type: 'string',
				default: '',
				placeholder: 'e.g. report.csv',
				description: 'Name to store the file under. Empty means the name of the binary data.',
			},
			overwrite,
		],
	},

	// move
	{
		displayName: 'Path',
		name: 'fromPath',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. inbox/report.csv',
		description: 'Path of the file or folder to move',
		displayOptions: { show: { resource, operation: ['move'] } },
	},
	{
		displayName: 'New Path',
		name: 'toPath',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. archive/report.csv',
		description: 'Full path after the move, with the name of the file or folder',
		displayOptions: { show: { resource, operation: ['move'] } },
	},

	// rename
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. inbox/report.csv',
		description: 'Path of the file or folder to rename',
		displayOptions: { show: { resource, operation: ['rename'] } },
	},
	{
		displayName: 'New Name',
		name: 'newName',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. final.csv',
		description: 'The new name only, without a folder',
		displayOptions: { show: { resource, operation: ['rename'] } },
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource, operation: ['move', 'rename'] } },
		options: [overwrite],
	},

	// getAll
	returnAll({ show: { resource, operation: ['getAll'] } }),
	limit({ resource, operation: ['getAll'] }),
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource, operation: ['getAll'] } },
		options: [
			{
				displayName: 'Return',
				name: 'return',
				type: 'options',
				default: 'all',
				description: 'What to return from the folder',
				options: [
					{ name: 'Files and Folders', value: 'all' },
					{ name: 'Files Only', value: 'files' },
					{ name: 'Folders Only', value: 'folders' },
				],
			},
		],
	},
];
