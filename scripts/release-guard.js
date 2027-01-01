'use strict';
// First half of `npm run release`. On a laptop n8n's release command is
// another program: it asks for a new version and rewrites CHANGELOG.md from
// the commit messages. So the command goes on only in the publish job.
if (!process.env.GITHUB_ACTIONS) {
	console.error('A release is made by a tag push. See Development in README.md.');
	process.exit(1);
}
