import type {
  AgentKey,
  AgentStatus,
  AttachmentRef,
  BootstrapData,
  Message,
  NotificationItem,
  ProcessStep,
  Session,
  Settings
} from './types'

export const IPC = {
  // requests (renderer -> main, invoke)
  appBootstrap: 'app:getBootstrap',
  appProvenance: 'app:provenance',
  authLogin: 'auth:login',
  authRegister: 'auth:register',
  authGetRemembered: 'auth:getRemembered',
  authClearRemembered: 'auth:clearRemembered',
  authLogout: 'auth:logout',
  sessionList: 'session:list',
  sessionCreate: 'session:create',
  sessionRename: 'session:rename',
  sessionPin: 'session:pin',
  sessionDelete: 'session:delete',
  sessionBranch: 'session:branch',
  sessionSetModel: 'session:setModel',
  sessionSetMode: 'session:setMode',
  sessionSetWorkDir: 'session:setWorkDir',
  messageList: 'message:list',
  chatSend: 'chat:send',
  chatStop: 'chat:stop',
  chatRegenerate: 'chat:regenerate',
  chatClear: 'chat:clear',
  agentHealthCheck: 'agent:healthCheck',
  agentProbe: 'agent:probe',
  agentInstall: 'agent:install',
  notifyList: 'notify:list',
  notifyMarkRead: 'notify:markRead',
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  exportMarkdown: 'export:markdown',
  statsOverview: 'stats:overview',
  dialogPickFiles: 'dialog:pickFiles',
  dialogPickImages: 'dialog:pickImages',
  dialogPickDirectory: 'dialog:pickDirectory',
  dialogPickDirectories: 'dialog:pickDirectories',
  dialogPickImage: 'dialog:pickImage',
  customModelTest: 'customModel:test',
  appUpdateCheck: 'app:updateCheck',
  appUpdateDownload: 'app:updateDownload',
  appCleanupLogs: 'app:cleanupLogs',
  appExportDiagnostics: 'app:exportDiagnostics',
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggleMaximize',
  windowClose: 'window:close',
  windowSetLoginHeight: 'window:setLoginHeight',
  appOpenPath: 'app:openPath',
  appOpenExternal: 'app:openExternal',
  appShareWechat: 'app:shareWechat',
  appWechatPoll: 'app:wechatPoll',
  appWechatOpen: 'app:wechatOpen',
  wechatPasteSend: 'wechat:pasteSend',
  wechatCloseHelper: 'wechat:closeHelper',
  cloudStatus: 'cloud:status',
  cloudLogin: 'cloud:login',
  cloudRegister: 'cloud:register',
  cloudLogout: 'cloud:logout',
  cloudTeams: 'cloud:teams',
  cloudCreateTeam: 'cloud:createTeam',
  cloudMembers: 'cloud:members',
  cloudAddMember: 'cloud:addMember',
  cloudCreateInvite: 'cloud:createInvite',
  cloudAcceptInvite: 'cloud:acceptInvite',
  cloudTeamSessions: 'cloud:teamSessions',
  cloudShareSession: 'cloud:shareSession',
  cloudTeamSession: 'cloud:teamSession',
  cloudCreateShare: 'cloud:createShare',
  cloudRevokeShare: 'cloud:revokeShare',
  cloudComments: 'cloud:comments',
  cloudAddComment: 'cloud:addComment',
  cloudSyncNow: 'cloud:syncNow',
  cloudSyncPush: 'cloud:syncPush',
  cloudSyncPull: 'cloud:syncPull',
  cloudSubscribeComments: 'cloud:subscribeComments',
  cloudUnsubscribeComments: 'cloud:unsubscribeComments',
  cloudUploadFile: 'cloud:uploadFile',
  cloudSyncState: 'cloud:syncState',
  cloudAudit: 'cloud:audit',
  cloudKbList: 'cloud:kbList',
  cloudKbSave: 'cloud:kbSave',
  cloudKbDelete: 'cloud:kbDelete',
  cloudKbSearch: 'cloud:kbSearch',
  cloudKbVersions: 'cloud:kbVersions',
  cloudKbVersion: 'cloud:kbVersion',
  cloudKbRestore: 'cloud:kbRestore',
  cloudKbPolicy: 'cloud:kbPolicy',
  workflowList: 'workflow:list',
  workflowSave: 'workflow:save',
  workflowDelete: 'workflow:delete',
  workflowRun: 'workflow:run',
  workflowRuns: 'workflow:runs',
  workflowCancel: 'workflow:cancel',
  workflowApprove: 'workflow:approve',
  workflowRollback: 'workflow:rollback',
  workflowExportReport: 'workflow:exportReport',
  workflowExportStep: 'workflow:exportStep',
  workflowDownloadArtifact: 'workflow:downloadArtifact',
  workflowExportDocs: 'workflow:exportDocs',
  workflowExportTemplate: 'workflow:exportTemplate',
  workflowImportTemplate: 'workflow:importTemplate',
  botList: 'bot:list',
  botGetWorkDir: 'bot:getWorkDir',
  botSetWorkDir: 'bot:setWorkDir',
  botGetConfig: 'bot:getConfig',
  botSetModel: 'bot:setModel',
  botSetMode: 'bot:setMode',
  botGroupsList: 'bot:groupsList',
  botGroupCreate: 'bot:groupCreate',
  botGroupRename: 'bot:groupRename',
  botGroupDelete: 'bot:groupDelete',
  botGroupSetCollapsed: 'bot:groupSetCollapsed',
  botTaskMove: 'bot:taskMove',
  botTaskDelete: 'bot:taskDelete',
  botSend: 'bot:send',
  botStop: 'bot:stop',
  releaseHistory: 'release:history',
  releaseInspect: 'release:inspect',
  releaseStart: 'release:start',
  releaseCancel: 'release:cancel',
  releasePause: 'release:pause',
  releaseResume: 'release:resume',
  groupList: 'group:list',
  groupGet: 'group:get',
  groupCreate: 'group:create',
  groupDelete: 'group:delete',
  groupSetFavorite: 'group:setFavorite',
  groupPickAttachments: 'group:pickAttachments',
  groupSend: 'group:send',
  groupStop: 'group:stop',
  groupSummary: 'group:summary',
  groupAddMember: 'group:addMember',
  groupRemoveMember: 'group:removeMember',
  groupSetMode: 'group:setMode',
  kbList: 'kb:list',
  kbAdd: 'kb:add',
  kbImport: 'kb:import',
  kbDelete: 'kb:delete',
  kbGet: 'kb:get',
  kbSearch: 'kb:search',
  kbUpdate: 'kb:update',
  kbImportDir: 'kb:importDir',
  kbPreviewDir: 'kb:previewDir',
  kbExportAll: 'kb:exportAll',
  kbExportMerged: 'kb:exportMerged',
  // events (main -> renderer)
  evtChatStatus: 'evt:chat:status',
  evtChatDelta: 'evt:chat:delta',
  evtChatStep: 'evt:chat:step',
  evtChatDone: 'evt:chat:done',
  evtChatAborted: 'evt:chat:aborted',
  evtSessionChanged: 'evt:session:changed',
  evtSessionRemoved: 'evt:session:removed',
  evtAgentStatus: 'evt:agent:status',
  evtNotifyNew: 'evt:notify:new',
  evtNotifyRead: 'evt:notify:read',
  evtCloudComment: 'evt:cloud:comment',
  evtCloudSyncState: 'evt:cloud:syncState',
  evtWorkflowProgress: 'evt:workflow:progress',
  evtWorkflowDone: 'evt:workflow:done',
  evtReleaseProgress: 'evt:release:progress',
  evtGroupChat: 'evt:group:chat',
  evtGroupTyping: 'evt:group:typing',
  evtBot: 'evt:bot:task',
  evtUpdateProgress: 'evt:update:progress'
} as const

export interface ChatStatusPayload {
  sessionId: string
  messageId: string
  status: string
  phase?: string
}
export interface ChatDeltaPayload {
  sessionId: string
  messageId: string
  delta: string
  seq: number
}
export interface ChatStepPayload {
  sessionId: string
  messageId: string
  step: ProcessStep
}
export interface ChatDonePayload {
  sessionId: string
  messageId: string
  status: 'success' | 'error' | 'stopped' | 'interrupted'
  thinkCount: number
  callCount: number
  durationMs: number
  errorMsg?: string
  content?: string
  steps?: ProcessStep[]
}
export interface ChatAbortedPayload {
  sessionId: string
  messageId: string
  thinkCount: number
  callCount: number
  durationMs: number
  content: string
  steps: ProcessStep[]
}
export interface NotifyReadPayload {
  unread: number
}

export interface IpcEvents {
  [IPC.evtChatStatus]: ChatStatusPayload
  [IPC.evtChatDelta]: ChatDeltaPayload
  [IPC.evtChatStep]: ChatStepPayload
  [IPC.evtChatDone]: ChatDonePayload
  [IPC.evtChatAborted]: ChatAbortedPayload
  [IPC.evtSessionChanged]: Session
  [IPC.evtSessionRemoved]: { id: string }
  [IPC.evtAgentStatus]: AgentStatus
  [IPC.evtNotifyNew]: { item: NotificationItem; unread: number }
  [IPC.evtNotifyRead]: NotifyReadPayload
  [IPC.evtCloudComment]: import('./types').CloudComment
  [IPC.evtCloudSyncState]: import('./types').CloudSyncState
  [IPC.evtWorkflowProgress]: import('./types').WorkflowRun
  [IPC.evtWorkflowDone]: import('./types').WorkflowRun
  [IPC.evtReleaseProgress]: import('./types').ReleaseRecord
  [IPC.evtGroupChat]: import('./types').GroupChat
  [IPC.evtGroupTyping]: import('./types').GroupChatTypingPayload
  [IPC.evtBot]: import('./types').BotTask
}

export interface SessionCreateReq {
  agentKey: AgentKey
  title?: string
}
export interface SendReq {
  sessionId: string
  text: string
  attachments?: AttachmentRef[]
  model?: string
  mode?: string
}
export interface RegenerateReq {
  sessionId: string
  messageId: string
}
export interface MessageListReq {
  sessionId: string
  beforeSeq?: number
  limit?: number
}
export interface BranchReq {
  sessionId: string
  messageId: string
}

export interface RendererApi {
  invoke: <T = unknown>(channel: string, payload?: unknown) => Promise<T>
  on: <T = unknown>(event: string, handler: (payload: T) => void) => () => void
}

export type {
  AgentStatus,
  BootstrapData,
  Message,
  NotificationItem,
  Session,
  Settings
}
