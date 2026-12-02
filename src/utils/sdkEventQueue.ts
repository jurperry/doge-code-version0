import type { UUID } from 'crypto'
import { randomUUID } from 'crypto'
import { getIsNonInteractiveSession, getSessionId } from '../bootstrap/state.js'
import type { SdkWorkflowProgress } from '../types/tools.js'

type TaskStartedEvent = {
  type: 'system'
  subtype: 'task_started'
  task_id: string
  tool_use_id?: string
  description: string
  task_type?: string
  is_background?: boolean
  workflow_name?: string
  prompt?: string
  /** Absolute path of this task's output file. Known at registration, so it
   *  may not exist yet when the event is emitted. */
  output_file?: string
  /** Original command line, for background shell tasks. */
  command?: string
  /** Resolved API model captured when this worker was created. */
  model?: string
  model_selection?: import('./model/agentModelIdentity.js').AgentModelSelection
  agent_id?: string
}

type TaskProgressEvent = {
  type: 'system'
  subtype: 'task_progress'
  task_id: string
  agent_id?: string
  tool_use_id?: string
  description: string
  usage: {
    total_tokens: number
    tool_uses: number
    duration_ms: number
  }
  last_tool_name?: string
  summary?: string
  model?: string
  is_background?: boolean
  /** 长驻任务（in-process 队友）的空闲标记：true=空闲待命（不占用会话）、
   *  false/缺省=在跑。壳侧占用锁（绿圈/防关闭）据 false/缺省判定。 */
  is_idle?: boolean
  // Delta batch of workflow state changes. Clients upsert by
  // `${type}:${index}` then group by phaseIndex to rebuild the phase tree,
  // same fold as collectFromEvents + groupByPhase in PhaseProgress.tsx.
  workflow_progress?: SdkWorkflowProgress[]
}

// Emitted when a foreground agent completes without being backgrounded.
// Drained by drainSdkEvents() directly into the output stream — does NOT
// go through the print.ts XML task_notification parser and does NOT trigger
// the LLM loop. Consumers (e.g. VS Code session.ts) use this to remove the
// task from the subagent panel.
type TaskNotificationSdkEvent = {
  type: 'system'
  subtype: 'task_notification'
  task_id: string
  tool_use_id?: string
  status: 'completed' | 'failed' | 'stopped'
  output_file: string
  summary: string
  usage?: {
    total_tokens: number
    tool_uses: number
    duration_ms: number
  }
}

// Mirrors notifySessionStateChanged. The CCR bridge already receives this
// via its own listener; SDK consumers (scmuxd, VS Code) need the same signal
// to know when the main turn's generator is idle vs actively producing.
// The 'idle' transition fires AFTER heldBackResult flushes and the bg-agent
// do-while loop exits — so SDK consumers can trust it as the authoritative
// "turn is over" signal even when result was withheld for background agents.
type SessionStateChangedEvent = {
  type: 'system'
  subtype: 'session_state_changed'
  state: 'idle' | 'running' | 'requires_action'
}

export type SdkEvent =
  | TaskStartedEvent
  | TaskProgressEvent
  | TaskNotificationSdkEvent
  | SessionStateChangedEvent
  | { type: 'system'; subtype: 'agent_transcript'; agent_id: string; message: import('../types/message.js').Message }
  | { type: 'system'; subtype: 'network_retry_usage'; model: string; usage: Record<string, unknown>; source?: { messageId: string; messageUuid: string } }
  | { type: 'system'; subtype: 'workflow_step_feedback'; task_id: string; workflow_name: string; step_id: string; status: 'completed' | 'failed' | 'stopped'; summary: string }

const MAX_QUEUE_SIZE = 1000
const queue: SdkEvent[] = []
let sdkEventReady: (() => void) | undefined

export function setSdkEventReadyListener(listener: (() => void) | undefined): void {
  sdkEventReady = listener
}

// Optional out-of-band tap for task_* events. The IM remote-control
// client registers one so agent start/completion reaches the bridge in
// BOTH modes — the queue below is headless-only, the tap is not.
let sdkEventTap: ((event: SdkEvent) => void) | undefined

export function setSdkEventTap(tap: ((event: SdkEvent) => void) | undefined): void {
  sdkEventTap = tap
}

export function enqueueSdkEvent(event: SdkEvent): void {
  sdkEventTap?.(event)
  // SDK events are only consumed (drained) in headless/streaming mode.
  // In TUI mode they would accumulate up to the cap and never be read.
  if (!getIsNonInteractiveSession()) {
    return
  }
  if (queue.length >= MAX_QUEUE_SIZE) {
    queue.shift()
  }
  queue.push(event)
  sdkEventReady?.()
}

export function drainSdkEvents(): Array<
  SdkEvent & { uuid: UUID; session_id: string }
> {
  if (queue.length === 0) {
    return []
  }
  const events = queue.splice(0)
  return events.map(e => ({
    ...e,
    uuid: randomUUID(),
    session_id: getSessionId(),
  }))
}

/**
 * Emit a task_notification SDK event for a task reaching a terminal state.
 *
 * registerTask() always emits task_started; this is the closing bookend.
 * Call this from any exit path that sets a task terminal WITHOUT going
 * through enqueuePendingNotification-with-<task-id> (print.ts parses that
 * XML into the same SDK event, so paths that do both would double-emit).
 * Paths that suppress the XML notification (notified:true pre-set, kill
 * paths, abort branches) must call this directly so SDK consumers
 * (Scuttle's bg-task dot, VS Code subagent panel) see the task close.
 */
export function emitTaskTerminatedSdk(
  taskId: string,
  status: 'completed' | 'failed' | 'stopped',
  opts?: {
    toolUseId?: string
    summary?: string
    outputFile?: string
    usage?: { total_tokens: number; tool_uses: number; duration_ms: number }
  },
): void {
  enqueueSdkEvent({
    type: 'system',
    subtype: 'task_notification',
    task_id: taskId,
    tool_use_id: opts?.toolUseId,
    status,
    output_file: opts?.outputFile ?? '',
    summary: opts?.summary ?? '',
    usage: opts?.usage,
  })
}
