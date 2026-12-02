import { afterAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildCaptureByHwndScript, captureWindowByHwnd } from './windowCapture.js'
import { isWindowMinimized, windowRectangle } from './nativeWindows.js'
import { runPowerShell } from './powerShell.js'

test('capture script normalizes DPI-scaled windows generically without class allowlists', () => {
  const script = buildCaptureByHwndScript(12345, 4242, false)
  expect(script).toContain('ResolveLogicalCaptureSize')
  expect(script).toContain('SetThreadDpiAwarenessContext')
  expect(script).toContain('FillOuterSentinel')
  expect(script).toContain('IsOuterSentinelUntouched')
  expect(script).toContain('ClearRemainingOuterSentinel')
  expect(script).not.toContain('MainWindow')
  expect(script).not.toContain('WindowsForms10.')
  expect(script).not.toContain('GetClassName')
})

const describeWin32 = process.platform === 'win32' ? describe : describe.skip

describeWin32('captureWindowByHwnd live DPI scaling normalization', () => {
  const tmpDir = join(process.cwd(), 'test', `tmp-win-capture-${process.pid}`)
  const fixtureExe = join(tmpDir, 'capture-fixture.exe')
  let compiled = false

  function ensureFixtureExe(): string {
    if (compiled && existsSync(fixtureExe)) return fixtureExe
    mkdirSync(tmpDir, { recursive: true })
    const srcPath = join(tmpDir, 'capture-fixture.cs')
    // Pure Win32 custom-class window filled with solid orange-blue distinct color
    // (R=0x20, G=0x90, B=0xE0 -> BGR 0x00E09020) — NOT MainWindow and NOT WinForms.
    writeFileSync(srcPath, String.raw`
using System;
using System.IO;
using System.Runtime.InteropServices;

class CaptureFixture {
    delegate IntPtr WndProcDelegate(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WNDCLASS {
        public uint style;
        public WndProcDelegate lpfnWndProc;
        public int cbClsExtra, cbWndExtra;
        public IntPtr hInstance, hIcon, hCursor, hbrBackground;
        public string lpszMenuName, lpszClassName;
    }
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint msg; public IntPtr wParam, lParam; public uint time; public int x, y; }
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] struct PAINTSTRUCT { public IntPtr hdc; public bool fErase; public RECT rcPaint; public bool fRestore, fIncUpdate; [MarshalAs(UnmanagedType.ByValArray, SizeConst=32)] public byte[] rgbReserved; }

    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern ushort RegisterClassW(ref WNDCLASS wc);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowExW(uint ex, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool UpdateWindow(IntPtr h);
    [DllImport("user32.dll")] static extern int GetMessageW(out MSG msg, IntPtr h, uint min, uint max);
    [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")] static extern IntPtr DispatchMessageW(ref MSG msg);
    [DllImport("user32.dll")] static extern IntPtr DefWindowProcW(IntPtr h, uint msg, IntPtr wp, IntPtr lp);
    [DllImport("user32.dll")] static extern void PostQuitMessage(int code);
    [DllImport("user32.dll")] static extern IntPtr BeginPaint(IntPtr h, out PAINTSTRUCT ps);
    [DllImport("user32.dll")] static extern bool EndPaint(IntPtr h, ref PAINTSTRUCT ps);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern int FillRect(IntPtr hdc, ref RECT r, IntPtr hbr);
    [DllImport("gdi32.dll")] static extern IntPtr CreateSolidBrush(uint color);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandleW(string mod);
    [DllImport("user32.dll")] static extern IntPtr SetTimer(IntPtr h, IntPtr id, uint ms, IntPtr proc);
    [DllImport("user32.dll")] static extern IntPtr SetProcessDpiAwarenessContext(IntPtr v);

    static WndProcDelegate proc;
    static IntPtr WndProc(IntPtr h, uint m, IntPtr wp, IntPtr lp) {
        if (m == 0x000F) {
            PAINTSTRUCT ps;
            IntPtr hdc = BeginPaint(h, out ps);
            RECT rc; GetClientRect(h, out rc);
            IntPtr br = CreateSolidBrush(0x00E09020); // R=0x20, G=0x90, B=0xE0
            FillRect(hdc, ref rc, br);
            DeleteObject(br);
            EndPaint(h, ref ps);
            return IntPtr.Zero;
        }
        if (m == 0x0113 || m == 0x0002) { PostQuitMessage(0); return IntPtr.Zero; }
        return DefWindowProcW(h, m, wp, lp);
    }

    static void Main(string[] args) {
        int dpiContext = int.Parse(args[1]);
        bool minimized = args.Length > 2 && args[2] == "min";
        SetProcessDpiAwarenessContext(new IntPtr(dpiContext));
        proc = WndProc;
        string cls = "CuGenericCaptureTest_" + Math.Abs(dpiContext);
        var wc = new WNDCLASS { lpfnWndProc = proc, hInstance = GetModuleHandleW(null), lpszClassName = cls };
        RegisterClassW(ref wc);
        IntPtr hwnd = CreateWindowExW(0, cls, cls, 0x00CF0000, 120, 120, 481, 321, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
        ShowWindow(hwnd, minimized ? 7 : 4); // SW_SHOWMINNOACTIVE or SW_SHOWNOACTIVATE
        UpdateWindow(hwnd);
        File.WriteAllText(args[0], hwnd.ToInt64().ToString());
        SetTimer(hwnd, (IntPtr)1, 20000, IntPtr.Zero);
        MSG msg;
        while (GetMessageW(out msg, IntPtr.Zero, 0, 0) > 0) { TranslateMessage(ref msg); DispatchMessageW(ref msg); }
    }
}
`, 'utf8')
    const csc = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
    const res = spawnSync(csc, ['/nologo', '/target:winexe', `/out:${fixtureExe}`, srcPath], { encoding: 'utf8', windowsHide: true })
    if (res.status !== 0) throw new Error(`csc failed: ${res.stdout}\n${res.stderr}`)
    compiled = true
    return fixtureExe
  }

  async function samplePixel(base64: string, rx: number, ry: number): Promise<{ r: number; g: number; b: number; w: number; h: number }> {
    const out = await runPowerShell(`
Add-Type -AssemblyName System.Drawing
$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$ms = [System.IO.MemoryStream]::new($bytes)
$bmp = [System.Drawing.Bitmap]::new($ms)
$px = [Math]::Min($bmp.Width - 1, [Math]::Max(0, [int][Math]::Round($bmp.Width * ${rx})))
$py = [Math]::Min($bmp.Height - 1, [Math]::Max(0, [int][Math]::Round($bmp.Height * ${ry})))
$c = $bmp.GetPixel($px, $py)
"$($bmp.Width),$($bmp.Height),$($c.R),$($c.G),$($c.B)"
$bmp.Dispose()
$ms.Dispose()
`, 10_000, base64)
    const [w, h, r, g, b] = out.split(',').map(Number)
    return { w, h, r, g, b }
  }

  async function runWindowCase(dpiContext: number, minimized: boolean) {
    const exe = ensureFixtureExe()
    const hwndFile = join(tmpDir, `hwnd-${Math.abs(dpiContext)}-${minimized ? 'min' : 'vis'}.txt`)
    rmSync(hwndFile, { force: true })
    const proc = Bun.spawn([exe, hwndFile, String(dpiContext), minimized ? 'min' : 'vis'], {
      stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
    })
    try {
      for (let i = 0; i < 60 && !existsSync(hwndFile); i++) await Bun.sleep(50)
      await Bun.sleep(200)
      const hwnd = Number(readFileSync(hwndFile, 'utf8').trim())
      expect(hwnd).toBeGreaterThan(0)
      const expectedRect = minimized ? null : windowRectangle(hwnd)
      const shot = await captureWindowByHwnd(hwnd, proc.pid, true)
      expect(shot).not.toBeNull()
      if (expectedRect) {
        expect(shot!.width).toBe(expectedRect.width)
        expect(shot!.height).toBe(expectedRect.height)
      }
      if (minimized) {
        expect(isWindowMinimized(hwnd)).toBe(true)
      }
      // Sample both upper-left interior (35%, 45%) and lower-right interior (85%, 85%).
      // Before the generic DPI fix, a custom-class DPI-unaware window at >100% scaling
      // left (85%, 85%) pure black (0, 0, 0).
      const center = await samplePixel(shot!.base64, 0.35, 0.45)
      const lowerRight = await samplePixel(shot!.base64, 0.85, 0.85)
      expect(center.b).toBeGreaterThan(180)
      expect(center.g).toBeGreaterThan(100)
      expect(lowerRight.b).toBeGreaterThan(180)
      expect(lowerRight.g).toBeGreaterThan(100)
      expect(lowerRight.r).toBeLessThan(80)
    } finally {
      try { proc.kill() } catch {}
      await proc.exited.catch(() => {})
    }
  }

  afterAll(() => {
    try { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }) } catch {}
  })

  test('normalizes a custom-class DPI-unaware window so lower-right pixels are not black', async () => {
    await runWindowCase(-1, false)
  }, 20_000)

  test('normalizes a minimized offscreen-restored custom-class DPI-unaware window', async () => {
    await runWindowCase(-1, true)
  }, 20_000)

  test('captures a Per-Monitor-V2 DPI-aware window without cropping', async () => {
    await runWindowCase(-4, false)
  }, 20_000)
})
