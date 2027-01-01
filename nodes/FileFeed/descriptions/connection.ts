import type { INodeProperties } from 'n8n-workflow';
import { connectionLocator, limit, returnAll, simplify } from './shared';

const resource = ['connection'];

export const connectionDescription: INodeProperties[] = [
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
				action: 'Create connection',
				description: 'Create a new connection with a hosted SFTP login',
			},
			{
				name: 'Get',
				value: 'get',
				action: 'Get connection',
				description: 'Retrieve a connection',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				action: 'Get many connections',
				description: 'Retrieve a list of connections',
			},
			{
				name: 'Update',
				value: 'update',
				action: 'Update connection',
				description:
					'Change the name, the password, the SSH keys or the IP allow list of a connection',
			},
		],
		default: 'getAll',
	},

	// create
	{
		displayName: 'Name',
		name: 'name',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'e.g. Acme Payroll',
		description:
			'Name of the connection, unique in the workspace. FileFeed makes the SFTP username from it.',
		displayOptions: { show: { resource, operation: ['create'] } },
	},
	{
		displayName: 'Sign-In Method',
		name: 'signInMethod',
		type: 'options',
		required: true,
		default: 'password',
		description: 'How the other side signs in to the SFTP server',
		displayOptions: { show: { resource, operation: ['create'] } },
		options: [
			{ name: 'Password', value: 'password' },
			{ name: 'Password and SSH Public Key', value: 'both' },
			{ name: 'SSH Public Key', value: 'publicKey' },
		],
	},
	{
		displayName: 'Password',
		name: 'password',
		type: 'string',
		typeOptions: { password: true },
		required: true,
		default: '',
		description:
			'Password of the SFTP login. Use a long random one. FileFeed never shows it again.',
		displayOptions: {
			show: { resource, operation: ['create'], signInMethod: ['password', 'both'] },
		},
	},
	{
		displayName: 'SSH Public Keys',
		name: 'publicKeys',
		type: 'string',
		typeOptions: { rows: 3 },
		required: true,
		default: '',
		placeholder: 'e.g. ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... partner@example.com',
		description:
			'Public keys in OpenSSH format, the content of a .pub file. One key per line, at most 10.',
		displayOptions: {
			show: { resource, operation: ['create'], signInMethod: ['publicKey', 'both'] },
		},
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
				displayName: 'IP Allow List',
				name: 'ipAllowList',
				type: 'string',
				default: '',
				placeholder: 'e.g. 203.0.113.10, 198.51.100.0/24',
				description:
					'Addresses or CIDR ranges that may sign in, separated by commas. Empty means any address.',
			},
		],
	},

	// get, update
	connectionLocator(
		{ show: { resource, operation: ['get', 'update'] } },
		'searchConnections',
		'The connection to work on',
	),

	// update
	{
		displayName: 'Update Fields',
		name: 'updateFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: { show: { resource, operation: ['update'] } },
		options: [
			{
				displayName: 'IP Allow List',
				name: 'ipAllowList',
				type: 'string',
				default: '',
				placeholder: 'e.g. 203.0.113.10, 198.51.100.0/24',
				description:
					'Addresses or CIDR ranges that may sign in, separated by commas. Leave empty to allow any address again.',
			},
			{
				displayName: 'Name',
				name: 'name',
				type: 'string',
				default: '',
				description: 'New name of the connection. The SFTP username stays the same.',
			},
			{
				displayName: 'Password',
				name: 'password',
				type: 'string',
				typeOptions: { password: true },
				default: '',
				description: 'New password of the hosted SFTP login',
			},
			{
				displayName: 'SSH Public Keys',
				name: 'publicKeys',
				type: 'string',
				typeOptions: { rows: 3 },
				default: '',
				description:
					'Replaces every stored key. One key per line. Leave empty to remove all keys, which works only when the login has a password.',
			},
		],
	},

	// getAll
	returnAll({ show: { resource, operation: ['getAll'] } }),
	limit({ resource, operation: ['getAll'] }),

	simplify({ show: { resource, operation: ['create', 'get', 'getAll', 'update'] } }),
];
