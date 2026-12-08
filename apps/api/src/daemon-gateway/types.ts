export interface TeamWorkspaceInfo {
  id: string;
  name: string;
}

export interface TeamRepoData {
  url: string;
  description?: string;
  ref?: string;
}

export interface TeamRuntimeRegistrationInput {
  name: string;
  type: string;
  version?: string;
  status?: string;
  profile_id?: string;
  runtime_mode?: string;
}

export interface TeamFailedProfileInput {
  profile_id: string;
  command_name: string;
  reason: string;
}

export interface TeamRegisterRequest {
  workspace_id: string;
  daemon_id: string;
  legacy_daemon_ids?: string[];
  device_name?: string;
  cli_version?: string;
  launched_by?: string;
  runtimes?: TeamRuntimeRegistrationInput[];
  failed_profiles?: TeamFailedProfileInput[];
}

export interface TeamRegisteredRuntime {
  id: string;
  name: string;
  provider: string;
  status: string;
  profile_id?: string;
}

export interface TeamRegisterResponse {
  runtimes: TeamRegisteredRuntime[];
  repos: TeamRepoData[];
  repos_version: string;
  settings?: Record<string, unknown>;
  ca_certs?: string;
}

export interface TeamDeregisterRequest {
  runtime_ids: string[];
  offline_reasons?: Record<
    string,
    { code?: string; detail?: string; repair?: string; installing?: boolean }
  >;
}

export interface TeamHeartbeatRequest {
  runtime_id: string;
  supports_batch_import?: boolean;
  supports_queued_update?: boolean;
}

export interface TeamHeartbeatAck {
  runtime_id: string;
  status: "ok" | "runtime_gone";
  server_capabilities?: string[];
  runtime_gone?: boolean;
  pending_update?: { id: string; target_version: string; deferrable?: boolean };
  pending_model_list?: { id: string };
  pending_local_skills?: { id: string };
  pending_local_skill_import?: { id: string; skill_key: string };
  pending_local_skill_imports?: Array<{ id: string; skill_key: string }>;
}

export interface TeamClaimRequest {
  daemon_id?: string;
  runtime_ids: string[];
  max_tasks?: number;
  force_recheck_runtime_ids?: string[];
  held_task_ids?: string[];
}

export interface TeamSkillFileData {
  path: string;
  content: string;
}

export interface TeamSkillData {
  id: string;
  name: string;
  description?: string;
  content: string;
  files?: TeamSkillFileData[];
  hash?: string;
}

export interface TeamSkillRefData {
  id: string;
  name: string;
  hash: string;
  size?: number;
}

export interface TeamAgentData {
  id: string;
  name: string;
  instructions?: string;
  model?: string;
  thinking_level?: string;
  service_tier?: string;
  custom_env?: Record<string, string>;
  custom_args?: string[];
  mcp_config?: Record<string, unknown>;
  skills?: TeamSkillData[];
  skill_refs?: TeamSkillRefData[];
  disabled_runtime_skills?: string[];
}

export interface TeamProjectResourceData {
  id: string;
  resource_type: string;
  resource_ref: Record<string, unknown>;
  label?: string;
}

export interface TeamPluginHookTool {
  installation_id: string;
  hook_key: string;
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface TeamTaskPayload {
  id: string;
  agent_id: string;
  runtime_id: string;
  issue_id: string;
  workspace_id: string;
  workspace_slug?: string;
  issue_identifier?: string;
  start_claim_supported: boolean;
  dispatched_at: string;
  auth_token: string;
  remote_mcp_daemon_token?: string;
  plugin_hook_tools?: TeamPluginHookTool[];
  workspace_context?: string;
  thread_name?: string;
  agent: TeamAgentData;
  model_override?: string;
  repos?: TeamRepoData[];
  project_id?: string;
  project_title?: string;
  project_description?: string;
  project_resources?: TeamProjectResourceData[];
  docs_enabled?: boolean;
  prior_session_id?: string;
  prior_work_dir?: string;
  chat_session_id: string;
  chat_type?: "p2p" | "group" | "";
  chat_message: string;
  chat_skill_message?: string;
  chat_resume_message?: string;
}

export interface TeamClaimResponse {
  tasks: TeamTaskPayload[];
  claim_poll_hint_supported?: boolean;
  next_deferred_task_after_ms?: number;
  force_rechecked_runtime_ids?: string[];
}

export interface TeamStartRequest {
  runtime_id?: string;
  capabilities?: string[];
  dispatched_at?: string;
}

export interface TeamStartResponse {
  status: "ok";
  supplement_capability?: string;
  process_cleanup_capability?: string;
}

export interface TeamTaskMessage {
  call_id?: string;
  seq: number;
  type: "text" | "thinking" | "tool_use" | "tool_result" | "error" | string;
  tool?: string;
  content?: string;
  input?: Record<string, unknown>;
  output?: string;
  created_at?: string;
  output_truncated?: boolean;
}

export interface TeamUsageEntry {
  provider?: string;
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost_usd_ticks?: number;
}

export interface TeamCompleteRequest {
  output?: string;
  branch_name?: string;
  session_id?: string;
  work_dir?: string;
  durable_work_dir?: string;
  session_rollout_missing?: boolean;
  retired_session_id?: string;
}

export interface TeamFailRequest {
  error: string;
  session_id?: string;
  work_dir?: string;
  durable_work_dir?: string;
  failure_reason?: string;
  branch_name?: string;
  session_rollout_missing?: boolean;
  retired_session_id?: string;
  no_tool_calls_started?: boolean;
}

export interface TeamCancelAckRequest {
  process_cleanup_confirmed?: boolean;
  branch_name?: string;
  durable_work_dir?: string;
  error_message?: string;
  failure_reason?: string;
  retired_session_id?: string;
}

export interface TeamWsEnvelope {
  type: string;
  payload?: unknown;
}

export interface TeamWsRPCRequest {
  request_id: string;
  method: string;
  body?: unknown;
  timeout_ms?: number;
}

export interface TeamWsRPCResponse {
  request_id: string;
  status: number;
  body?: unknown;
  error?: string;
}

export const TEAM_WS_EVENTS = {
  HEARTBEAT: "daemon:heartbeat",
  HEARTBEAT_ACK: "daemon:heartbeat_ack",
  RPC_REQUEST: "daemon:rpc_request",
  RPC_RESPONSE: "daemon:rpc_response",
  TASK_AVAILABLE: "daemon:task_available",
  TASK_SUPPLEMENT_AVAILABLE: "daemon:task_supplement_available",
  RUNTIME_PROFILES_CHANGED: "daemon:runtime_profiles_changed",
  WORKSPACES_CHANGED: "daemon:workspaces_changed",
  PENDING_WORK: "daemon:pending_work",
} as const;

export const TEAM_CAPABILITY_RPC_V1 = "rpc-v1";
export const TEAM_CAPABILITY_TASK_SUPPLEMENT_V1 = "task-supplement-v1";
export const TEAM_CAPABILITY_PI_CLEANUP_V1 = "pi-process-cleanup-v1";
export const TEAM_CAPABILITY_MUSEAPP_CLEANUP_V1 = "museapp-process-cleanup-v1";
