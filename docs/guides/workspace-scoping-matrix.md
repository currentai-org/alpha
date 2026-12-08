# Workspace scoping: where a personal account and a workspace meet

What is scoped to a workspace and what stays personal, what enforces each boundary, and where it lives in
code. A workspace is a Better Auth "organization". Paths are under `web/src/lib/chat/server/` unless they
start with `web/`. Flag state changes without a code change, so check the live value before relying on a
row; the registry is `flagKeys.ts`.

The rule that shapes the rest: a workspace admin sees usage counts, never the content of a member's
conversations.

| Surface | Scope today | Enforced by | Where | Notes |
| --- | --- | --- | --- | --- |
| Conversations | Owned by the person, never by the workspace. `conversations.organization_id` records which workspace was active when a chat started | The schema: the column is attribution only, nullable, and `ON DELETE SET NULL` | `db/schema.ts` (`conversations`) | An admin cannot read a member's chat and a workspace delete cannot remove one. Chats from before the column existed stay unattributed. Deleting a workspace stamps its chats first, and they list under "Former: <name>" (`formerWorkspaces.ts`, `betterAuth.ts` `beforeDeleteOrganization`) |
| Folders | Per person and per workspace: a folder lists only in the workspace it was made in | `conversation_folders.organization_id` | `db/schema.ts` (`conversationFolders`) | Deleting the workspace deletes its folders, and their chats return to the plain list |
| Retrieval documents | `NULL` is the operator's site-wide corpus. A set value marks one workspace's own document, and deleting the workspace deletes them | `rag_documents.organization_id`, cascading, and a scope filter on every read | `db/schema.ts` (`ragDocuments`), `rag/adminStore.ts` (`scopeFilter`) | A read takes the asker's workspace and keeps site-wide documents plus that workspace's, never another's. The read cache is keyed per workspace. With no workspace, only site-wide documents are read. The only writer today is the operator's admin console (`rag/adminWrites.ts`); no member-facing upload writes a workspace document |
| Document access check | Admin of the document's workspace, or its uploader | `assertRagDocumentAccess` | `rag/documentOwnership.ts` | Nothing calls it yet. A route that lets members write workspace documents must call it at its own boundary |
| Attached files and My files | Per person. `files` has no workspace column | The schema | `db/schema.ts` (`files`) | An attachment belongs to its conversation, which is personal |
| Usage panel | Counts only, per workspace | `getWorkspaceUsage()` selects aggregates and never the conversation body | `workspaceUsage.ts` | A conversation counts when it is attributed to this workspace and its author is a current member. Membership alone is not enough, so a new empty workspace shows no usage from elsewhere. It also counts the workspace's documents. The member ids differ between Better Auth and the conversation store, and the module bridges them (`shadowUserId`) |
| Creating more workspaces and inviting | Behind its own flag | `workspace-org-creation` (`workspaceOrgCreationEnabled()`) | `workspacesGate.ts` | Off: the create and invite UI is hidden, the organization routes and the accept-invitation page answer 404, and the personal workspace view still works. A self-host defaults it on |
| Workspace count per person | Five | `organizationLimit` | `betterAuth.ts` | |
| Invitation limits | Per account per day, new accounts lower, plus a site-wide ceiling | `workspaceInviteAllowed` and the site counters | `db/workspaceInviteRate.ts`, `web/config/usageLimits.ts` | Defaults: 20 a day, 5 for an account under a week old, 500 across the site. Env overrides `WORKSPACE_INVITE_MAX_PER_DAY`, `WORKSPACE_INVITE_NEW_ACCOUNT_MAX_PER_DAY`, `WORKSPACE_INVITE_SITE_MAX_PER_DAY`. The daily cap refuses before the invitation row exists |
| Roles | Two: admin and member | `member.role`, `ORG_ROLES` | `betterAuth.ts` | The creator is an admin. The built-in admin role is widened to delete its own workspace. `owner` exists in the plugin and is never assigned |
| Join method | Invitation only | `refuseJoinMethodWithoutAFlow` | `betterAuth.ts`, `workspacePermissions.ts` | `request` and `open` are storable in the type but refused on write until they have a flow |
| Config change rule | `admin_only` is the one enforced rule | Better Auth's admin and member access control | `workspacePermissions.ts` | The other two rules are storable and displayable only |
| Invitation acceptance | Needs a session whose email matches the invited address | Better Auth's accept flow, behind the same flag | `routes/chat/workspace/accept/[id]/+page.server.ts` | A visitor who is not signed in is sent to sign in and back to the invitation |
| Account identity | One Better Auth identity per person, any number of workspace memberships | Nothing separates a personal login from a work login. Someone who wants that creates a second account | `betterAuth.ts` (`organization()` plugin) | A deliberate choice, closer to GitHub's shape than to hard-separated work accounts |
| Active workspace | A new session starts in the workspace the person last chose, not Personal | `resumeWorkspace.ts` | `betterAuth.ts` session hook | |
| Workspace type (workplace or community) | No such concept | | | Whether a workplace-type workspace should ever see member conversations is undecided. The current answer is no |

## Not covered

Live, shared conversations inside a workspace, with several members reading or writing one transcript,
are a separate feature. They raise concurrent access and shared-content permissions, and are not folded
into this matrix. The existing `shared_conversations` table holds read-only snapshot links (`db/schema.ts`),
which is a different thing.
