import {
  OUTPUT_FILE_TAG,
  STATUS_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
  TASK_TYPE_TAG,
  TOOL_USE_ID_TAG,
} from '../../constants/xml.js'
import type { AppState } from '../../state/AppState.js'
import {
  isTerminalTaskStatus,
  type TaskStatus,
  type TaskType,
} from '../../Task.js'
import type { TaskState } from '../../tasks/types.js'
import { isLocalShellTask } from '../../tasks/LocalShellTask/guards.js'
import { isInProcessTeammateTask } from '../../tasks/InProcessTeammateTask/types.js'
import { enqueuePendingNotification } from '../messageQueueManager.js'
import { enqueueSdkEvent } from '../sdkEventQueue.js'
import { getTaskOutputPath } from './diskOutput.js'

// Duration to display killed tasks before eviction
export const STOPPED_DISPLAY_MS = 3_000

// Grace period for terminal local_agent tasks in the coordinator panel
export const PANEL_GRACE_MS = 30_000

// Keep final status addressable after the model receives a completion notice.
const SHELL_RESULT_GRACE_MS = 15 * 60_000

// Attachment type for task status updates
export type TaskAttachment = {
  type: 'task_status'
  taskId: string
  toolUseId?: string
  taskType: TaskType
  status: TaskStatus
  description: string
  deltaSummary: string | null // New output since last attachment
}

type SetAppState = (updater: (prev: AppState) => AppState) => void

/**
 * Update a task's state in AppState.
 * Helper function for task implementations.
 * Generic to allow type-safe updates for specific task types.
 */
export function updateTaskState<T extends TaskState>(
  taskId: string,
  setAppState: SetAppState,
  updater: (task: T) => T,
): void {
  setAppState(prev => {
    const task = prev.tasks?.[taskId] as T | undefined
    if (!task) {
      return prev
    }
    const updated = updater(task)
    if (updated === task) {
      // Updater returned the same reference (early-return no-op). Skip the
      // spread so s.tasks subscribers don't re-render on unchanged state.
      return prev
    }
    return {
      ...prev,
      tasks: {
        ...prev.tasks,
        [taskId]: updated,
      },
    }
  })
}

/**
 * Register a new task in AppState.
 */
export function registerTask(task: TaskState, setAppState: SetAppState): void {
  let startsInvocation = false
  setAppState(prev => {
    const existing = prev.tasks[task.id]
    startsInvocation = !existing || (isTerminalTaskStatus(existing.status) && task.status === 'running')
    // Carry forward UI-held state on re-register (resumeAgentBackground
    // replaces the task; user's retain shouldn't reset). startTime keeps
    // the panel sort stable; messages + diskLoaded preserve the viewed
    // transcript across the replace (the user's just-appended prompt lives
    // in messages and isn't on disk yet).
    const merged =
      existing && 'retain' in existing
        ? {
            ...task,
            modelSelection: task.modelSelection ?? existing.modelSelection,
            retain: existing.retain,
            startTime: existing.startTime,
            messages: existing.messages,
            diskLoaded: existing.diskLoaded,
            pendingMessages: existing.pendingMessages,
          }
        : task
    return { ...prev, tasks: { ...prev.tasks, [task.id]: merged } }
  })

  // A resumed terminal task starts another invocation under the same task ID.
  // Running foreground/background handovers still share one lifecycle event.
  if (!startsInvocation) return

  enqueueSdkEvent({
    type: 'system',
    subtype: 'task_started',
    task_id: task.id,
    tool_use_id: task.toolUseId,
    description: task.description,
    task_type: task.type,
    is_background: 'isBackgrounded' in task && task.isBackgrounded === true ? true : undefined,
    agent_id: 'agentId' in task && (task.type === 'local_agent' || task.type === 'in_process_teammate') ? task.agentId as string : undefined,
    workflow_name:
      'workflowName' in task
        ? (task.workflowName as string | undefined)
        : undefined,
    prompt: 'prompt' in task ? (task.prompt as string) : undefined,
    // Known at registration even though the file is created lazily by the
    // task's own output writer; SDK consumers use the path to tail it.
    output_file: task.type === 'dream' ? undefined : getTaskOutputPath(task.id),
    command: 'command' in task ? (task.command as string | undefined) : undefined,
    // LocalAgentTask/InProcessTeammate states carry the (possibly alias)
    // model string; other task types simply omit the field.
    model: 'model' in task ? (task.model as string | undefined) : undefined,
    model_selection: task.modelSelection,
  })
}

/**
 * Preserve shell results for TaskOutput and honor the existing agent panel grace.
 */
function resultRetentionBlocksEviction(task: TaskState): boolean {
  if (isLocalShellTask(task) && task.isBackgrounded && task.endTime !== undefined) {
    return task.endTime + SHELL_RESULT_GRACE_MS > Date.now()
  }
  if (!('retain' in task) && !isInProcessTeammateTask(task)) return false
  const evictAfter = (task as { evictAfter?: number }).evictAfter
  return (evictAfter ?? Infinity) > Date.now()
}

/**
 * Eagerly evict a terminal task from AppState.
 * The task must be in a terminal state (completed/failed/killed) with notified=true.
 * This allows memory to be freed without waiting for the next query loop iteration.
 * Query boundaries also evict any expired results.
 */
export function evictTerminalTask(
  taskId: string,
  setAppState: SetAppState,
): void {
  setAppState(prev => {
    const task = prev.tasks?.[taskId]
    if (!task) return prev
    if (task.terminationPending) return prev
    if (!isTerminalTaskStatus(task.status)) return prev
    if (!task.notified) return prev
    // Panel grace period — blocks eviction until deadline passes.
    if (resultRetentionBlocksEviction(task)) {
      return prev
    }
    const { [taskId]: _, ...remainingTasks } = prev.tasks
    return { ...prev, tasks: remainingTasks }
  })
}

/**
 * Get all running tasks.
 */
export function getRunningTasks(state: AppState): TaskState[] {
  const tasks = state.tasks ?? {}
  return Object.values(tasks).filter(task => task.status === 'running')
}

/** Release completed task metadata when its result is no longer retained. */
export function evictNotifiedTasks(setAppState: SetAppState): void {
  setAppState(prev => {
    if (!prev.tasks) return prev
    let tasks = prev.tasks
    for (const task of Object.values(prev.tasks)) {
      if (!task.notified || task.terminationPending || !isTerminalTaskStatus(task.status) || resultRetentionBlocksEviction(task)) continue
      if (tasks === prev.tasks) tasks = { ...tasks }
      delete tasks[task.id]
    }
    return tasks === prev.tasks ? prev : { ...prev, tasks }
  })
}

/**
 * Enqueue a task notification to the message queue.
 */
export function enqueueTaskNotification(attachment: TaskAttachment): void {
  const statusText = getStatusText(attachment.status)

  const outputPath = getTaskOutputPath(attachment.taskId)
  const toolUseIdLine = attachment.toolUseId
    ? `\n<${TOOL_USE_ID_TAG}>${attachment.toolUseId}</${TOOL_USE_ID_TAG}>`
    : ''
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${attachment.taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${TASK_TYPE_TAG}>${attachment.taskType}</${TASK_TYPE_TAG}>
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${STATUS_TAG}>${attachment.status}</${STATUS_TAG}>
<${SUMMARY_TAG}>Task "${attachment.description}" ${statusText}</${SUMMARY_TAG}>
${attachment.deltaSummary ? `<result>${attachment.deltaSummary}</result>\n` : ''}</${TASK_NOTIFICATION_TAG}>`

  enqueuePendingNotification({ value: message, mode: 'task-notification' })
}

/**
 * Get human-readable status text.
 */
function getStatusText(status: TaskStatus): string {
  switch (status) {
    case 'completed':
      return 'completed successfully'
    case 'failed':
      return 'failed'
    case 'killed':
      return 'was stopped'
    case 'running':
      return 'is running'
    case 'pending':
      return 'is pending'
  }
}
