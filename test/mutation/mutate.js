'use strict';
// Mutation pass: break one guard or branch of the built node at a time and
// check that the test suite fails. A fault that no test notices is a hole in
// the tests. Run `npm run test:mutation`; add a name prefix (M14) to run one.
// Each fault is a text replacement in `dist`, and the file is put back after.
// A fault whose text is no longer there counts as a failure, so the list
// cannot go stale without a word.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repo = path.join(__dirname, '..', '..');
const D = 'dist/nodes/FileFeed/';
const C = 'dist/credentials/FileFeedApi.credentials.js';
const mutations = [
	['M01 signature: accept any signature of the right length', D + 'shared/signature.js', "received.length === expected.length && (0, crypto_1.timingSafeEqual)(received, expected)", "received.length === expected.length"],
	['M02 signature: an empty secret is accepted', D + 'shared/signature.js', "if (typeof secret !== 'string' || secret === '')", "if (typeof secret !== 'string')"],
	['M03 trigger: signature check removed', D + 'FileFeedTrigger.node.js', "if (!(0, signature_1.isValidSignature)(rawBody, headers['x-filefeed-signature'], registration.secret)) {", "if (false) {"],
	['M04 trigger: signature over the rebuilt body, not the raw bytes', D + 'FileFeedTrigger.node.js', "const rawBody = Buffer.isBuffer(request.rawBody)\n            ? request.rawBody\n            : Buffer.from(JSON.stringify((_a = request.body) !== null && _a !== void 0 ? _a : {}));", "const rawBody = Buffer.from(JSON.stringify((_a = request.body) !== null && _a !== void 0 ? _a : {}));"],
	['M05 trigger: any event starts the workflow', D + 'FileFeedTrigger.node.js', "if (event !== FILEFEED_EVENTS[wanted])", "if (false)"],
	['M06 trigger: status filter of run events removed', D + 'FileFeedTrigger.node.js', "if (!statuses.includes(String((_d = data.status) !== null && _d !== void 0 ? _d : '')))", "if (false)"],
	['M07 trigger: no rollback when registration fails half way', D + 'FileFeedTrigger.node.js', "await unregister(this, created);", "await Promise.resolve();"],
	['M08 trigger: deactivation hides an API fault', D + 'FileFeedTrigger.node.js', "const gone = answer.status === 404 || (answer.status >= 200 && answer.status < 300);", "const gone = true;"],
	['M09 trigger: checkExists ignores a changed address', D + 'FileFeedTrigger.node.js', "const current = answer.body.url === this.getNodeWebhookUrl('default') &&", "const current = true &&"],
	['M10 trigger: checkExists treats a deleted webhook as a fault', D + 'FileFeedTrigger.node.js', "if (answer.status === 404) {\n                        forget(registration);", "if (false) {\n                        forget(registration);"],
	['M11 trigger: the connection filter is not sent', D + 'FileFeedTrigger.node.js', "...(connectionId ? { connectionId } : {})", "...{}"],
	['M12 trigger: the event of the node is not the one asked for', D + 'FileFeedTrigger.node.js', "events: [FILEFEED_EVENTS[event]]", "events: ['FILE_UPLOADED']"],
	['M13 upload: the look before writing is skipped (silent replace)', D + 'shared/files.js', "    if (!overwrite) {\n        await assertNameFree(context, connectionId, destination, itemIndex);", "    if (!overwrite) {"],
	['M14 upload: any 404 of the look counts as "name is free"', D + 'shared/files.js', "if (answer.status === 404 && /file not found/i.test(", "if (answer.status === 404 || /file not found/i.test("],
	['M15 upload: no second try without "overwrite" on the API of today', D + 'shared/files.js', "if (answer.status === 400 && /overwrite should not exist/i.test(message)) {", "if (false) {"],
	['M16 storage: a plain http address is accepted', D + 'shared/files.js', "if (!url || (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:' && loopback))) {", "if (!url) {"],
	['M17 upload: a final refusal (403) is tried again', D + 'shared/files.js', "if (status < 500 && status !== 429)", "if (false)"],
	['M18 upload: no second attempt after a 500', D + 'shared/files.js', "for (let attempt = 1; attempt <= exports.transferSettings.attempts; attempt++) {", "for (let attempt = 1; attempt <= 1; attempt++) {"],
	['M19 upload: a part without ETag is accepted', D + 'shared/files.js', "            if (!etag) {", "            if (false) {"],
	['M20 upload: no abort after a failed part', D + 'shared/files.js', "await transport_1.fileFeedApiCall.call(context, 'POST', '/documents/upload-abort', {", "await transport_1.fileFeedApiCall.call(context, 'GET', '/account', {"],
	['M21 upload: stream parts are not cut to the part size', D + 'shared/files.js', "yield joined.subarray(0, partSize);", "yield joined;"],
	['M22 paths: ".." is let through', D + 'shared/files.js', "if (segments.includes('..') || segments.includes('.')) {", "if (false) {"],
	['M23 transport: the key may go to a plain http address', D + 'shared/transport.js', "if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {", "if (false) {"],
	['M24 credential: redirects are followed', C, "disableFollowRedirect: true,", "disableFollowRedirect: false,"],
	['M25 errors: PLAN_LIMIT_REACHED is not recognised', D + 'shared/transport.js', "if (body.code === 'PLAN_LIMIT_REACHED') {", "if (body.code === 'NEVER') {"],
	['M26 errors: DESTINATION_EXISTS is not recognised', D + 'shared/transport.js', "if (body.code === 'DESTINATION_EXISTS') {", "if (body.code === 'NEVER') {"],
	['M27 errors: 401 has no message of its own', D + 'shared/transport.js', "if (status === 401) {", "if (status === 999) {"],
	['M28 errors: a feature that is off reads as "not found"', D + 'shared/transport.js', "if (body.code === 'FEATURE_OFF' || /^Cannot [A-Z]+ \\//.test(apiMessage)) {", "if (body.code === 'FEATURE_OFF') {"],
	['M29 files: listing goes on after the limit is reached', D + 'shared/operations.js', "} while (token && (wanted === undefined || entries.length < wanted));", "} while (token);"],
	['M30 files: listing stops after the first page', D + 'shared/operations.js', "} while (token && (wanted === undefined || entries.length < wanted));", "} while (false);"],
	['M31 runs: only the first page is read', D + 'shared/operations.js', "} while (page <= totalPages && (wanted === undefined || runs.length < wanted));", "} while (false);"],
	['M32 rows: the offset does not move', D + 'shared/operations.js', "offset += data.length;", "offset += 0; total = 0;"],
	['M33 runs: acknowledge sends another status', D + 'shared/operations.js', "body: { status: 'acknowledged' }", "body: { status: 'completed' }"],
	['M34 links: the size limit is sent for a download link', D + 'shared/operations.js', "if (additional.maxFileSizeBytes !== undefined && type === 'UPLOAD') {", "if (additional.maxFileSizeBytes !== undefined) {"],
	['M35 links: "never expires" is not sent as null', D + 'shared/operations.js', "if (additional.neverExpires === true) {", "if (false) {"],
	['M36 connections: the limit is ignored', D + 'shared/operations.js', "const list = wanted === undefined ? all : all.slice(0, wanted);\n    return { json: list.map((connection) =>", "const list = all;\n    return { json: list.map((connection) =>"],
	['M37 picker: the SFTP-only list shows email connections', D + 'FileFeed.node.js', ".filter((connection) => !sftpOnly || connection.type === 'SFTP')", ".filter(() => true)"],
	['M38 node: "Continue On Fail" is ignored', D + 'FileFeed.node.js', "if (this.continueOnFail()) {", "if (false) {"],
	['M39 credential: the version header is missing', C, "'FileFeed-Version': API_VERSION,", ""],
	['M40 connections: the username field is sent on create', D + 'shared/operations.js', "useHostedSFTP: true,", "useHostedSFTP: true, awsUserName: 'chosen',"],
	['M41 connections: the allow list comes out as the raw text of the API', D + 'shared/operations.js', "ipAllowList: allowListOf(connection.ipWhitelist),", "ipAllowList: connection.ipWhitelist ?? [],"],
	['M42 credential: the key may go to a plain http address', C, "if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) {", "if (false) {"],
	['M43 credential: the key may go to another address than the Base URL', C, "if (!target || target.origin !== base.origin) {", "if (false) {"],
	['M44 ids: "." and ".." are let through', D + 'shared/transport.js', "return id !== '' && id !== '.' && id !== '..';", "return true;"],
	['M45 ids: an ID is put into the path as it is', D + 'shared/transport.js', "return encodeURIComponent(value);", "return value;"],
	['M46 download: the storage address is not checked', D + 'shared/files.js', "const url = assertStorageUrl(context, link.url, allowHttp, itemIndex);", "const url = String(link.url);"],
	['M47 upload: the address of a part is not checked', D + 'shared/files.js', "const url = assertStorageUrl(context, urls.get(partNumber), allowHttp, itemIndex);", "const url = String(urls.get(partNumber));"],
	['M48 storage: http on the local machine is accepted next to an https API', D + 'shared/files.js', "!(allowHttp && url.protocol === 'http:' && loopback)", "!(url.protocol === 'http:' && loopback)"],
	['M49 upload: no check that all parts and all bytes were sent', D + 'shared/files.js', "if (sent !== size || done.length !== parts.length) {", "if (false) {"],
	['M50 upload: only the number of parts is checked, not the bytes', D + 'shared/files.js', "if (sent !== size || done.length !== parts.length) {", "if (done.length !== parts.length) {"],
	['M51 paths: a "." segment is let through', D + 'shared/files.js', "if (segments.includes('..') || segments.includes('.')) {", "if (segments.includes('..')) {"],
	['M52 upload: an empty file in memory gives no part', D + 'shared/files.js', "        if (all.length === 0)\n            yield all;", ""],
	['M53 upload: an empty file from the binary store gives no part', D + 'shared/files.js', "if (pendingSize > 0 || yielded === 0)", "if (pendingSize > 0)"],
	['M54 trigger: a webhook without a secret is kept', D + 'FileFeedTrigger.node.js', "    if (created.secret)\n        return;\n    throw", "    return;\n    throw"],
	['M55 signature: compared with ===, not in constant time', D + 'shared/signature.js', "(0, crypto_1.timingSafeEqual)(received, expected)", "received.toString() === expected.toString()"],
	['M56 trigger: checkExists does not look for the subscription', D + 'FileFeedTrigger.node.js', "const subscribed = registration.event !== 'fileUploaded' ||", "const subscribed = true ||"],
	['M57 trigger: any subscription counts as this one', D + 'FileFeedTrigger.node.js', "subscription.webhookId === registration.webhookId", "true"],
	['M58 trigger: the workflow gets a second parse, not the checked bytes', D + 'FileFeedTrigger.node.js', "const parsed = (0, n8n_workflow_1.jsonParse)(rawBody.toString('utf8'), { fallbackValue: null });", "const parsed = this.getBodyData();"],
	['M59 errors: the refusal of a local webhook address is not recognised', D + 'shared/transport.js', "if (/pointing to a public address/i.test(apiMessage) ||", "if (false ||"],
	['M60 errors: the refusal after the look-up of the host is not recognised', D + 'shared/transport.js', "        /webhook url is not allowed/i.test(apiMessage)) {", "        false) {"],
	['M61 errors: a pipeline folder gets the hint to choose another name', D + 'shared/transport.js', "if (status === 409 && /is a pipeline folder/i.test(apiMessage)) {", "if (false) {"],
	['M62 package: another UUID than the made-up examples is in the built node', D + 'descriptions/shared.js', "3f2b8c1e-5a47-4d09-9c6e-7b1a2d4f8e90", ['9a1c5e77', '2b3d', '4f60', '8a1b', 'c2d3e4f5a6b7'].join('-')],
	['M63 links: Revoke answers that the link was deleted', D + 'shared/operations.js', "revoked: true, id", "deleted: true"],
	['M64 credential: a name that starts like the local machine counts as local', C, "const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);", "const local = ['localhost', '127.0.0.1', '[::1]'].some((name) => base.hostname.startsWith(name));"],
	['M65 credential: 0.0.0.0 counts as the local machine', C, "const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);", "const local = ['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(base.hostname);"],
	['M66 credential: a full address is not looked at when a base address is set', C, "if (/^[a-z][a-z\\d+.-]*:\\/\\//i.test(url))\n        return parse(url);", "if (!options.baseURL && /^[a-z][a-z\\d+.-]*:\\/\\//i.test(url))\n        return parse(url);"],
	['M67 credential: a Base URL with a user name in it is accepted', C, "if (base.username !== '' || base.password !== '') {", "if (false) {"],
	['M68 credential: only a password in the Base URL is refused', C, "if (base.username !== '' || base.password !== '') {", "if (base.password !== '') {"],
	['M69 credential: the test request does not trim the Base URL', C, "$credentials.baseUrl.trim().replace(", "$credentials.baseUrl.replace("],
	['M70 trigger: checkExists asks for the subscription list before it knows the rest is current', D + 'FileFeedTrigger.node.js', [["if (current) {", "{"], ["if (subscribed)", "if (current && subscribed)"]]],
	["M71 links: a download link with an empty path goes to the root", D + 'shared/operations.js', "context.getNodeParameter('path', i, ''), 'Path', i, {\n        exact: true,", "context.getNodeParameter('path', i, ''), 'Path', i, {\n        allowRoot: true,\n        exact: true,"],
	["M72 links: a download link whose path has an empty part is made", D + 'shared/operations.js', "context.getNodeParameter('path', i, ''), 'Path', i, {\n        exact: true,", "context.getNodeParameter('path', i, ''), 'Path', i, {\n        exact: false,"],
	["M73 links: a link type the node does not know shares the whole connection", D + 'shared/operations.js', "if (linkType === 'SHARE_ALL')\n        return '';", "if (linkType !== 'SHARE' && linkType !== 'UPLOAD')\n        return '';"],
	["M74 links: a link type the node does not know is read as a download link", D + 'shared/operations.js', "if (linkType !== 'SHARE') {", "if (false) {"],
	["M75 links: an upload link reads the path field of a download link", D + 'shared/operations.js', "context.getNodeParameter('uploadFolderPath', i, '/')", "context.getNodeParameter('path', i, '/')"],
	["M76 links: the path field shows for the whole connection too", D + 'descriptions/shareLink.js', "linkType: ['SHARE'] }", "linkType: ['SHARE', 'SHARE_ALL'] }"],
	["M77 paths: an empty path is the root folder for every operation", D + 'shared/files.js', "if (!path && !options.allowRoot) {", "if (false) {"],
	["M78 paths: an empty part is let through", D + 'shared/files.js', "if (written.includes('')) {", "if (false) {"],
	["M79 paths: only a \"/\" at the end counts as an empty part", D + 'shared/files.js', "written.includes('')", "written[written.length - 1] === ''"],
	["M80 paths: any number of \"/\" in front is let through", D + 'shared/files.js', "let written = parts[0] === '' ? parts.slice(1) : parts;", "let written = parts.slice(parts.findIndex(Boolean));"],
	["M81 files: Delete takes a path with an empty part", D + 'shared/operations.js', "async function fileDelete(context, i) {\n    const connectionId = connectionIdOf(context, i);\n    const path = (0, files_1.normalizePath)(context, context.getNodeParameter('filePath', i), 'File Path', i, {\n        exact: true,", "async function fileDelete(context, i) {\n    const connectionId = connectionIdOf(context, i);\n    const path = (0, files_1.normalizePath)(context, context.getNodeParameter('filePath', i), 'File Path', i, {\n        exact: false,"],
	["M82 files: Download takes a path with an empty part", D + 'shared/operations.js', "var _a, _b;\n    const connectionId = connectionIdOf(context, i);\n    const path = (0, files_1.normalizePath)(context, context.getNodeParameter('filePath', i), 'File Path', i, {\n        exact: true,", "var _a, _b;\n    const connectionId = connectionIdOf(context, i);\n    const path = (0, files_1.normalizePath)(context, context.getNodeParameter('filePath', i), 'File Path', i, {\n        exact: false,"],
	["M83 files: Get Download Link takes a path with an empty part", D + 'shared/operations.js', "async function fileGetDownloadLink(context, i) {\n    const connectionId = connectionIdOf(context, i);\n    const path = (0, files_1.normalizePath)(context, context.getNodeParameter('filePath', i), 'File Path', i, {\n        exact: true,", "async function fileGetDownloadLink(context, i) {\n    const connectionId = connectionIdOf(context, i);\n    const path = (0, files_1.normalizePath)(context, context.getNodeParameter('filePath', i), 'File Path', i, {\n        exact: false,"],
	["M84 files: Move takes a source with an empty part", D + 'shared/operations.js', "context.getNodeParameter('fromPath', i), 'Path', i, {\n        exact: true,", "context.getNodeParameter('fromPath', i), 'Path', i, {\n        exact: false,"],
	["M85 files: Move takes a new path with an empty part", D + 'shared/operations.js', "context.getNodeParameter('toPath', i), 'New Path', i, {\n        exact: true,", "context.getNodeParameter('toPath', i), 'New Path', i, {\n        exact: false,"],
	["M86 files: Rename takes a path with an empty part", D + 'shared/operations.js', "context.getNodeParameter('path', i), 'Path', i, {\n        exact: true,", "context.getNodeParameter('path', i), 'Path', i, {\n        exact: false,"],
	["M87 trigger: no second attempt of the clean-up after a failed start", D + 'FileFeedTrigger.node.js', "await (0, n8n_workflow_1.sleep)(transport_1.apiSettings.cleanupRetryDelayMs);\n                                await unregister(this, created);", "await (0, n8n_workflow_1.sleep)(transport_1.apiSettings.cleanupRetryDelayMs);\n                                throw new Error('no second attempt');"],
	["M88 paths: a part with a space at its start or end is let through", D + 'shared/files.js', "if (spaced !== undefined) {", "if (false) {"],
	["M89 paths: \"//\" inside a folder path is let through", D + 'shared/files.js', "if (written.includes('')) {", "if (options.exact && written.includes('')) {"],
	["M90 paths: a \"/\" at the end is let through for one file or folder too", D + 'shared/files.js', "if (!options.exact && written[written.length - 1] === '')", "if (written[written.length - 1] === '')"],
	["M91 links: Create with no link type shares the whole connection", D + 'shared/operations.js', "context.getNodeParameter('linkType', i, 'SHARE')", "context.getNodeParameter('linkType', i, 'SHARE_ALL')"],
	["M92 trigger: the clean-up is tried again after every refusal", D + 'FileFeedTrigger.node.js', "if (!mayPassSoon(firstError))", "if (false)"],
	["M93 trigger: no wait before the second clean-up attempt", D + 'FileFeedTrigger.node.js', "await (0, n8n_workflow_1.sleep)(transport_1.apiSettings.cleanupRetryDelayMs);", "await Promise.resolve();"],
	["M94 trigger: a broken connection gets no second clean-up attempt", D + 'FileFeedTrigger.node.js', "return status === 429 || !(status >= 400 && status < 500);", "return status === 429 || status >= 500;"],
	["M95 trigger: a fault of the server gets no second clean-up attempt", D + 'FileFeedTrigger.node.js', "return status === 429 || !(status >= 400 && status < 500);", "return status === 429 || !(status >= 400);"],
	["M96 trigger: the package ships another wait", D + 'shared/transport.js', "cleanupRetryDelayMs: 1500", "cleanupRetryDelayMs: 15"],
	["M98 trigger: a webhook with the run events of an older build is kept", D + 'FileFeedTrigger.node.js', "answer.body.eventType === FILEFEED_EVENTS.pipelineRunFinished", "true"],
	["M99 trigger: a webhook that a pipeline uses stays switched on", D + 'FileFeedTrigger.node.js', "if (answer.status === 409) {", "if (false) {"],
	["M100 trigger: a long name is cut inside an emoji", D + 'FileFeedTrigger.node.js', "Array.from(String(workflow.name || workflow.id || 'workflow')).slice(0, 70).join('')", "String(workflow.name || workflow.id || 'workflow').slice(0, 70)"],
	["M97 trigger: a feature that is off reads as a connection that is gone", D + 'shared/transport.js', "body.code === 'FEATURE_OFF' || ", ""],
];

const runTests = () => spawnSync(process.execPath, ['--test', 'test/*.test.js'], { cwd: repo, encoding: 'utf8', timeout: 180000 });

// With a red suite every fault would count as caught.
if (runTests().status !== 0) {
	console.error('The tests fail before any fault is put in. Fix them first: npm test');
	process.exit(2);
}

const only = process.argv[2];
const results = [];
for (const [name, file, find, replace] of mutations) {
	if (only && !name.startsWith(only)) continue;
	const full = path.join(repo, file);
	const original = fs.readFileSync(full, 'utf8');
	// A fault is one replacement, or a list of them when the fault needs two places.
	const edits = Array.isArray(find) ? find : [[find, replace]];
	const counts = edits.map(([text]) => original.split(text).length - 1);
	if (counts.some((count) => count !== 1)) {
		results.push([name, `NOT APPLIED (found ${counts.join(' and ')} times)`]);
		continue;
	}
	fs.writeFileSync(full, edits.reduce((text, [from, to]) => text.split(from).join(to), original));
	const run = runTests();
	fs.writeFileSync(full, original);
	const failed = (run.stdout.match(/^✖ .*$/gm) || []).filter((line, index, all) => all.indexOf(line) === index && !line.includes('failing tests'));
	results.push([name, run.status === 0 ? 'SURVIVED' : `killed by ${failed.length} test(s): ${failed.slice(0, 2).map((line) => line.replace(/ \([\d.]+ms\)$/, '').slice(2)).join(' | ')}`]);
}
for (const [name, outcome] of results) console.log(`${name} -> ${outcome}`);
const bad = results.filter(([, outcome]) => !outcome.startsWith('killed'));
console.log(`\n${results.length - bad.length} of ${results.length} faults caught`);
process.exitCode = bad.length ? 1 : 0;
