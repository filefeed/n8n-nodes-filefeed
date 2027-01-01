'use strict';

const { createStandIn, API_KEY } = require('./stand-in.js');
const harness = require('./harness.js');
const { FileFeed } = require('../dist/nodes/FileFeed/FileFeed.node.js');
const { FileFeedTrigger } = require('../dist/nodes/FileFeed/FileFeedTrigger.node.js');
const { transferSettings } = require('../dist/nodes/FileFeed/shared/files.js');
const { apiSettings } = require('../dist/nodes/FileFeed/shared/transport.js');

// A failed PUT is tried again after a wait; tests do not wait a second for it.
transferSettings.retryDelayMs = 1;
// The same for the second attempt of a clean-up. The values the package
// ships with are kept, so that a test can check them.
const shipped = { cleanupRetryDelayMs: apiSettings.cleanupRetryDelayMs };
apiSettings.cleanupRetryDelayMs = 1;

/** Start a stand-in for one test and stop it when the test ends. */
async function standIn(t, options) {
	const api = createStandIn(options);
	const baseUrl = await api.start();
	t.after(() => api.stop());
	return { api, baseUrl };
}

/** Run the FileFeed node once and return its output items. */
async function run(baseUrl, parameters, extra = {}) {
	const context = harness.createExecuteContext({ apiKey: API_KEY, baseUrl, parameters, ...extra });
	if (extra.capture) extra.capture.context = context;
	const [items] = await new FileFeed().execute.call(context);
	return items;
}

/** Run the node and return the error it throws. */
async function failure(baseUrl, parameters, extra = {}) {
	try {
		await run(baseUrl, parameters, extra);
	} catch (error) {
		return error;
	}
	throw new Error('The node did not fail');
}

const byId = (id) => ({ mode: 'id', value: id });

module.exports = { standIn, run, failure, byId, harness, API_KEY, FileFeed, FileFeedTrigger, transferSettings, apiSettings, shipped };
