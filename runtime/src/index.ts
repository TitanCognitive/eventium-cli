/**
 * `@eventium/agent-runtime` — the shared agent runtime behind the Eventium CLI
 * and Eventium for VS Code.
 *
 * The runtime has no UI. It emits a typed {@link AgentEvent} stream and the
 * surfaces render it: the CLI to a terminal, the extension to a webview and
 * VS Code's native diff view. Nothing under `src/` may import a TTY or editor
 * module — `test/no-ui-imports.test.ts` fails the build if anything does.
 *
 * ```ts
 * const runtime = await createRuntime({
 *   workspaceRoot: process.cwd(),
 *   transport: new EventiumGatewayTransport({ apiKey }),
 *   model: 'claude-opus-5',
 *   client: { name: 'eventium-cli', version: '0.1.0', surface: 'cli' },
 *   permissionMode: 'standard',
 *   prompter: askTheUser,
 * });
 *
 * for await (const event of runtime.loop.run({ instruction })) {
 *   render(event);
 * }
 * ```
 */

export * from './types.js';
export * from './oauth.js';
export * from './execution-credential.js';
export * from './account-scope.js';

export {
  ATLAS_ENTITLEMENT_UNSPECIFIED,
  PLAN_LIMITS_NOT_CONFIGURED,
  CLIENT_SYNTHESISED_CODES,
  CancelledError,
  EventiumRuntimeError,
  AUTHORIZATION_REASON_CODES,
  GATEWAY_ERROR_CODES,
  PERMANENT_CODES,
  PermissionDeniedError,
  RETRYABLE_STATUSES,
  WorkspaceBoundaryError,
  backoffMs,
  isRetryableConnectionError,
  isRetryableStatus,
  normaliseGatewayError,
  parseRetryAfter,
  quotaAdvice,
  quotaDetail,
  refusalClass,
  NOT_PERMITTED_CODES,
  NO_ALLOWANCE_CODES,
  type ErrorDialect,
  type NormaliseErrorInput,
  type QuotaDetail,
  type QuotaKind,
  type RefusalClass,
} from './errors.js';

export {
  ENV_API_KEY,
  ENV_BASE_URL,
  PRODUCTION_BASE_URL,
  credentialKey,
  portalKeysUrl,
  resolveBaseUrl,
  sameOrigin,
  type ResolveBaseUrlOptions,
  type ResolvedEndpoint,
} from './config.js';

export {
  DENIED_PATH_PATTERNS,
  DEFAULT_IGNORED_DIRECTORIES,
  isDeniedPath,
  isIgnoredPath,
  normaliseRoot,
  resolveInWorkspace,
  toPosix,
  type ResolvedPath,
} from './workspace/paths.js';

export {
  PermissionEngine,
  globToRegExp as permissionGlobToRegExp,
  isAlwaysAskRisk,
  rememberKey,
  type PermissionEngineOptions,
  type PermissionRule,
} from './permissions/engine.js';

export { ToolRegistry, formatIssues, validateInput, type ValidationIssue } from './tools/registry.js';
export {
  applyPatchTool,
  editFileTool,
  fileTools,
  listDirTool,
  readFileTool,
  writeFileTool,
} from './tools/fs.js';
export { globSearchTool, grepSearchTool, searchTools } from './tools/search.js';
export { shellTool } from './tools/shell.js';
export {
  gitBranchTool,
  gitCommitTool,
  gitDiffTool,
  gitLogTool,
  gitStatusTool,
  gitTools,
} from './tools/git.js';
export {
  detectProjectTool,
  detectProjects,
  runTestsTool,
  testTools,
  type ProjectKind,
} from './tools/tests.js';

export {
  buildPatch,
  diffFile,
  renderPatch,
  renderUnifiedDiff,
  splitLines,
  summarisePatch,
  type DiffHunk,
  type FileDiff,
  type MultiFilePatch,
} from './diff/unified.js';

export {
  EventiumGatewayTransport,
  MODELS_PATH,
  TURN_PATH,
  readAllowance,
  type GatewayTransportOptions,
  type RequestTrace,
} from './transport/gateway.js';
export { authorizationAdvice } from './advice.js';
export { resolveDefaultModel, defaultModelId } from './models.js';
export {
  AUTO_MODEL_LABEL,
  MANAGED_FUNDING_LABEL,
  MODEL_MEMORY_NOTE,
  UNCLASSIFIED_LABEL,
  describeUnavailable,
  modelCertificationLabel,
  modelDisplayName,
  modelFacts,
  modelFundingLabel,
  modelWorkloadLabel,
  normaliseModelChoice,
  describeAllowance,
  subagentPoolSize,
} from './model-presentation.js';
export { createSubtaskTool, SUBTASK_TOOL_NAME } from './agent/subtask.js';
export {
  SessionChanges,
  applyRevert,
  planRevert,
  type ChangedFile,
  type RevertAction,
  type RevertFileOps,
  type RevertOutcome,
} from './session/changes.js';
export {
  saveBaseline,
  loadBaselines,
  clearBaselines,
  baselineDirectory,
} from './session/baselines.js';
export { reconstructBefore } from './diff/reconstruct.js';
export {
  memoryTools,
  memoryCredential,
  MEMORY_MCP_URL,
  MEMORY_TOOL_NAMES,
  type MemoryToolsResult,
} from './memory/tools.js';

export {
  EXTERNAL_ACCESS_PATH,
  EXTERNAL_ACCESS_PORTAL_URL,
  EXTERNAL_ACCESS_REACHABILITY_NOTE,
  EXTERNAL_ACCESS_SCHEMA,
  ExternalAccessRefusal,
  diagnoseExternalAccess,
  enableExternalAccess,
  readExternalAccess,
  revokeExternalAccess,
  type ExternalAccessDiagnosis,
  type ExternalAccessGrant,
  type ExternalAccessOptions,
  type ExternalAccessState,
} from './developer-access.js';

export {
  INGEST_SKIP_REASONS,
  closedTemplateViolation,
  describeOutcome,
  ingestOutcome,
  isMeaningfulOutcome,
  type ExecutionOutcome,
  type IngestOptions,
  type IngestResult,
  type IngestSkipReason,
  type StoreArgs,
  type StoreInvoker,
} from './memory/ingest.js';

export {
  RECALL_LIMIT,
  RECALL_NOT_ATTEMPTED,
  UNGROUNDED_REMEDIES,
  groundingBlock,
  parseRecalledFacts,
  recallProjectContext,
  type GroundedOutcome,
  type GroundingOutcome,
  type RecallInvoker,
  type RecallOptions,
  type UngroundedOutcome,
  type UngroundedReason,
  type UnknownOutcome,
} from './memory/recall.js';
export {
  authorizationHeaders,
  isCredentialKindRefused,
  type CredentialKind,
} from './transport/credentials.js';
export { ScriptedTransport, type ScriptedTurn, type ScriptedTransportOptions } from './transport/scripted.js';
export { readSSE, type SSEMessage } from './transport/sse.js';

export {
  CompositeAuditSink,
  FileAuditSink,
  MemoryAuditSink,
  NullAuditSink,
  REDACTED,
  mask,
  redact,
  type AuditRecord,
  type AuditSink,
} from './audit/log.js';

export {
  SessionStore,
  defaultSessionRoot,
  deriveTitle,
  workspaceKey,
  type SessionStoreOptions,
  lastModelTurnOfRequest,
  requestOfModelTurn,
  requestInstruction,
  requestAttachmentBlock,
  prepareRegenerate,
  sessionRequests,
} from './session/store.js';

// Only the preference symbols here; `buildSystemPrompt` and `PromptContext`
// are already exported below, and re-exporting them is a duplicate identifier
// rather than a convenience.
export {
  toObservation,
  type ObservedSession,
  type SurfaceObservation,
} from './session/observation.js';

export {
  FEEDBACK_EVENT,
  FEEDBACK_RATINGS,
  MAX_FEEDBACK_NOTE,
  isFeedbackRating,
  readFeedback,
  recordFeedback,
  type FeedbackEntry,
  type FeedbackRating,
} from './session/feedback.js';

export {
  MAX_CUSTOM_INSTRUCTIONS,
  RESPONSE_STYLES,
  type ResponseStyle,
} from './agent/prompt.js';

export {
  ANNEX_ABSENT,
  EXECUTION_LOCUS,
  continuity,
  continuityForResume,
  describeContinuity,
  toPortable,
  type ContinuityContext,
  type ContinuityLevel,
  type ContinuitySurface,
  type ContinuityVerdict,
  type ExecutionLocus,
  type MachineLocalAnnex,
  type PortableSession,
} from './session/portable.js';

export {
  McpClient,
  PROTOCOL_VERSION as MCP_PROTOCOL_VERSION,
  wrapMcpTool,
  type McpClientOptions,
  type McpToolDescriptor,
} from './mcp/client.js';

export {
  MCP_MEMORY_CONTRACT,
  validateToolCall,
  type ToolArgSpec,
  type ToolContract,
  type ValidationResult,
} from './mcp/tool-contract.js';

export { AgentLoop, type AgentLoopOptions, type RunOptions } from './agent/loop.js';
export {
  PROJECT_INSTRUCTION_FILES,
  buildSystemPrompt,
  type PromptContext,
} from './agent/prompt.js';

export { PLAN_TOOL_NAME, parsePlan, planTool } from './tools/plan.js';
export {
  createWorktree,
  defaultWorktreeRoot,
  generateBranchName,
  listWorktrees,
  removeWorktree,
  repositoryRoot,
  worktreeChanges,
  type CreateWorktreeOptions,
  type RemoveWorktreeOptions,
  type Worktree,
  type WorktreeChanges,
} from './workspace/worktree.js';
export { createRuntime, type CreateRuntimeOptions, type Runtime } from './runtime.js';

export {
  LAPSE_WARNING_SECONDS,
  describeLifetime,
  lapseIsNear,
  secondsUntilLapse,
  tokenExpired,
  tokenLifetime,
  type TokenLifetime,
  type TokenLifetimeInput,
} from './credential-lifetime.js';

export {
  methodNotAllowed,
  routeFamily,
  routeNotServed,
  type RouteFamily,
} from './route-presence.js';

export { VERSION } from './version.js';

export {
  fetchWorkspaces,
  workspaceIdOf,
  type WorkspaceItem,
  type WorkspaceOutcome,
} from './workspaces.js';

export { fetchCollection, type CollectionOutcome } from './collections.js';
export {
  approvalCorrelationKey,
  describeCorrelationFailure,
  sameApproval,
  type ApprovalRef,
} from './approvals.js';
export {
  StreamDedup,
  compareCursorIds,
  isCursorId,
  type EventDisposition,
} from './cursor.js';
export {
  RemoteExecutionView,
  type ExecutionEnding,
  type ExecutionSnapshot,
  type ExecutionStatus,
  type Observation,
  type ReattachHandle,
} from './execution-view.js';
export {
  CANCELLED_CODE,
  classifyRequest,
  reattachDecision,
  terminalWithNullSequence,
  type ClassifiedRequest,
  type ReattachDecision,
  type RequestPresence,
  type RequestStateReport,
} from './request-state.js';
export {
  replaySessionEvents,
  type ReplayOutcome,
  type ReplayReport,
  type ReplayedEvent,
} from './session-events.js';
export {
  cancelRequest,
  describeCancelOutcome,
  type CancelOutcome,
} from './cancel-request.js';
export {
  describeApproval,
  fetchSessionApprovals,
  type ApprovalRow,
  type ApprovalsOutcome,
  type DescribedApproval,
} from './session-approvals.js';
export {
  formatHandle,
  parseHandle,
  type HandleParse,
} from './handle-transfer.js';
export {
  recoverRequest,
  describeRecovery,
  MAX_AFTER_SEQUENCE,
  MAX_RECOVERY_PAGE,
  type RecoveredEvent,
  type RecoveryOutcome,
  type RecoveryReport,
  type RecoveryState,
  type RecoveryTarget,
} from './request-recovery.js';
export {
  describeRemoteOutcome,
  executionLabel,
  type ExecutionLabel,
  type OutcomeVerdict,
  type ViewSeverity,
} from './remote-sessions-view.js';
export {
  describeProjectSessions,
  describeSession,
  fetchProjectSessions,
  reattachable,
  type DiscoveredSession,
  type ProjectSessionRow,
  type ProjectSessionsDocument,
  type ProjectSessionsOutcome,
} from './project-sessions.js';
export {
  createProject,
  createSession,
  listProjects,
  type CreatedSession,
  type CreateProjectOutcome,
  type CreateSessionOutcome,
  type ListProjectsOutcome,
  type ProjectRow,
  type SessionSpec,
} from './remote-session.js';
export {
  mapStreamEvent,
  startRemoteExecution,
  type ApprovalPolicy,
  type RemoteTurnEvent,
  type RemoteTurnRequest,
  type RemoteTurnStart,
  type WorkflowMode,
} from './remote-turn.js';

export {
  bindingFailed,
  bindingVerified,
  fetchProjects,
  repositorySlug,
  type ProjectItem,
  type ProjectOutcome,
  type RepositoryBinding,
} from './projects.js';
export {
  ATTACHMENTS_OPEN,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  attachmentBlock,
  pastedPath,
  readAttachment,
  type Attachment,
  type AttachmentRefusalReason,
  type AttachmentResult,
} from './attachments.js';
export {
  calculateTool,
  evaluateExpression,
  formatNumber,
  timeConvert,
  timeConvertTool,
  timeNow,
  timeNowTool,
  utilityTools,
} from './tools/utility.js';
