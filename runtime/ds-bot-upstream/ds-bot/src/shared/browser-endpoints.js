// Endpoints that an authenticated browser device (`kind === 'browser'`) may call
// over the remote link. Everything not listed here — including all native-unlock
// GATED endpoints, phone pairing, connector/IM/mail/local-agent/computer-use
// management, secret vault controls, provider mutation/probing, and any future
// host endpoint — is refused fail-closed on both the host and the web client.
export const BROWSER_ALLOWED = new Set([
  // Team state, metadata, diagnostics, and read-only views
  'hello', 'state', 'notices', 'avatar', 'models', 'efforts', 'providers',
  'usage', 'usage-summary', 'run-stats', 'update-check',
  'diagnostics', 'diagnostics-log', 'diagnostics-clear',
  // Chat, group chat, attachments, cards, and safe pending-request cancellations
  'chat', 'room-chat', 'send', 'stage-image', 'stage-file',
  'stage-upload-start', 'stage-upload-chunk', 'stage-upload-finish', 'stage-upload-abort',
  'image', 'markdown-image',
  'file-text', 'file-download', 'stop-chat', 'stop-room-work',
  'answer-question', 'dismiss-question', 'view-reply', 'dismiss-view', 'dismiss-blocked',
  'approval-answer', 'btw-delete', 'secret-cancel', 'connector-request-cancel',
  'resume-work', 'cancel-work', 'resume-room-pause',
  // Bot background tasks
  'bot-stop-task',
  // Side questions
  'side-new', 'side-ask', 'side-cancel', 'side-close',
  // Bot and group management
  'create-bot', 'update-bot', 'duplicate-bot', 'delete-bot', 'set-main',
  'create-room', 'update-room', 'delete-room',
  // Folders, workspace, schedules, and memory
  'folders', 'folder-list', 'folder-mkdir', 'team-workspace',
  'schedules', 'schedule-create', 'schedule-delete', 'schedule-pause',
  'memory-view', 'memory-ask', 'memory-add', 'memory-edit', 'memory-forget',
  // Bot browser handoff controls
  'browser-frame', 'browser-takeover', 'browser-give-back', 'browser-stop',
])

/**
 * Whether a device on this platform may call the endpoint. Native platforms (ios,
 * android, macos, windows) have no browser restriction; on the web only the
 * allowlisted endpoints pass — everything else is refused fail-closed by the client
 * gate and the host alike.
 * @param {string} endpoint
 * @param {string | undefined} platformOs - the platform's `Platform.OS`
 */
export const canCallEndpoint = (endpoint, platformOs) => platformOs !== 'web' || BROWSER_ALLOWED.has(endpoint)
