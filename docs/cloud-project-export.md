# Cloud project export format

CodeWiki Cloud project owners can download a portable JSON export before deleting a project. The document uses the media type `application/json` and declares:

```json
{
  "format": "codewiki-cloud-project-export",
  "formatVersion": 1
}
```

The export contains project metadata, immutable snapshots in publication order, source ref and commit relationships, wiki revisions, manifests, routing maps, Page MDX, and base64-encoded assets. Collaboration data includes project members, invitations, anchored review threads and replies, and per-revision review marks.

Local source-root and wiki-directory paths are machine-local registry data and are never stored in or emitted by this format. A source revision contains only the repository identity supplied by the publication contract, its normalized ref, and commit SHA.

Deletion requires typing `DELETE <project name>`. It runs transactionally: member access is revoked with the project row; snapshots, Pages, assets, refs, invitations, reviews, notifications, and database indexes cascade immediately; and content-addressed blobs are removed only when no surviving project references them. CodeWiki does not currently persist separate search documents or publication jobs, so there is no asynchronous cleanup queue. A durable deletion audit remains with the object counts and completion timestamp.

Deleting Cloud data never changes the local source root or wiki dir. The local binding is cleared after a successful deletion and can then be attached to a new Cloud project.
