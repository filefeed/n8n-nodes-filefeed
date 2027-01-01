'use strict';
// The publish job publishes the version of package.json. A tag with another
// name would then say one version and hold another, so the job stops here.
const { version } = require('../package.json');

const tag = process.env.GITHUB_REF_NAME || '';
if (tag !== version) {
	console.error(
		`The tag "${tag}" is not the version "${version}" of package.json. Nothing was published.`,
	);
	process.exit(1);
}
console.log(`The tag is the version ${version}.`);
