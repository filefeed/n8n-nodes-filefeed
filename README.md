# n8n-nodes-filefeed

This is an n8n community node for [FileFeed](https://www.filefeed.io). It lets a workflow work with hosted SFTP connections, the files in them, share links and pipeline runs. A trigger node starts a workflow when a file arrives.

FileFeed gives each of your clients a hosted SFTP login and turns the files they send into clean data for your product.

[n8n](https://n8n.io/) is a [fair-code licensed](https://docs.n8n.io/sustainable-use-license/) workflow automation platform.

- [Installation](#installation)
- [Credentials](#credentials)
- [Operations](#operations)
- [FileFeed Trigger](#filefeed-trigger)
- [Example workflows](#example-workflows)
- [Errors](#errors)
- [Known limits](#known-limits)
- [Compatibility](#compatibility)
- [Tested and not tested](#tested-and-not-tested)
- [Development](#development)
- [Resources](#resources)

## Installation

Follow the [installation guide](https://docs.n8n.io/integrations/community-nodes/installation/) in the n8n community nodes documentation.

In n8n, open **Settings**, then **Community Nodes**, choose **Install** and enter the package name:

```
n8n-nodes-filefeed
```

After the install, search for "FileFeed" in the nodes panel. You get two nodes: **FileFeed** and **FileFeed Trigger**.

## Credentials

You need a FileFeed account and its API key.

1. Sign in to the FileFeed dashboard.
2. Open **My Account**, then **Security Settings**, and choose **Reveal API Key**.
3. In n8n, create a credential of the type **FileFeed API** and paste the key into **API Key**.

| Field | What it is |
|---|---|
| API Key | The key of your workspace. n8n sends it in the header `x-api-key`. |
| Base URL | Address of the FileFeed API. The default is `https://api.sftpsync.io`. Change it only when FileFeed gave you another address. It must start with `https://`. Plain `http://` is accepted only for the machine n8n runs on (`localhost`, `127.0.0.1`, `[::1]`). An address with a user name or a password in it is refused. The key is sent to this address only, and a redirect to another address is not followed. |

When you save the credential, n8n asks FileFeed for your account. A wrong key shows as an error there.

The key gives access to the whole workspace. Treat it like a password.

## Operations

The **FileFeed** node has four resources. It can also be used as a tool by an AI agent.

Every "Get Many" operation has **Return All** and **Limit**. Operations that return an object have **Simplify**. It is on by default and returns the ten most used fields. Switch it off to get the full answer of the API.

### Connection

A connection is one hosted SFTP login, or one email inbox, for one client or sender.

| Operation | What it does |
|---|---|
| Create | Creates a connection with a hosted SFTP login. You give a name and a sign-in method: a password, SSH public keys, or both. You can add an IP allow list. The answer holds the host, the port and the username to pass on. |
| Get | Returns one connection. |
| Get Many | Returns the connections of the workspace. |
| Update | Changes the name, the password, the SSH public keys or the IP allow list. |

Notes:

- FileFeed makes the SFTP username from the name of the connection. You cannot choose it.
- FileFeed never returns a password. Keep the one you set, or set a new one with Update.
- On Update, the SSH public keys replace every stored key, and the IP allow list replaces the stored list. An empty IP allow list allows any address again.
- The node does not delete connections. Do that in the dashboard.

### File

Files live in the storage of a connection. Paths start at the root folder of the connection, for example `inbox/2027/report.csv`.

| Operation | What it does |
|---|---|
| Get Many | Lists the files and folders in one folder. You can ask for files only or folders only. It does not look into subfolders. |
| Download | Reads a file into n8n as binary data. |
| Upload | Stores binary data from n8n as a file. Large files are sent in parts and read from the n8n binary store as a stream, so they do not have to fit in memory. |
| Get Download Link | Returns a link that downloads the file without a key. The link works for a short time. The field `expiresIn` says for how many seconds. |
| Move | Moves a file or a folder to another path in the same connection. |
| Rename | Gives a file or a folder a new name in the same folder. |
| Create Folder | Creates a folder. |
| Delete | Deletes one file permanently. There is no undo. The node does not delete folders. |

Overwrite:

- Upload, Move and Rename have the option **Overwrite**. It is off by default.
- When it is off and a file with the target name exists, the node stops with the error "A file named ... already exists" and changes nothing.
- When it is on, the existing file is replaced.
- The node checks the name itself before it writes. Another writer can still take the name in the moment between the check and the write.
- The check is about files. A folder is not checked. When you move or rename a folder onto a folder that exists, FileFeed merges the two, and a file that has the same name in both is replaced, also with Overwrite off.

An upload of a part is tried again, three times in total, when the storage answers with a 5xx status or with 429, or when the network fails. Any other 4xx answer is final. When a large upload fails for good, the node asks FileFeed to drop the parts that were sent.

### Pipeline Run

A pipeline run is one file that a pipeline processed.

| Operation | What it does |
|---|---|
| Get Many | Lists runs, newest first. Filters: connection ID, connection name, pipeline ID, pipeline name, status. |
| Get | Returns one run. |
| Get Rows | Returns the rows that the run made from its file, one n8n item per row. |
| Acknowledge | Marks a finished run as handled by your side. It works for a run with the status completed or delivered. |

### Share Link

A share link is a web link for someone who has no SFTP program.

| Operation | What it does |
|---|---|
| Create | Creates a download link for a file or a folder, or an upload link for a folder. Options: name, password, expiry date, "never expires", maximum number of uses, and for upload links a maximum file size. |
| Get | Returns one share link. |
| Get Many | Lists share links. Filters: connection ID, link type, status. |
| Revoke | Switches a link off permanently. |

The address of a link is returned once, by Create. Store it in your workflow if you need it later. Get and Get Many return the link without its address.

Share links are a feature of the FileFeed workspace. When it is off, the node says "This feature is not turned on for the FileFeed workspace".

## FileFeed Trigger

The **FileFeed Trigger** node starts a workflow when FileFeed reports an event.

| Event | When the workflow starts |
|---|---|
| File Uploaded | A new file arrived in the storage of a hosted SFTP connection. You can watch all connections or one connection. |
| Pipeline Run Finished | A pipeline finished a file. You choose the statuses: completed, delivered, failed. |

How it works:

- When you activate the workflow, the node creates a webhook in your FileFeed workspace that points at this workflow. For File Uploaded it also creates the notification for the chosen connections.
- When you deactivate the workflow, the node removes what it created.
- FileFeed signs every request with the secret of that webhook. The node checks the signature in the header `X-FileFeed-Signature` and answers 401 to a request that fails the check. Such a request does not start the workflow.
- The secret is stored with the workflow in n8n. Anyone who holds the API key of the workspace can read it from FileFeed, so keep the key safe.
- FileFeed must be able to reach the webhook address of your n8n on the public internet. FileFeed refuses `localhost` and private addresses, and the node then says "FileFeed cannot call the webhook address of this n8n instance". Use an `https` address, so that the events are encrypted on the way.

What you should know:

- File Uploaded is found by a regular check of the storage. Expect the event about a minute after the upload.
- File Uploaded does not fire for files in a folder that a pipeline reads, and not for files that were there before the workflow was activated.
- The only filter of File Uploaded is the connection. To filter by folder or file name, add an IF node after the trigger.
- FileFeed sends each event once. If n8n is not reachable at that moment, the event is not sent again. To find what you missed, use File > Get Many or Pipeline Run > Get Many on a schedule.
- When someone deletes the webhook or its notification in the FileFeed dashboard, the workflow stops starting and n8n does not notice. Deactivate the workflow and activate it again: the activation registers both again.
- The event holds no file content. Use File > Download with `connectionId` and `path` from the event to read the file, or Pipeline Run > Get Rows with `id` to read the rows.

Output of File Uploaded: `event`, `deliveryId`, `sentAt`, `id`, `connectionId`, `connectionName`, `path`, `filename`, `size`, `etag`, `lastModified`, `detectedAt`.

Output of Pipeline Run Finished: `event`, `deliveryId`, `sentAt`, `id` (the pipeline run ID), `status`, `filename`, `path`, `size`, `errorMessage`, `clientId` (the connection ID), `pipelineId`, and the other fields of the run.

## Example workflows

Download every new file:

1. **FileFeed Trigger**, event File Uploaded.
2. **FileFeed**, resource File, operation Download. Set Connection to "By ID" with the expression `{{ $json.connectionId }}` and File Path to `{{ $json.path }}`.
3. Any node that takes binary data, for example one that stores the file or reads a CSV.

Read the rows of every processed file:

1. **FileFeed Trigger**, event Pipeline Run Finished, status Completed.
2. **FileFeed**, resource Pipeline Run, operation Get Rows. Set Pipeline Run ID to `{{ $json.id }}`.
3. Your own nodes that store the rows.
4. **FileFeed**, resource Pipeline Run, operation Acknowledge, with the same ID. Use `{{ $('FileFeed Trigger').item.json.id }}`.

Give a new client a place to send files:

1. Any trigger, for example a form.
2. **FileFeed**, resource Connection, operation Create. The output holds `sftpHost`, `sftpPort` and `sftpUsername`.
3. A node that sends these values to the client. Send the password over another channel.

Send a report to someone without an SFTP program:

1. A node that makes the report as binary data.
2. **FileFeed**, resource File, operation Upload.
3. **FileFeed**, resource Share Link, operation Create, link type Download Link, with the path from step 2. The output holds `url`.

## Errors

The node turns the answers of the API into messages that say what to do.

| Case | Message |
|---|---|
| Wrong or missing key | "FileFeed did not accept the API key" |
| Object not found | "The connection was not found", "The file was not found", and so on |
| A file with that name exists | "A file named "inbox/report.csv" already exists", with the hint to turn on Overwrite |
| The plan of the workspace does not allow more | "The plan limit of this FileFeed workspace is reached", with the text FileFeed sent |
| A feature is off for the workspace | "This feature is not turned on for the FileFeed workspace" |
| The API cannot be reached | "Could not reach FileFeed", with the hint to check the Base URL |

With **Continue On Fail**, a failed item comes out with the fields `error` and `description` and the other items go on.

## Known limits

- Pipeline Run > Get Rows reads the rows page by page, and FileFeed reads the whole file of the run for each page. Return All on a run with very many rows is slow.
- Share Link > Create: an **Expires At** value with a time and no time zone is read in the time zone of the Node process that runs n8n. A value that is only a date is read as midnight UTC. Give the value with a time zone, for example `2027-03-01T12:00:00Z`, when the hour matters.
- The trigger does not refuse a second copy of a request that was signed by FileFeed. If a repeated event would do harm in your workflow, keep the `deliveryId` values you have seen and drop a repeated one.
- When an activation fails half way and FileFeed cannot be reached for the clean-up, a webhook can stay in the workspace. For File Uploaded its name starts with "n8n:". For Pipeline Run Finished its name starts with "Zapier Pipeline Run Events": FileFeed gives it that name and the node renames it only in its last call. Remove it in the FileFeed dashboard.
- A 409 for a folder that belongs to a pipeline cannot be overridden from this node. Make that change in the FileFeed dashboard.

## Compatibility

- Built against the n8n nodes API version 1, with `@n8n/node-cli`.
- Run in a real n8n: version 3.7.9, in Docker.
- The credential adds the key header with a function, so that its address rules also hold for the credential test.
- The package has no runtime dependencies.
- It talks to the FileFeed API version `2026-05-25`.

## Tested and not tested

This is what was checked for version 0.1.0.

Tested against a stand-in API (`npm test`, 131 tests):

- Every operation of every resource, with paging and limits.
- Every error message in the table above.
- Upload in one request and in parts, from memory and as a stream, with retries, an empty file, and the clean-up after a failure.
- The rules for addresses: the key goes to the Base URL only, over https or to the local machine, and no redirect is followed. Storage addresses must be https.
- The trigger: register, check, unregister, the signature check, a wrong signature, a wrong event, the status filter.
- A fault-injection pass (`npm run test:mutation`): 70 deliberate faults in the built code, each one caught by at least one test.

Tested in a real n8n (3.7.9 in Docker) against the same stand-in, with the code of this version:

- n8n loads both nodes and the credential type.
- The credential test of n8n accepts a valid key and refuses a wrong one. It sends nothing to a Base URL on plain http, also not to `0.0.0.0` or to a name that only starts like the local machine, and nothing to a Base URL with a user name in it. It does not follow a redirect. A Base URL with spaces around it works.
- One workflow run: Upload, Download with equal content, Connection > Get Many, Pipeline Run > Get Many.
- The trigger for File Uploaded: publishing the workflow registers the webhook and the notification, a signed request starts the workflow, a request with no signature, a wrong signature or a changed body gets 401, and unpublishing the workflow removes both.

Tested against the live FileFeed API with a demo workspace. This was done with an earlier build of this version, before the credential got its address rules and before a review changed other details. It was not repeated after that:

- Credential test with a valid key and with a wrong key, also from a real n8n.
- Connection: Create (password and IP allow list), Get, Get Many, Update.
- File: Create Folder, Upload (one request, and a 17 MiB file in three parts), Download with a byte comparison, Get Many, Get Download Link, Rename, Move, and the refusal of a taken name with Overwrite off.
- Pipeline Run: Get Many with a status filter, Get, Get Rows, and the error of Acknowledge for an unknown run.
- Share Link: Create (download link), Get, Get Many.
- Trigger: registration of File Uploaded for one connection, and the check that the registration exists.

Not tested against the live API, only against the stand-in:

- File > Delete, Share Link > Revoke, and the removal of the trigger's webhook on deactivation.
- Pipeline Run > Acknowledge on a real run.
- Share Link > Create for an upload link, with a password, and "never expires".
- Connection > Create with SSH public keys.
- The trigger for Pipeline Run Finished.
- A real event from FileFeed that reaches the trigger. This needs an n8n with a public address. The signature check was tested with requests signed the way the FileFeed code signs them.
- The answers for a plan limit, for a feature that is off, for a folder of a pipeline and for a webhook address that FileFeed refuses. The stand-in answers with the texts of the FileFeed code.
- An empty file that FileFeed wants in parts.

Not tested at all:

- The nodes in the n8n editor by hand: the look of the fields, the connection picker, the trigger in "listen for test event" mode.
- Use as a tool by an AI agent.
- n8n Cloud.
- The two GitHub workflows. They have not run yet.

## Development

```
npm ci --ignore-scripts
npm run lint
npm run build
npm test
```

The install needs no install scripts. Lint, build and tests work without them.

`npm test` builds the package and runs the tests against a stand-in API on localhost. It needs no key and no network.

`npm run test:mutation` puts one fault at a time into the built code and checks that a test fails for each. Run it after you change a test or a guard. It takes a few minutes.

`npm run dev` starts a local n8n with the node loaded.

### Release

A version is published by the workflow `.github/workflows/publish.yml` when a tag with the version is pushed. It checks that the tag is the version in `package.json`, installs, builds, runs the tests and publishes to npm with a provenance statement. The setup of npm is described at the top of that file.

For version 0.1.0 the version and the changelog are already in place. Push the tag:

```
git tag 0.1.0
git push origin 0.1.0
```

For a later version:

1. Set the version: `npm version 0.2.0 --no-git-tag-version`. This changes `package.json` and `package-lock.json`.
2. Add a section `## 0.2.0` at the top of `CHANGELOG.md`. The changelog is written by hand. A test fails when the version has no section.
3. Commit both and bring the commit to `main`.
4. Push the tag, as above. The tag must be the version in `package.json`, with no `v` in front. The workflow stops when the two differ.

Do not make a release on your own machine. There n8n's release command is another program: it asks for a new version and rewrites `CHANGELOG.md` from the commit messages. `npm run release` stops with a message when it is not run by GitHub Actions. `npx n8n-node release` is not stopped, so do not run it.

## Resources

- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)
- [FileFeed documentation](https://docs.filefeed.io)
- [FileFeed](https://www.filefeed.io)

## License

[MIT](LICENSE.md)
