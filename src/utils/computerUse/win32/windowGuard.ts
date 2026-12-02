/**
 * Input-precondition guard and foreground activation for Windows Computer Use.
 *
 * 输入动作分两类传输：
 *  - SendMessage（HWND 绑定，后台安全）→ 仅需存活检查；窗口被关闭后
 *    SendMessage 静默无效，必须先验证 IsWindow。
 *  - 真实输入（Chromium 等窗口使用的 SetCursorPos+mouse_event /
 *    keybd_event）→ 事件注入系统输入流，会落进**当前前台窗口**；目标
 *    不在前台时等于往别的应用里点击/打字。
 *
 * 输入前通过 FFI 快速检查，在实际派发的进程中复查身份与焦点。
 * 显式激活窗口时采用三段式无副作用置前：直调 SetForegroundWindow →
 * IsHungAppWindow 守卫 + 双端 AttachThreadInput + 异步 SetWindowPos →
 * 零位移 SendInput(MOUSEEVENTF_MOVE) 兜底，不发送任何键盘/Alt 事件。
 */

import { setTimeout as delay } from 'node:timers/promises'
import { ensureElevatedPowerShell, runElevatedPowerShell } from './elevatedPowerShell.js'
import { getCurrentProcessIL, getProcessIL, needsElevatedHelper } from './elevation.js'
import { windowsActionSignal } from './powerShell.js'
import {
  foregroundWindow,
  isWindowForeground,
  isWindowMinimized,
  pidsForProcessName,
  restoreWindowAsync,
  tryForegroundWindowAttached,
  tryForegroundWindowDirect,
  tryForegroundWindowWithInputNudge,
  windowProcessId,
  windowText,
} from './nativeWindows.js'

// ── C# P/Invoke helper (used by elevated broker and require-foreground scripts) ──

const GUARD_TYPES = `
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class CuGuard {
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
    [StructLayout(LayoutKind.Explicit)]
    struct CuFgInput {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public CuFgMouseInput mi;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct CuFgMouseInput {
        public int dx, dy;
        public uint mouseData, dwFlags, time;
        public IntPtr extra;
    }
    [DllImport("user32.dll", SetLastError=true)]
    static extern uint SendInput(uint n, CuFgInput[] inputs, int cbSize);
    public const uint GA_ROOT = 2;

    public static bool IsFg(IntPtr target) {
        IntPtr fg = GetForegroundWindow();
        return fg != IntPtr.Zero && (fg == target || GetAncestor(fg, GA_ROOT) == target);
    }
    public static string FgTitle() {
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero) return "";
        var sb = new StringBuilder(256);
        GetWindowText(fg, sb, sb.Capacity);
        return sb.ToString();
    }
    public static bool TryForeground(IntPtr target) {
        const uint SWP_RAISE_ASYNC = 0x4003; // SWP_NOSIZE | SWP_NOMOVE | SWP_ASYNCWINDOWPOS
        if (IsFg(target)) return true;
        if (SetForegroundWindow(target) && IsFg(target)) return true;
        if (IsHungAppWindow(target)) return false;

        // Attach to both the current foreground thread and the target window's
        // thread so async SetWindowPos + SetForegroundWindow can cross Windows'
        // foreground lock without injecting keyboard events.
        uint dummy;
        IntPtr fg = GetForegroundWindow();
        uint fgTid = fg == IntPtr.Zero || IsHungAppWindow(fg) ? 0 : GetWindowThreadProcessId(fg, out dummy);
        uint targetTid = GetWindowThreadProcessId(target, out dummy);
        uint ourTid = GetCurrentThreadId();
        bool attachedFg = false;
        bool attachedTarget = false;
        try {
            attachedFg = fgTid != 0 && fgTid != ourTid && AttachThreadInput(ourTid, fgTid, true);
            attachedTarget = targetTid != 0 && targetTid != ourTid && targetTid != fgTid && AttachThreadInput(ourTid, targetTid, true);
            SetWindowPos(target, IntPtr.Zero, 0, 0, 0, 0, SWP_RAISE_ASYNC);
            SetForegroundWindow(target);
        } finally {
            if (attachedTarget) AttachThreadInput(ourTid, targetTid, false);
            if (attachedFg) AttachThreadInput(ourTid, fgTid, false);
        }
        if (IsFg(target)) return true;

        // Best-effort fallback when AttachThreadInput is refused: a zero-displacement
        // mouse move avoids moving the pointer or injecting Alt/key events.
        var nudge = new CuFgInput[] {
            new CuFgInput { type = 0, mi = new CuFgMouseInput { dwFlags = 0x0001 } }
        };
        SendInput(1, nudge, Marshal.SizeOf(typeof(CuFgInput)));
        SetWindowPos(target, IntPtr.Zero, 0, 0, 0, 0, SWP_RAISE_ASYNC);
        SetForegroundWindow(target);
        return IsFg(target);
    }
}
'@
`

// ── Result types ────────────────────────────────────────────────────────────

export type EnsureWindowResult =
  | { status: 'ok' }
  | { status: 'dead' }
  | { status: 'identity_mismatch'; actualPid: number | null }
  | { status: 'not_foreground'; foregroundTitle: string | null }

// ── Script builders ─────────────────────────────────────────────────────────

export function buildEnsureWindowScript(
  hwnd: number,
  needForeground: boolean,
  expectedPid?: number,
): string {
  const fgBlock = needForeground
    ? `
if ([CuGuard]::IsIconic([IntPtr]${hwnd})) {
    [CuGuard]::ShowWindowAsync([IntPtr]${hwnd}, 9) | Out-Null
    for (\$w = 0; \$w -lt 20 -and [CuGuard]::IsIconic([IntPtr]${hwnd}); \$w++) {
        Start-Sleep -Milliseconds 25
    }
}
\$ok = \$false
for (\$i = 0; \$i -lt 3 -and -not \$ok; \$i++) {
    ${expectedPid === undefined ? '' : `
    [CuGuard]::GetWindowThreadProcessId([IntPtr]${hwnd}, [ref]\$currentPid) | Out-Null
    if (\$currentPid -ne ${expectedPid}) { 'PIDMISMATCH|' + \$currentPid; return }
    `}
    \$ok = [CuGuard]::TryForeground([IntPtr]${hwnd}) -and -not [CuGuard]::IsIconic([IntPtr]${hwnd})
    for (\$w = 0; \$w -lt 4 -and -not \$ok; \$w++) {
        Start-Sleep -Milliseconds 30
        \$ok = [CuGuard]::IsFg([IntPtr]${hwnd}) -and -not [CuGuard]::IsIconic([IntPtr]${hwnd})
    }
}
if (\$ok) { 'OK' } else { 'NOFG|' + [CuGuard]::FgTitle() }
`
    : `'OK'
`
  const identityBlock = expectedPid === undefined ? fgBlock : `
\$currentPid = [uint32]0
[CuGuard]::GetWindowThreadProcessId([IntPtr]${hwnd}, [ref]\$currentPid) | Out-Null
if (\$currentPid -ne ${expectedPid}) { 'PIDMISMATCH|' + \$currentPid } else {
${fgBlock}}
`
  return `${GUARD_TYPES}
if (-not [CuGuard]::IsWindow([IntPtr]${hwnd})) { 'DEAD' } else {
${identityBlock}}
`
}

export function buildRequireWindowScript(hwnd: number, expectedPid?: number): string {
  const pidCheck = expectedPid === undefined ? '' : `
\$currentPid = [uint32]0
[CuGuard]::GetWindowThreadProcessId([IntPtr]${hwnd}, [ref]\$currentPid) | Out-Null
if (\$currentPid -ne ${expectedPid}) { throw 'Window identity changed (PID ' + \$currentPid + ')' }
`
  return `${GUARD_TYPES}
if (-not [CuGuard]::IsWindow([IntPtr]${hwnd})) { throw 'Target window no longer exists' }
${pidCheck}
if ([CuGuard]::IsIconic([IntPtr]${hwnd}) -or -not [CuGuard]::IsFg([IntPtr]${hwnd})) {
    throw 'The bound window is no longer in the foreground. No input was sent. Use activate_window with screenshot: true.'
}
`
}

/** Parse the ensure-window PowerShell output. Pure — unit-testable. */
export function parseEnsureOutput(raw: string): EnsureWindowResult {
  const trimmed = raw.trim()
  if (!trimmed) return { status: 'dead' }
  const firstLine = trimmed.split('\n')[0].trim()
  if (firstLine === 'DEAD') return { status: 'dead' }
  if (firstLine === 'OK') return { status: 'ok' }
  if (firstLine.startsWith('PIDMISMATCH|')) {
    const rawPid = firstLine.slice('PIDMISMATCH|'.length).trim()
    const actualPid = Number(rawPid)
    return { status: 'identity_mismatch', actualPid: Number.isFinite(actualPid) ? actualPid : null }
  }
  if (firstLine.startsWith('NOFG|')) {
    const title = firstLine.slice('NOFG|'.length).trim()
    return { status: 'not_foreground', foregroundTitle: title || null }
  }
  // Unrecognized output (PowerShell error text etc.) — treat as dead so the
  // caller surfaces an error instead of sending input blind.
  return { status: 'dead' }
}

// ── Guard & activation entry points ─────────────────────────────────────────

async function waitForForeground(hwnd: number, pid: number, attempts: number, stepMs: number, signal?: AbortSignal): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (windowProcessId(hwnd) !== pid) return false
    if (isWindowForeground(hwnd) && !isWindowMinimized(hwnd)) return true
    await delay(stepMs, undefined, { signal })
  }
  return windowProcessId(hwnd) === pid && isWindowForeground(hwnd) && !isWindowMinimized(hwnd)
}

async function activateLocallyViaFfi(hwnd: number, pid: number, signal?: AbortSignal): Promise<boolean> {
  if (isWindowMinimized(hwnd)) {
    restoreWindowAsync(hwnd)
    for (let w = 0; w < 20 && isWindowMinimized(hwnd); w++) {
      if (windowProcessId(hwnd) !== pid) return false
      await delay(25, undefined, { signal })
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted()
    if (windowProcessId(hwnd) !== pid) return false
    if (tryForegroundWindowDirect(hwnd) && !isWindowMinimized(hwnd) && windowProcessId(hwnd) === pid) return true
    if (await waitForForeground(hwnd, pid, 1, 20, signal)) return true
    if (windowProcessId(hwnd) !== pid) return false
    if (tryForegroundWindowAttached(hwnd) && !isWindowMinimized(hwnd) && windowProcessId(hwnd) === pid) return true
    if (await waitForForeground(hwnd, pid, 2, 25, signal)) return true
    if (windowProcessId(hwnd) !== pid) return false
    if (tryForegroundWindowWithInputNudge(hwnd) && !isWindowMinimized(hwnd) && windowProcessId(hwnd) === pid) return true
    if (await waitForForeground(hwnd, pid, 4, 30, signal)) return true
  }
  return windowProcessId(hwnd) === pid && isWindowForeground(hwnd) && !isWindowMinimized(hwnd)
}

/** Foreground the observed window in the appropriate integrity context. */
export async function activateObservedWindow(hwnd: number, pid: number, signal?: AbortSignal): Promise<boolean> {
  if (!Number.isSafeInteger(hwnd) || hwnd <= 0 || !Number.isSafeInteger(pid) || pid <= 0) return false
  signal ??= windowsActionSignal.getStore()
  signal?.throwIfAborted()
  if (windowProcessId(hwnd) !== pid) return false
  if (isWindowForeground(hwnd) && !isWindowMinimized(hwnd)) return true

  const currentIL = getCurrentProcessIL()
  const targetElevated = needsElevatedHelper(currentIL, getProcessIL(pid))

  if (!targetElevated) {
    if (await activateLocallyViaFfi(hwnd, pid, signal) && windowProcessId(hwnd) === pid) return true
    if (windowProcessId(hwnd) !== pid) return false
    // If local activation failed while a higher-integrity window owns the
    // foreground, UIPI blocked AttachThreadInput/SendInput; escalate via broker.
    const fgPid = windowProcessId(foregroundWindow())
    if (!fgPid || !needsElevatedHelper(currentIL, getProcessIL(fgPid))) return false
  }

  await ensureElevatedPowerShell(signal)
  signal?.throwIfAborted()
  if (windowProcessId(hwnd) !== pid) return false
  const result = await runElevatedPowerShell(buildEnsureWindowScript(hwnd, true, pid), 8000, undefined, signal)
  return parseEnsureOutput(result).status === 'ok' && windowProcessId(hwnd) === pid && isWindowForeground(hwnd) && !isWindowMinimized(hwnd)
}

export function ensureInputWindow(hwnd: number, needForeground: boolean, expectedPid?: number): EnsureWindowResult {
  if (!Number.isSafeInteger(hwnd) || hwnd <= 0) return { status: 'dead' }
  const pid = windowProcessId(hwnd)
  if (!pid) return { status: 'dead' }
  if (expectedPid !== undefined && pid !== expectedPid) return { status: 'identity_mismatch', actualPid: pid }
  if (needForeground && (!isWindowForeground(hwnd) || isWindowMinimized(hwnd))) {
    return { status: 'not_foreground', foregroundTitle: windowText(foregroundWindow(), 'title') || null }
  }
  return { status: 'ok' }
}

/** PIDs whose process name equals `name` (case-insensitive, no .exe). */
export function getPidsForProcessName(name: string): number[] {
  return pidsForProcessName(name)
}
