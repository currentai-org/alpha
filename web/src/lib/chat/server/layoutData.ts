import { servedSuccessor } from "../../../../config/picker";
import { ObjectId } from "bson";
import { isMinorSibling } from "$lib/chat/routing/modelVersion";
import { csamScanAllowsUploads } from "$lib/chat/server/storage/csamScan";
import type { env as publicEnv } from "$env/dynamic/public";
import { seesDeveloperTools } from "$lib/chat/server/adminRoles";
import { loginEnabled, authCondition } from "$lib/chat/server/auth";
import { config } from "$lib/chat/server/config";
import { dictationEnabled } from "$lib/chat/server/dictationMode";
import { documentAttachmentsOffered } from "$lib/chat/server/documentAttachmentsGate";
import { readAloudEnabled } from "$lib/chat/server/readAloudGate";
import { knownWeakSpotFor } from "$lib/chat/server/modelWeakSpots";
import { workspaceOrgCreationEnabled } from "$lib/chat/server/workspacesGate";
import { autoRoutingEnabled } from "$lib/chat/server/autoRoutingGate";
import { autoLargeTaskModel } from "$lib/chat/server/autoLargeTask";
import { operatorLanguageModels } from "$lib/chat/server/env/operatorModels";
import { autoRepickEnabled, autoRepickGiveUpFor } from "$lib/chat/server/autoRepickGate";
import { clefRoutingEnabled } from "$lib/chat/server/clefRoutingGate";
import { humanEvalEnabled } from "$lib/chat/server/humanEval/gate";
import { localInferenceEndpointsEnabled } from "$lib/chat/server/localEndpointsGate";
import { mcpServersEnabled } from "$lib/chat/server/mcp/servers";
import { mcpAppsFor } from "$lib/chat/server/mcp/apps/config";
import { listHousePills } from "$lib/chat/server/mcp/apps/pills";
import { googleConnectorEnabled } from "$lib/chat/server/connectors/google";
import { usageLimits } from "$lib/chat/server/usageLimits";
import { thunderboltExportEnabled } from "$lib/chat/server/dataPortability";
import { pastChatSearchEnabled } from "$lib/chat/server/pastChatSearchGate";
import { memoryNotesEnabled } from "$lib/chat/server/memory/forTurn";
import { skillsEnabled } from "$lib/chat/server/skills/forTurn";
import { longTasksAvailable } from "$lib/chat/server/mcp/backgroundTaskKit";
import { shareLinksEnabled } from "$lib/chat/server/shareLinksGate";
import { historyKeyCreationOffered, historyKeyEnrollmentOffered } from "$lib/chat/server/historyKeyGate";
import { streamFollowEnabled } from "$lib/chat/server/streamFollowGate";
import { statusPageUrl } from "$lib/chat/server/statusPage";
import { selfHostEdition } from "$lib/chat/server/edition";
import { custodialStorageViewEnabledForUser } from "$lib/chat/server/storage/custodialStorageGate";
import { collections } from "$lib/chat/server/database";
import { defaultModel, models } from "$lib/chat/server/models";
import type { AnswerLanguage, Emojis, Format, Length, Tone } from "$lib/chat/answerPreferences";
import { logger } from "$lib/chat/server/logger";
import { captureServerException } from "$lib/chat/server/errorTracking";
import { resolveLocalModelsForUser, getEffectiveValidModelIdSchema } from "$lib/chat/server/localModels";
import { CONV_NUM_PER_PAGE } from "$lib/chat/constants/pagination";
import type { GETModelsResponse, FeatureFlags } from "$lib/chat/server/api/types";
import { publicModelsSchema } from "$lib/chat/server/api/publicModel";
import { modelTakesImagesNow, multimodalEnabled } from "$lib/chat/server/textOnly";
import type { ConvSidebar } from "$lib/chat/types/ConvSidebar";
import type { Conversation } from "$lib/chat/types/Conversation";
import type { WorkspaceScope } from "$lib/chat/server/currentWorkspace";
import { formerWorkspaceFilter } from "$lib/chat/server/formerWorkspaces";
import { DEFAULT_SETTINGS } from "$lib/chat/types/Settings";
import { resolveStreamingMode } from "$lib/chat/utils/messageUpdates";
import { storageRegionLabel } from "$lib/chat/servingRoute";
import { conversationExpiryEnabled } from "$lib/chat/server/conversationExpiry";
import { RETENTION_DAYS } from "$lib/chat/constants/retention";
import { demoMode } from "$lib/chat/server/demo";

export type LayoutPublicConfig = Record<`PUBLIC_${string}`, string>;
export type LayoutUser = {
	id: string;
	/** The one display-name field every auth path sets (User["name"] is required, unlike
	 *  `username`, which only Hugging Face's provider populates) — this is what "show me I'm signed in,
	 *  and under which name" actually reads. */
	name: string;
	username?: string;
	avatarUrl?: string;
	email?: string;
	isAdmin: boolean;
	isEarlyAccess: boolean;
} | null;

export type LayoutSettings = {
	welcomeModalSeen: boolean;
	welcomeModalSeenAt: Date | null;
	activeModel: string;
	streamingMode: "raw" | "smooth";
	directPaste: boolean;
	hapticsEnabled: boolean;
	hidePromptExamples: Record<string, boolean>;
	customPrompts: Record<string, string>;
	customPromptsEnabled: Record<string, boolean>;
	multimodalOverrides: Record<string, boolean>;
	artifactsOverrides: Record<string, boolean>;
	reasoningEffortOverrides: Record<string, "low" | "medium" | "high">;
	reasoningOverrides: Record<string, boolean>;
	billingOrganization?: string;
	/** How Alpha writes to this person; each `undefined` when left to Alpha's default. */
	tone?: Tone;
	answerLength?: Length;
	suggestions?: boolean;
	answerLanguage?: AnswerLanguage;
	plainLanguage?: boolean;
	answerFormat?: Format;
	emojis?: Emojis;
	showServing?: boolean;
	selfReferenceAsPerson?: boolean;
	/** The past-chat search switch; `undefined` is off. */
	searchPastChats?: boolean;
	/** The agent "ask before every step" switch; `undefined` is off. */
	agentAskEveryStep?: boolean;
};

export interface LayoutConversationRow {
	_id: Conversation["_id"];
	id: Conversation["_id"];
	title: string;
	/** The sealed title; the sidebar opens it in the browser. */
	sealedTitle?: string;
	sealedTitleRev?: number;
	updatedAt: Date;
	model?: string;
	modelId?: string;
	pinned?: boolean;
	tags?: string[];
	folderId?: string;
}

/** The region conversations are stored in, as a label such as `eu-central-1`, read from the database
 *  host. Only the label leaves the server, never the connection string. Undefined when the
 *  host carries no region (local dev). */
export function getLayoutStorageRegion(): string | undefined {
	return storageRegionLabel(process.env.DATABASE_URL ?? process.env.POSTGRES_URL);
}

export async function getLayoutPublicConfig(): Promise<LayoutPublicConfig> {
	return config.getPublicConfig() as LayoutPublicConfig;
}

export async function getLayoutFeatureFlags(locals: App.Locals): Promise<FeatureFlags> {
	// A per-account PostHog read on the chat page-load path. Signed out there is no account id to
	// evaluate the storage gate against, so that read is skipped: the surface needs an account anyway.
	const accountId = locals.user?._id?.toString();
	const custodialStorageAllowed = accountId ? await custodialStorageViewEnabledForUser(accountId) : false;
	return {
		loginEnabled: loginEnabled(),
		// Ships the SAME condition handle.ts's two server-side force-login gates require alongside
		// loginEnabled, so client code can't re-derive "configured means required" from loginEnabled
		// alone — see FeatureFlags.automaticLogin and requireAuthUser.
		automaticLogin: config.AUTOMATIC_LOGIN === "true",
		demo: demoMode(),
		// Only Settings' developer tools read this (settingsSections.ts), so a staff role opens them too.
		isAdmin: seesDeveloperTools(locals.isAdmin, locals.user?.role),
		// Both the button and the API read the dictation gate, so the client never shows a
		// button the API would 403.
		transcriptionEnabled: dictationEnabled(),
		// An incomplete scanner config refuses every upload server-side, so it withholds the control too.
		// With no scanner at all, uploads are taken without a hash check.
		attachmentsEnabled: csamScanAllowsUploads(),
		// PDF and DOCX, read to text on the server. Offered only where they would be read.
		documentAttachmentsEnabled: csamScanAllowsUploads() && documentAttachmentsOffered(),
		// May THIS visitor send an image? The `multimodal` flag per account (team accounts only
		// on preview). My files reads it to decide whether to offer images at all.
		imageInputEnabled: multimodalEnabled(),
		// Deployment-wide. Both client surfaces — the in-message player and the composer
		// toggle's `hidden` class — read THIS value rather than the const, so they cannot disagree with
		// the server's synthesis decision about whether the feature is on.
		readAloudEnabled: readAloudEnabled(),
		// The account page's Thunderbolt download, gated on what routes/chat/api/v2/export/thunderbolt reads.
		thunderboltExportEnabled: thunderboltExportEnabled(),
		// The Personalization switch for past-chat search. Signed out there are no chats of an
		// account to search, so it never shows.
		pastChatSearchEnabled: Boolean(accountId) && pastChatSearchEnabled(),
		// Settings → Memory and the notes a turn loads. Notes belong to an account, so signed out it never shows.
		memoryNotesEnabled: Boolean(accountId) && memoryNotesEnabled(),
		// Settings → Skills and the /name a message runs. Skills belong to an account, so signed out it never shows.
		skillsEnabled: Boolean(accountId) && skillsEnabled(),
		// Settings → Scheduled runs. A schedule belongs to an account and its runs need a worker beside this web.
		scheduledRunsEnabled: Boolean(accountId) && longTasksAvailable(),
		streamFollowEnabled: streamFollowEnabled(),
		// The settings list's and an error notice's status links lead here, and are left out when it is null.
		statusPageUrl: statusPageUrl(),
		// The delete dialog's backups sentence shows only here: a self-host's operator keeps backups we never see.
		selfHost: selfHostEdition(),
		// The "Share chat" row and Data & privacy's Shared links list. A link needs an account to own it
		// and revoke it, so signed out it never shows.
		shareLinksEnabled: Boolean(accountId) && shareLinksEnabled(),
		// The chat menu's Tags row and the sidebar's tag filter. A tag is kept on the account, so signed
		// out neither shows.
		chatTagsEnabled: Boolean(accountId),
		// The sidebar's Folders section and the chat menu's Move to folder. A folder is kept on the
		// account, so signed out neither shows.
		chatFoldersEnabled: Boolean(accountId),
		// Enrolling and unlocking the history key in this browser (historyKeyGate.ts): withheld, with an
		// error logged, where the deployment has nowhere to keep the key.
		historyKeyEnabled: historyKeyEnrollmentOffered(Boolean(accountId)),
		historyKeyCreatable: historyKeyCreationOffered(Boolean(accountId)),
		// The settings nav "Storage" tab, gated on the same per-account read /chat/storage
		// 404s on.
		custodialStorageEnabled: custodialStorageAllowed,
		// Gates creating an additional workspace and inviting anyone into one — see
		// workspacesGate.ts for why this must agree with the server-side gate on better-auth's own
		// organization routes.
		workspaceOrgCreationEnabled: workspaceOrgCreationEnabled(),
		// Gates the settings nav "Local Inference" tab and the page itself — see
		// localEndpointsGate.ts. Which endpoint(s) a signed-in user has is separate, per-user DB state.
		localInferenceEnabled: localInferenceEndpointsEnabled(),
		// The settings nav "Connectors" tab, gated on the same flag the page and the turn read.
		mcpServersEnabled: mcpServersEnabled(),
		// Connect Google lives on the same tab, so either flag shows it.
		googleConnectorEnabled: googleConnectorEnabled(),
		// Plugin apps as pills. Settings opens Connectors on it. The pills are those of Alpha's own servers, which
		// need no waiting for; the chat page asks for the rest (api/mcp-apps/pills).
		mcpApps: mcpAppsFor() ? { pills: await listHousePills(locals) } : null,
		// Auto model routing (autoRoutingGate.ts). Off: no Auto row in the composer's model menu, and a new
		// chat starts on the model chosen in settings.
		autoRoutingEnabled: autoRoutingEnabled(),
		// The operator's model for large tasks (AUTO_LARGE_TASK_MODEL, autoLargeTask.ts), where Auto sends
		// a turn it grades large when no catalogued model is served.
		autoLargeTaskModel: autoRoutingEnabled()
			? autoLargeTaskModel(models.filter((m) => !m.unlisted).map((m) => m.id))
			: undefined,
		// The models the operator's models file sends each language to (roles.languages), which Auto follows.
		autoLanguageModels: autoRoutingEnabled() ? operatorLanguageModels() : {},
		// Auto picks again inside a turn its first choice did not answer (autoRepickGate.ts).
		autoRepickEnabled: autoRoutingEnabled() && autoRepickEnabled(),
		// How long Auto waits on each listed model's first word, so the live log can say a model is slow to start
		// before that wait runs out. Empty while the re-pick is off.
		autoRepickWaitMs:
			autoRoutingEnabled() && autoRepickEnabled()
				? Object.fromEntries(models.filter((m) => !m.unlisted).map((m) => [m.id, autoRepickGiveUpFor(m.id)]))
				: {},
		// Auto's hosted draft read (clefRoutingGate.ts). Off: the draft is read in the browser only.
		clefRoutingEnabled: autoRoutingEnabled() && clefRoutingEnabled(),
		// Where the evaluation is offered; the page and API check the same flag themselves.
		humanEvalEnabled: humanEvalEnabled(),
		// Sidebar "Files" entry — same per-user gate as /chat/storage itself.
		storageViewEnabled: custodialStorageAllowed,
		// The same cap parseRequest enforces, so the composer can refuse locally instead of
		// rendering the message as sent and then rolling it back.
		messageLengthLimit: usageLimits?.messageLength ?? null,
		// The composer's "deleted N days after they start" line and the per-chat countdown, on with the
		// same deployment flag the daily sweep reads; null while expiry is off.
		conversationExpiryDays: conversationExpiryEnabled() ? RETENTION_DAYS : null,
	};
}

/** The id of a minor-version sibling the model's own lane asks for in its place, if any. */
export function standIn(model: { id: string; endpoints?: unknown[] }): string | undefined {
	const wire = (model.endpoints?.[0] as { modelId?: string } | undefined)?.modelId;
	return wire && isMinorSibling(model.id, wire) ? wire : undefined;
}

export async function getLayoutModels(_locals: App.Locals): Promise<GETModelsResponse> {
	try {
		const { models: registry } = await import("$lib/chat/server/models");
		// This user's local (LAN/self-hosted) endpoint, if any (localModels.ts) — never merged into the
		// shared registry above, since that array is process-wide; appended here, per-request, so it
		// only ever appears for the user whose DB row it came from.
		const local = await resolveLocalModelsForUser(_locals);
		// Parsed, not just mapped: the schema strips whatever `providers` and `parameters` carry
		// beyond the fields it names.
		const listed = [...registry, ...local]
			.filter((m) => m.unlisted == false)
			.map((model) => ({
				id: model.id,
				name: model.name,
				websiteUrl: model.websiteUrl,
				modelUrl: model.modelUrl,
				datasetName: model.datasetName,
				datasetUrl: model.datasetUrl,
				displayName: model.displayName,
				// Spread, not a plain key: this payload is what /api/v2/models publishes, and a bare
				// `localEndpointKind: undefined` still shows up in Object.keys(), so every catalog
				// model would advertise a field that only a local one can ever have a value for.
				// Present only where it means something.
				...(model.localEndpointKind ? { localEndpointKind: model.localEndpointKind } : {}),
				// A listed sibling answering for this id (modelsCatalog.ts), so the picker can name its version.
				...(standIn(model) ? { answeredBy: standIn(model) } : {}),
				description: model.description,
				knownWeakSpot: knownWeakSpotFor(model.id),
				logoUrl: model.logoUrl,
				providers: model.providers as unknown as Array<
					{ provider: string } & Record<string, unknown>
				>,
				promptExamples: model.promptExamples,
				parameters: model.parameters,
				preprompt: model.preprompt,
				// Per request: the list is shared across visitors, the image answer is not.
				multimodal: modelTakesImagesNow(model),
				multimodalAcceptedMimetypes: modelTakesImagesNow(model)
					? model.multimodalAcceptedMimetypes
					: undefined,
				supportsTools: (model as unknown as { supportsTools?: boolean }).supportsTools ?? false,
				supportsReasoning:
					(model as unknown as { supportsReasoning?: boolean }).supportsReasoning ?? false,
				supportsArtifacts:
					(model as unknown as { supportsArtifacts?: boolean }).supportsArtifacts ?? false,
				unlisted: model.unlisted,
				hasInferenceAPI: model.hasInferenceAPI,
				isRouter: model.isRouter,
			})) satisfies GETModelsResponse;
		return publicModelsSchema.parse(listed) as GETModelsResponse;
	} catch (e) {
		// Any exception here (a malformed catalog entry from a drifted gateway pool, not just a
		// still-booting registry) must not look like "no models configured", so log it like every other
		// registry failure in this file's sibling module (models.ts's ensureModelsReady) does.
		logger.error(e, "[models] getLayoutModels failed; returning an empty list");
		void captureServerException(e);
		return [] as GETModelsResponse;
	}
}

export function getLayoutUser(locals: App.Locals): LayoutUser {
	return locals.user
		? {
				id: locals.user._id.toString(),
				name: locals.user.name,
				username: locals.user.username,
				avatarUrl: locals.user.avatarUrl,
				email: locals.user.email,
				isAdmin: locals.user.isAdmin ?? false,
				isEarlyAccess: locals.user.isEarlyAccess ?? false,
			}
		: null;
}

export async function getLayoutSettings(locals: App.Locals): Promise<LayoutSettings> {
	if (!locals.user?._id && !locals.sessionId) {
		return normalizeLayoutSettings({
			welcomeModalSeen: false,
			welcomeModalSeenAt: null,
			activeModel: DEFAULT_SETTINGS.activeModel,
			streamingMode: resolveStreamingMode({}),
			directPaste: DEFAULT_SETTINGS.directPaste,
			hapticsEnabled: DEFAULT_SETTINGS.hapticsEnabled,
			hidePromptExamples: DEFAULT_SETTINGS.hidePromptExamples,
			customPrompts: {},
			customPromptsEnabled: {},
			multimodalOverrides: {},
			artifactsOverrides: {},
			reasoningEffortOverrides: {},
			reasoningOverrides: {},
			billingOrganization: undefined,
		});
	}

	const settings = await collections.settings.findOne(authCondition(locals));

	// Validate against THIS user's effective registry (catalog + their own local endpoint, if any) —
	// the bare global validModelIdSchema alone would reset a valid `local:*` selection back to the
	// default every time this loads, since a per-user model never appears in the shared `models` array.
	// Only once a registry has been published. While the model provider is unreachable the registry is
	// empty and there is no default to reset to, so a saved pick is left as it is rather than the load
	// throwing on `defaultModel.id`.
	const canServe = defaultModel !== undefined;
	const effectiveValidModelIdSchema = await getEffectiveValidModelIdSchema(locals);
	if (
		canServe &&
		settings &&
		!effectiveValidModelIdSchema.safeParse(settings?.activeModel).success
	) {
		// A saved model that was replaced on the picker becomes its successor; any other becomes the default.
		const next = servedSuccessor(settings.activeModel, models.map((m) => m.id)) ?? defaultModel.id;
		settings.activeModel = next;
		await collections.settings.updateOne(authCondition(locals), {
			$set: { activeModel: next },
		});
	}

	if (
		canServe &&
		settings?.activeModel &&
		models.find((m) => m.id === settings?.activeModel)?.unlisted === true
	) {
		settings.activeModel = defaultModel.id;
		await collections.settings.updateOne(authCondition(locals), {
			$set: { activeModel: defaultModel.id },
		});
	}

	const streamingMode = resolveStreamingMode(settings ?? {});

	return normalizeLayoutSettings({
		welcomeModalSeen: !!settings?.welcomeModalSeenAt,
		welcomeModalSeenAt: settings?.welcomeModalSeenAt ?? null,
		activeModel: settings?.activeModel ?? DEFAULT_SETTINGS.activeModel,
		streamingMode,
		directPaste: settings?.directPaste ?? DEFAULT_SETTINGS.directPaste,
		hapticsEnabled: settings?.hapticsEnabled ?? DEFAULT_SETTINGS.hapticsEnabled,
		hidePromptExamples: settings?.hidePromptExamples ?? DEFAULT_SETTINGS.hidePromptExamples,
		customPrompts: settings?.customPrompts ?? {},
		customPromptsEnabled: settings?.customPromptsEnabled ?? {},
		multimodalOverrides: config.isHuggingChat ? {} : (settings?.multimodalOverrides ?? {}),
		artifactsOverrides: settings?.artifactsOverrides ?? {},
		reasoningEffortOverrides: settings?.reasoningEffortOverrides ?? {},
		reasoningOverrides: config.isHuggingChat ? {} : (settings?.reasoningOverrides ?? {}),
		billingOrganization: settings?.billingOrganization ?? undefined,
		tone: settings?.tone ?? undefined,
		answerLength: settings?.answerLength ?? undefined,
		suggestions: settings?.suggestions ?? undefined,
		answerLanguage: settings?.answerLanguage ?? undefined,
		plainLanguage: settings?.plainLanguage ?? undefined,
		answerFormat: settings?.answerFormat ?? undefined,
		emojis: settings?.emojis ?? undefined,
		showServing: settings?.showServing ?? undefined,
		selfReferenceAsPerson: settings?.selfReferenceAsPerson ?? undefined,
		searchPastChats: settings?.searchPastChats ?? undefined,
		agentAskEveryStep: settings?.agentAskEveryStep ?? undefined,
	});
}

/** A team workspace lists its own conversations. a former workspace (left or
 *  deleted) lists its own too, and Personal lists only chats from no workspace. A null scope lists
 *  everything. */
function workspaceListFilter(scope: WorkspaceScope): Record<string, unknown> {
	if (!scope) return {};
	if (scope.current) return { organizationId: scope.current.id };
	if (scope.viewingFormer) return formerWorkspaceFilter(scope.viewingFormer);
	const leftIds = scope.former.filter((w) => w.kind === "left").map((w) => w.id);
	const notIn = [...scope.memberOrgIds, ...leftIds];
	return {
		...(notIn.length ? { organizationId: { $nin: notIn } } : {}),
		...(scope.former.some((w) => w.kind === "deleted")
			? { formerWorkspaceId: { $exists: false } }
			: {}),
	};
}

/** Where the archived list left off: the last row the person has. */
export interface ArchivedCursor {
	updatedAt: Date;
	id: string;
}

export async function getLayoutConversations(
	locals: App.Locals,
	page = 0,
	scope: WorkspaceScope = null,
	/** `archived` lists the chats Settings → Archived chats holds instead of the sidebar's. */
	view: "active" | "archived" = "active",
	/** The archived list pages by cursor: unarchiving or deleting a row shifts every offset behind it, so
	 *  "the next page" is the rows strictly after the last one the person has. `page` is ignored there. */
	before?: ArchivedCursor,
	/** Only the chats carrying this tag id: the sidebar's tag filter. */
	tag?: string,
	/** Only the chats in this folder id: the sidebar's chosen folder. Without it, or a tag, the sidebar's
	 *  list holds only the chats in no folder, as a folder's chats show under the folder instead. */
	folder?: string
): Promise<{ conversations: LayoutConversationRow[]; hasMore: boolean }> {
	if (!locals.user?._id && !locals.sessionId) {
		return { conversations: [], hasMore: false };
	}

	const pageSize = CONV_NUM_PER_PAGE;
	const where = {
		...authCondition(locals),
		...workspaceListFilter(scope),
		archived: view === "archived",
		// A temporary chat is in no list, archived or not.
		temporary: false,
		...(tag ? { tags: tag } : {}),
		...(folder ? { folderId: folder } : view === "active" && !tag ? { folderId: { $exists: false } } : {}),
	};
	type Row = Pick<
		Conversation,
		"_id" | "title" | "sealedTitle" | "sealedTitleRev" | "updatedAt" | "model" | "pinned" | "tags" | "folderId"
	>;
	const projection = {
		title: 1,
		sealedTitle: 1,
		sealedTitleRev: 1,
		updatedAt: 1,
		model: 1,
		pinned: 1,
		tags: 1,
		folderId: 1,
	} as const;
	let convs: Row[];
	if (view === "archived") {
		// Newest first, ties broken by id, so the order is total and a cursor names one place in it.
		const read = (extra: Record<string, unknown>) =>
			collections.conversations
				.find({ ...where, ...extra })
				.project<Row>(projection)
				.sort({ updatedAt: -1, _id: -1 })
				.limit(pageSize + 1)
				.toArray();
		if (!before) convs = await read({});
		else {
			// Rows sharing the cursor's millisecond come first (their ids are lower), then strictly older ones.
			const sameInstant = await read({ updatedAt: before.updatedAt, _id: { $lt: new ObjectId(before.id) } });
			const older = sameInstant.length > pageSize ? [] : await read({ updatedAt: { $lt: before.updatedAt } });
			convs = [...sameInstant, ...older].slice(0, pageSize + 1);
		}
	} else {
		convs = await collections.conversations
			.find(where)
			.project<Row>(projection)
			// Pinned chats head the list on page 0, so a pin is never stranded behind an infinite-scroll page.
			.sort({ pinned: -1, updatedAt: -1 })
			.skip(page * pageSize)
			.limit(pageSize + 1)
			.toArray();
	}

	const hasMore = convs.length > pageSize;
	const conversations = (hasMore ? convs.slice(0, pageSize) : convs).map((conv) => ({
		_id: conv._id,
		id: conv._id,
		title: conv.title,
		...(conv.sealedTitle ? { sealedTitle: conv.sealedTitle, sealedTitleRev: conv.sealedTitleRev } : {}),
		updatedAt: conv.updatedAt,
		model: conv.model,
		modelId: conv.model,
		pinned: conv.pinned === true,
		tags: conv.tags ?? [],
		...(conv.folderId ? { folderId: conv.folderId } : {}),
	}));

	return { conversations, hasMore };
}

export function mapConversationsForSidebar(
	rawConversations: LayoutConversationRow[],
	defaultModelId?: string
): ConvSidebar[] {
	return rawConversations.map((conv) => {
		const trimmedTitle = conv.title.trim();
		return {
			id: conv._id.toString(),
			title: trimmedTitle,
			...(conv.sealedTitle ? { sealedTitle: conv.sealedTitle, sealedTitleRev: conv.sealedTitleRev } : {}),
			model: conv.model ?? defaultModelId,
			updatedAt: new Date(conv.updatedAt),
			pinned: conv.pinned === true,
			tags: conv.tags ?? [],
			...(conv.folderId ? { folderId: conv.folderId } : {}),
		} satisfies ConvSidebar;
	});
}

export async function getLayoutConversationsForSidebar(
	locals: App.Locals,
	page = 0,
	defaultModelId?: string,
	scope: WorkspaceScope = null
): Promise<ConvSidebar[]> {
	const { conversations } = await getLayoutConversations(locals, page, scope);
	return mapConversationsForSidebar(conversations, defaultModelId);
}

export function normalizeLayoutSettings(settings: LayoutSettings): LayoutSettings {
	return {
		...settings,
		welcomeModalSeenAt: settings.welcomeModalSeenAt
			? new Date(settings.welcomeModalSeenAt)
			: null,
	};
}

export type PublicConfigKey = keyof typeof publicEnv;
