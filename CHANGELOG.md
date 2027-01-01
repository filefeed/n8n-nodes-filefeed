# Changelog

All notable changes to this package are listed here. This file is written by hand.

## 0.1.0

First version.

- Credential **FileFeed API**: API key and base URL, with a test request. The key is sent to the base URL only, and no redirect is followed. The base URL must be https; plain http is accepted only for the machine n8n runs on.
- Node **FileFeed**:
  - Connection: Create, Get, Get Many, Update.
  - File: Get Many, Download, Upload, Get Download Link, Move, Rename, Create Folder, Delete.
  - Pipeline Run: Get Many, Get, Get Rows, Acknowledge.
  - Share Link: Create, Get, Get Many, Revoke. Create has three link types: a download link for a file or folder, a download link for the whole connection, and an upload link.
  - A download link with an empty path is refused. Only the link type for the whole connection shares everything.
  - Download, Get Download Link, Delete, Move and Rename refuse a path that is empty, ends with `/` or has `//` in it.
  - Get Many, Upload, Create Folder and the folder of an upload link refuse a path with `//` in it.
  - Every path refuses a part that starts or ends with a space.
- Node **FileFeed Trigger**: File Uploaded and Pipeline Run Finished, with a check of the signature of every request.
