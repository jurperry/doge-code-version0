import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  activateObservedWindow,
  buildEnsureWindowScript,
  buildRequireWindowScript,
  ensureInputWindow,
  getPidsForProcessName,
  parseEnsureOutput,
} from './windowGuard.js'
import { isWindowForeground, isWindowMinimized } from './nativeWindows.js'
import { runPowerShell } from './powerShell.js'
import { getBoundHwnd, platform, unbindWindow } from '../platforms/win32.js'

// ── parseEnsureOutput ───────────────────────────────────────────────────────

test('parses OK / DEAD / NOFG statuses', () => {
  expect(parseEnsureOutput('OK')).toEqual({ status: 'ok' })
  expect(parseEnsureOutput('DEAD')).toEqual({ status: 'dead' })
  expect(parseEnsureOutput('NOFG|Visual Studio')).toEqual({
    status: 'not_foreground',
    foregroundTitle: 'Visual Studio',
  })
})

test('parses empty title in NOFG as null', () => {
  expect(parseEnsureOutput('NOFG|')).toEqual({
    status: 'not_foreground',
    foregroundTitle: null,
  })
})

test('parses HWND identity mismatch separately from a dead window', () => {
  expect(parseEnsureOutput('PIDMISMATCH|4242')).toEqual({
    status: 'identity_mismatch',
    actualPid: 4242,
  })
})

test('expected-PID guard emits identity checks and final-input guard throws on failure', () => {
  const probe = buildEnsureWindowScript(12345, true, 4242)
  expect(probe).toContain('GetWindowThreadProcessId')
  expect(probe).toContain('PIDMISMATCH|')
  const required = buildRequireWindowScript(12345, 4242)
  expect(required).toContain('Window identity changed')
  expect(required).toContain("throw 'The bound window is no longer in the foreground")
  expect(required).not.toContain('[CuGuard]::TryForeground(')
})

test('treats empty or garbage output as dead (fail-closed, never blind input)', () => {
  expect(parseEnsureOutput('')).toEqual({ status: 'dead' })
  expect(parseEnsureOutput('   ')).toEqual({ status: 'dead' })
  expect(parseEnsureOutput('Add-Type : some powershell error')).toEqual({
    status: 'dead',
  })
})

test('ignores trailing noise after the status line', () => {
  expect(parseEnsureOutput('OK\r\nsome warning')).toEqual({ status: 'ok' })
})

test('negative or non-integer hwnd is dead without spawning anything', () => {
  expect(ensureInputWindow(-1, false)).toEqual({ status: 'dead' })
  expect(ensureInputWindow(1.2, true)).toEqual({ status: 'dead' })
})

// ── buildEnsureWindowScript ─────────────────────────────────────────────────

test('foreground script restores minimized windows and retries activation', () => {
  const script = buildEnsureWindowScript(12345, true)
  expect(script).toContain('IsWindow')
  expect(script).toContain('IsIconic')
  // SW_RESTORE = 9
  expect(script).toContain('ShowWindowAsync([IntPtr]12345, 9)')
  expect(script).toContain('AttachThreadInput')
  expect(script).toContain('SetWindowPos')
  expect(script).toContain('IsHungAppWindow')
  expect(script).toContain('SendInput')
  expect(script).toContain('for ($i = 0; $i -lt 3')
  // Re-verification after activation attempts
  expect(script).toContain('NOFG|')
})

test('liveness-only script skips the activation block entirely', () => {
  const script = buildEnsureWindowScript(999, false)
  expect(script).toContain('IsWindow')
  // The C# helper class is always compiled in full — assert on INVOCATIONS.
  expect(script).not.toContain('[CuGuard]::TryForeground')
  expect(script).not.toContain('[CuGuard]::IsIconic')
  expect(script).not.toContain('[CuGuard]::AltNudge')
  expect(script).not.toContain('NOFG|')
})

test('foreground-only activation does not inject an Alt key', () => {
  const script = buildEnsureWindowScript(12345, true, 4242)
  expect(script).toContain('[CuGuard]::TryForeground')
  expect(script).not.toContain('keybd_event')
  expect(script).not.toContain('VK_MENU')
})

const describeWin32 = process.platform === 'win32' ? describe : describe.skip

describeWin32('live Windows foreground activation under foreground lock', () => {
  const tmpDir = join(process.cwd(), 'test', `tmp-win-guard-${process.pid}`)
  const targetExe = join(tmpDir, 'fg-target.exe')
  const coverExe = join(tmpDir, 'fg-cover.exe')
  let compiled = false

  function ensureFixtures() {
    if (compiled && existsSync(targetExe) && existsSync(coverExe)) return
    mkdirSync(tmpDir, { recursive: true })
    const csc = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
    const targetSrc = join(tmpDir, 'fg-target.cs')
    const coverSrc = join(tmpDir, 'fg-cover.cs')

    writeFileSync(targetSrc, String.raw`
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

class FgTarget {
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [STAThread] static void Main(string[] args) {
        var f = new Form { Text = "CuFgTarget", StartPosition = FormStartPosition.Manual, Location = new Point(120, 140), Size = new Size(340, 220) };
        f.Shown += (s, e) => {
            if (args.Length > 1 && args[1] == "min") ShowWindow(f.Handle, 6);
            File.WriteAllText(args[0], f.Handle.ToInt64().ToString());
        };
        var t = new Timer { Interval = 25000 };
        t.Tick += (s, e) => f.Close();
        t.Start();
        Application.Run(f);
    }
}
`, 'utf8')

    writeFileSync(coverSrc, String.raw`
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

class FgCover {
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool LockSetForegroundWindow(uint code);
    static void TakeAndLock(Form f) {
        f.Activate();
        SetForegroundWindow(f.Handle);
        LockSetForegroundWindow(1);
    }
    [STAThread] static void Main(string[] args) {
        var f = new Form { Text = "CuFgCover", StartPosition = FormStartPosition.Manual, Location = new Point(520, 140), Size = new Size(340, 220) };
        f.Shown += (s, e) => {
            TakeAndLock(f);
            File.WriteAllText(args[0], f.Handle.ToInt64().ToString());
        };
        f.FormClosed += (s, e) => LockSetForegroundWindow(2);
        var t = new Timer { Interval = 25000 };
        t.Tick += (s, e) => f.Close();
        t.Start();
        try {
            Application.Run(f);
        } finally {
            LockSetForegroundWindow(2);
        }
    }
}
`, 'utf8')

    for (const [out, src] of [[targetExe, targetSrc], [coverExe, coverSrc]]) {
      const res = spawnSync(csc, ['/nologo', '/target:winexe', `/out:${out}`, '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', src], { encoding: 'utf8', windowsHide: true })
      if (res.status !== 0) throw new Error(`csc failed: ${res.stdout}\n${res.stderr}`)
    }
    compiled = true
  }

  async function waitHwnd(path: string): Promise<number> {
    for (let i = 0; i < 60 && !existsSync(path); i++) await Bun.sleep(50)
    await Bun.sleep(150)
    return Number(readFileSync(path, 'utf8').trim())
  }

  async function killAndWait(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    try { proc.kill() } catch {}
    await proc.exited.catch(() => {})
  }

  async function killPidAndWait(pid: number): Promise<void> {
    if (pid <= 0) return
    try { process.kill(pid) } catch {}
    for (let i = 0; i < 40; i++) {
      try { process.kill(pid, 0) } catch { return }
      await Bun.sleep(50)
    }
  }

  afterAll(() => {
    try { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }) } catch {}
  })

  test('getPidsForProcessName finds running process PID natively via Toolhelp snapshot', () => {
    const pids = getPidsForProcessName('bun')
    expect(pids).toContain(process.pid)
  })

  test('activateObservedWindow foregrounds a background window under LSFW_LOCK without moving the cursor', async () => {
    ensureFixtures()
    const targetFile = join(tmpDir, 'hwnd-bg-target.txt')
    const coverFile = join(tmpDir, 'hwnd-bg-cover.txt')
    rmSync(targetFile, { force: true })
    rmSync(coverFile, { force: true })
    const target = Bun.spawn([targetExe, targetFile], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    const cover = Bun.spawn([coverExe, coverFile], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    try {
      const targetHwnd = await waitHwnd(targetFile)
      const coverHwnd = await waitHwnd(coverFile)
      expect(targetHwnd).toBeGreaterThan(0)
      expect(coverHwnd).toBeGreaterThan(0)
      expect(isWindowForeground(coverHwnd)).toBe(true)
      expect(isWindowForeground(targetHwnd)).toBe(false)

      const cursorBefore = await runPowerShell('Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.Cursor]::Position; "$($p.X),$($p.Y)"')
      const activated = await activateObservedWindow(targetHwnd, target.pid)
      const cursorAfter = await runPowerShell('Add-Type -AssemblyName System.Windows.Forms; $p=[System.Windows.Forms.Cursor]::Position; "$($p.X),$($p.Y)"')

      expect(activated).toBe(true)
      expect(isWindowForeground(targetHwnd)).toBe(true)
      expect(cursorAfter).toBe(cursorBefore)
    } finally {
      await Promise.all([killAndWait(target), killAndWait(cover)])
    }
  }, 20_000)

  test('activateObservedWindow restores and foregrounds a minimized window under LSFW_LOCK', async () => {
    ensureFixtures()
    const targetFile = join(tmpDir, 'hwnd-min-target.txt')
    const coverFile = join(tmpDir, 'hwnd-min-cover.txt')
    rmSync(targetFile, { force: true })
    rmSync(coverFile, { force: true })
    const target = Bun.spawn([targetExe, targetFile, 'min'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    const cover = Bun.spawn([coverExe, coverFile], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    try {
      const targetHwnd = await waitHwnd(targetFile)
      const coverHwnd = await waitHwnd(coverFile)
      expect(isWindowMinimized(targetHwnd)).toBe(true)
      expect(isWindowForeground(coverHwnd)).toBe(true)

      const activated = await activateObservedWindow(targetHwnd, target.pid)
      expect(activated).toBe(true)
      expect(isWindowMinimized(targetHwnd)).toBe(false)
      expect(isWindowForeground(targetHwnd)).toBe(true)
    } finally {
      await Promise.all([killAndWait(target), killAndWait(cover)])
    }
  }, 20_000)

  test('buildEnsureWindowScript compiles and foregrounds under LSFW_LOCK in PowerShell (elevated broker path)', async () => {
    ensureFixtures()
    const targetFile = join(tmpDir, 'hwnd-ps-target.txt')
    const coverFile = join(tmpDir, 'hwnd-ps-cover.txt')
    rmSync(targetFile, { force: true })
    rmSync(coverFile, { force: true })
    const target = Bun.spawn([targetExe, targetFile], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    const cover = Bun.spawn([coverExe, coverFile], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    try {
      const targetHwnd = await waitHwnd(targetFile)
      const coverHwnd = await waitHwnd(coverFile)
      expect(isWindowForeground(coverHwnd)).toBe(true)
      expect(isWindowForeground(targetHwnd)).toBe(false)

      const raw = await runPowerShell(buildEnsureWindowScript(targetHwnd, true, target.pid), 8000)
      expect(parseEnsureOutput(raw)).toEqual({ status: 'ok' })
      expect(isWindowForeground(targetHwnd)).toBe(true)
    } finally {
      await Promise.all([killAndWait(target), killAndWait(cover)])
    }
  }, 20_000)

  test('platform.apps.open launches and foregrounds an application under LSFW_LOCK', async () => {
    ensureFixtures()
    const coverFile = join(tmpDir, 'hwnd-open-cover.txt')
    const launchExe = join(tmpDir, 'fg-open-launch.exe')
    const launchSrc = join(tmpDir, 'fg-open-launch.cs')
    const launchPidFile = join(tmpDir, 'hwnd-open-launch.pid')
    rmSync(coverFile, { force: true })
    rmSync(launchPidFile, { force: true })
    writeFileSync(launchSrc, String.raw`
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
class FgOpenLaunch {
    [STAThread] static void Main() {
        File.WriteAllText(${JSON.stringify(launchPidFile)}, System.Diagnostics.Process.GetCurrentProcess().Id.ToString());
        var f = new Form { Text = "CuFgOpenLaunch", StartPosition = FormStartPosition.Manual, Location = new Point(160, 180), Size = new Size(340, 220) };
        var t = new Timer { Interval = 25000 };
        t.Tick += (s, e) => f.Close();
        t.Start();
        Application.Run(f);
    }
}
`, 'utf8')
    const csc = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
    const res = spawnSync(csc, ['/nologo', '/target:winexe', `/out:${launchExe}`, '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', launchSrc], { encoding: 'utf8', windowsHide: true })
    if (res.status !== 0) throw new Error(`csc failed: ${res.stdout}\n${res.stderr}`)

    const cover = Bun.spawn([coverExe, coverFile], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    try {
      const coverHwnd = await waitHwnd(coverFile)
      expect(isWindowForeground(coverHwnd)).toBe(true)

      await platform.apps.open(launchExe)
      const boundHwnd = getBoundHwnd()
      expect(boundHwnd).not.toBeNull()
      expect(isWindowForeground(boundHwnd!)).toBe(true)
    } finally {
      unbindWindow()
      const launchPid = existsSync(launchPidFile) ? Number(readFileSync(launchPidFile, 'utf8').trim()) : 0
      await Promise.all([killAndWait(cover), killPidAndWait(launchPid)])
    }
  }, 25_000)
})
