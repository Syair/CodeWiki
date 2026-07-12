# CodeWiki Cloud role semantics

Cloud authorization is evaluated for the authenticated principal on every request. Workspace membership establishes the tenant boundary; project membership grants access to a specific Cloud project. Membership in one project never implies access to another project in the same workspace.

| Role | Read private snapshots | Comment and review | Publish snapshots | Manage project members | Delete or transfer ownership |
| --- | --- | --- | --- | --- | --- |
| Owner | Yes | Yes | Yes | Yes | Yes |
| Administrator | Yes | Yes | Yes | Yes, except owners | No |
| Editor | Yes | Yes | Yes | No | No |
| Viewer | Yes | Yes when project policy permits | No | No | No |

COD-79 exercises the owner and viewer path. An owner invites an email address to one project, the intended authenticated account explicitly accepts, and only then does the server create viewer membership. Revocation deletes that project membership immediately and does not require a new publication. Pending, revoked, or wrong-email invitations grant no access.

Administrator and editor are reserved in the schema so later slices can add their actions without changing stored role vocabulary. Until those actions are implemented, only owners can manage membership or publish; viewers can read the projects they have accepted.
