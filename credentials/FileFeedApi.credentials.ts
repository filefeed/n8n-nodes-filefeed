import type {
	ICredentialDataDecryptedObject,
	ICredentialTestRequest,
	ICredentialType,
	Icon,
	IHttpRequestOptions,
	INodeProperties,
} from 'n8n-workflow';
import { UserError } from 'n8n-workflow';

const API_VERSION = '2026-05-25';

function parse(raw: unknown): URL | undefined {
	try {
		return new URL(String(raw ?? '').trim());
	} catch {
		return undefined;
	}
}

/** The address a request really goes to: its own one, or its path below the base address. */
function targetOf(options: IHttpRequestOptions): URL | undefined {
	const url = String(options.url ?? '');
	if (/^[a-z][a-z\d+.-]*:\/\//i.test(url)) return parse(url);
	if (!options.baseURL) return undefined;
	return parse(`${options.baseURL.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`);
}

/**
 * The only address the key may go to: the Base URL of the credential, over
 * https. Plain http is accepted for the local machine, for tests.
 */
export function assertKeyMayGoTo(target: URL | undefined, baseUrl: unknown): void {
	const base = parse(baseUrl);
	if (!base) {
		throw new UserError("The 'Base URL' of the FileFeed credential is not a URL");
	}
	// A name before an "@" reads like the host and is not: the key would go elsewhere.
	if (base.username !== '' || base.password !== '') {
		throw new UserError(
			"The 'Base URL' of the FileFeed credential must not hold a user name or a password. The API key was not sent.",
		);
	}
	const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
	if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) {
		throw new UserError(
			"The 'Base URL' of the FileFeed credential must start with https://. The API key was not sent.",
		);
	}
	if (!target || target.origin !== base.origin) {
		throw new UserError(
			"The FileFeed API key is sent only to the 'Base URL' of the credential. The API key was not sent.",
		);
	}
}

export class FileFeedApi implements ICredentialType {
	name = 'fileFeedApi';

	displayName = 'FileFeed API';

	icon: Icon = { light: 'file:../icons/filefeed.svg', dark: 'file:../icons/filefeed.dark.svg' };

	documentationUrl =
		'https://github.com/filefeed/n8n-nodes-filefeed?tab=readme-ov-file#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'In the FileFeed dashboard, open My Account, Security Settings and choose Reveal API Key',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			required: true,
			default: 'https://api.sftpsync.io',
			description:
				'Address of the FileFeed API. Change it only when FileFeed gave you another one.',
		},
	];

	// A function, not the generic form: it runs for the credential test and for
	// every request of the nodes, so both follow the same two rules.
	async authenticate(
		credentials: ICredentialDataDecryptedObject,
		requestOptions: IHttpRequestOptions,
	): Promise<IHttpRequestOptions> {
		assertKeyMayGoTo(targetOf(requestOptions), credentials.baseUrl);
		return {
			...requestOptions,
			// A redirect would carry the key to another address.
			disableFollowRedirect: true,
			headers: {
				...requestOptions.headers,
				'x-api-key': String(credentials.apiKey ?? ''),
				'FileFeed-Version': API_VERSION,
			},
		};
	}

	// GET /account answers 200 only for a valid key and changes nothing.
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl.trim().replace(/\\/+$/, "")}}',
			url: '/account',
			method: 'GET',
		},
	};
}
