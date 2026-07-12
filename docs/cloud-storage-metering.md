# Cloud storage metering

CodeWiki meters immutable Cloud data per workspace. Each content digest is counted once per workspace even when it is reused by retries, later snapshots, or multiple projects in that workspace. The owner usage view separates Page MDX, image assets, and Routing map bytes, and also reports retained snapshot, Page, and asset-reference counts.

The initial workspace allowance is 1 MiB and 100 retained snapshots, with a warning at 80 percent. These database-backed limits are deliberately explicit inputs for the paid-plan work; changing a plan does not require changing publication semantics.

Quota enforcement runs inside the same transaction that advances a snapshot pointer. A resource-increasing publication that would exceed bytes or retained snapshots fails with a stable quota error, rolls back the candidate snapshot, and leaves the previous current snapshot readable. An identical retry reuses its immutable snapshot and does not increase usage.

Owners can delete a historical snapshot only when it is not the current snapshot of the default or an active source ref. Cleanup removes unreferenced content blobs but preserves any digest still used by another snapshot or workspace. Project deletion applies the same digest-safe cleanup. Local generation, reading, Drift, Coverage, and Direct authoring never call the Cloud usage functions and remain available at or above a Cloud limit.
