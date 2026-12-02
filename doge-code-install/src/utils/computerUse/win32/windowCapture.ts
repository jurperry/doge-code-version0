/**
 * Window-level screenshot capture using Win32 PrintWindow API.
 * Captures windows even when occluded or minimized.
 *
 * Per-monitor-v2 DPI awareness keeps window rectangles in physical pixels.
 * DPI-unaware windows (and system-aware windows on a higher-DPI monitor) render
 * into their own logical-sized corner of the physical PrintWindow bitmap.
 * Rather than hardcoding window-class allowlists, we compute the window's own
 * DPI-context rectangle and verify with an outer-margin checkerboard sentinel
 * that PrintWindow left the scaled margin untouched before normalizing.
 */

import { runComputerUsePowerShell } from './elevatedPowerShell.js'
import { isWindowMinimized } from './nativeWindows.js'
import { windowsActionSignal } from './powerShell.js'

const NORMALIZE_DPI_SCALED_CAPTURE_CS = `
    const int SentinelA = 0x0013375A;
    const int SentinelB = 0x00A57331;

    static void GetCaptureDpi(IntPtr hwnd, out uint dpiX, out uint dpiY) {
        dpiX = 96;
        dpiY = 96;
        IntPtr context = GetWindowDpiAwarenessContext(hwnd);
        int awareness = GetAwarenessFromDpiAwarenessContext(context);
        if (awareness != 0 && awareness != 1) return;
        IntPtr monitor = MonitorFromWindow(hwnd, 2);
        int hr = GetDpiForMonitor(monitor, 0, out dpiX, out dpiY);
        if (hr != 0 || dpiX == 0 || dpiY == 0) {
            throw new System.Exception("GetDpiForMonitor failed while reading capture geometry (HRESULT " + hr + ").");
        }
    }

    static bool ResolveLogicalCaptureSize(
        IntPtr hwnd, int physW, int physH, uint monitorDpiX, uint monitorDpiY,
        out int sourceW, out int sourceH) {
        sourceW = physW;
        sourceH = physH;
        IntPtr context = GetWindowDpiAwarenessContext(hwnd);
        if (context == IntPtr.Zero) return false;
        int awareness = GetAwarenessFromDpiAwarenessContext(context);
        if (awareness != 0 && awareness != 1) return false;

        int ctxW = 0, ctxH = 0;
        IntPtr previous = SetThreadDpiAwarenessContext(context);
        if (previous != IntPtr.Zero) {
            try {
                RECT logicalRect;
                if (GetWindowRect(hwnd, out logicalRect)) {
                    ctxW = logicalRect.R - logicalRect.L;
                    ctxH = logicalRect.B - logicalRect.T;
                }
            } finally {
                SetThreadDpiAwarenessContext(previous);
            }
        }

        if (ctxW > 0 && ctxH > 0 && ctxW <= physW && ctxH <= physH) {
            if (ctxW >= physW && ctxH >= physH) return false;
            sourceW = ctxW;
            sourceH = ctxH;
            return true;
        }

        uint winDpi = awareness == 0 ? 96u : GetDpiForWindow(hwnd);
        if (winDpi == 0 || (monitorDpiX <= winDpi && monitorDpiY <= winDpi)) return false;
        int scaledW = Math.Max(1, Math.Min(physW, (int)Math.Round(physW * (double)winDpi / monitorDpiX)));
        int scaledH = Math.Max(1, Math.Min(physH, (int)Math.Round(physH * (double)winDpi / monitorDpiY)));
        if (scaledW >= physW && scaledH >= physH) return false;
        sourceW = scaledW;
        sourceH = scaledH;
        return true;
    }

    static void FillOuterSentinel(Bitmap bmp, int sourceW, int sourceH) {
        int w = bmp.Width, h = bmp.Height;
        BitmapData data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        try {
            int[] row = new int[w];
            for (int y = 0; y < h; y++) {
                int startX = y < sourceH ? sourceW : 0;
                int count = w - startX;
                if (count <= 0) continue;
                for (int i = 0; i < count; i++) {
                    row[i] = ((startX + i + y) & 1) == 0 ? SentinelA : SentinelB;
                }
                Marshal.Copy(row, 0, IntPtr.Add(data.Scan0, y * data.Stride + startX * 4), count);
            }
        } finally {
            bmp.UnlockBits(data);
        }
    }

    static bool IsOuterSentinelUntouched(Bitmap bmp, int sourceW, int sourceH) {
        int w = bmp.Width, h = bmp.Height;
        int probeX = (w - sourceW > 2) ? (sourceW + 2) : sourceW;
        int probeY = (h - sourceH > 2) ? (sourceH + 2) : sourceH;
        BitmapData data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        long probed = 0;
        try {
            int[] row = new int[w];
            for (int y = 0; y < h; y++) {
                int startX = y < probeY ? probeX : 0;
                if (startX >= w) continue;
                Marshal.Copy(IntPtr.Add(data.Scan0, y * data.Stride), row, 0, w);
                for (int x = startX; x < w; x++) {
                    int expected = ((x + y) & 1) == 0 ? SentinelA : SentinelB;
                    if (row[x] != expected) return false;
                    probed++;
                }
            }
        } finally {
            bmp.UnlockBits(data);
        }
        return probed > 0;
    }

    static void ClearRemainingOuterSentinel(Bitmap bmp, int sourceW, int sourceH) {
        int w = bmp.Width, h = bmp.Height;
        BitmapData data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
        try {
            int[] row = new int[w];
            for (int y = 0; y < h; y++) {
                int startX = y < sourceH ? sourceW : 0;
                if (startX >= w) continue;
                IntPtr rowPtr = IntPtr.Add(data.Scan0, y * data.Stride);
                Marshal.Copy(rowPtr, row, 0, w);
                bool dirty = false;
                for (int x = startX; x < w; x++) {
                    int expected = ((x + y) & 1) == 0 ? SentinelA : SentinelB;
                    if (row[x] == expected) {
                        row[x] = 0;
                        dirty = true;
                    }
                }
                if (dirty) Marshal.Copy(row, 0, rowPtr, w);
            }
        } finally {
            bmp.UnlockBits(data);
        }
    }

    static Bitmap NormalizeScaledCapture(Bitmap bmp, int sourceW, int sourceH) {
        if (!IsOuterSentinelUntouched(bmp, sourceW, sourceH)) {
            ClearRemainingOuterSentinel(bmp, sourceW, sourceH);
            return bmp;
        }
        int srcW = Math.Min(sourceW, bmp.Width);
        int srcH = Math.Min(sourceH, bmp.Height);
        Bitmap normalized = new Bitmap(bmp.Width, bmp.Height, PixelFormat.Format32bppRgb);
        try {
            using (Bitmap cropped = bmp.Clone(new Rectangle(0, 0, srcW, srcH), PixelFormat.Format32bppRgb))
            using (ImageAttributes attrs = new ImageAttributes())
            using (Graphics g = Graphics.FromImage(normalized)) {
                attrs.SetWrapMode(System.Drawing.Drawing2D.WrapMode.TileFlipXY);
                g.CompositingMode = System.Drawing.Drawing2D.CompositingMode.SourceCopy;
                g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                g.DrawImage(
                    cropped,
                    new Rectangle(0, 0, normalized.Width, normalized.Height),
                    0, 0, srcW, srcH,
                    GraphicsUnit.Pixel,
                    attrs);
            }
        } catch {
            normalized.Dispose();
            throw;
        }
        bmp.Dispose();
        return normalized;
    }
`

interface CaptureResult {
  base64: string
  width: number
  height: number
  displayWidth: number
  displayHeight: number
  originX: number
  originY: number
}

const CAPTURE_BY_HWND_PS = `
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing @'
using System;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Imaging;
public class WinCapH {
    [DllImport("user32.dll", SetLastError=true)]
    public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll", SetLastError=true)]
    public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    static extern IntPtr GetThreadDpiAwarenessContext();
    [DllImport("user32.dll")]
    static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);
    public static bool SetProcessDPIAware() {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        if (!AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(), new IntPtr(-4))) {
            throw new System.Exception("Per-monitor-v2 DPI awareness is required for physical-pixel capture.");
        }
        return true;
    }
    [DllImport("user32.dll")]
    public static extern IntPtr GetWindowDpiAwarenessContext(IntPtr h);
    [DllImport("user32.dll")]
    public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr c);
    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")]
    public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
    [DllImport("shcore.dll")]
    public static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int L, T, R, B; }
    [DllImport("user32.dll", SetLastError=true)]
    static extern bool GetWindowPlacement(IntPtr hwnd, ref WINDOWPLACEMENT placement);
    [DllImport("user32.dll", SetLastError=true)]
    static extern bool SetWindowPlacement(IntPtr hwnd, ref WINDOWPLACEMENT placement);
    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    struct WINDOWPLACEMENT {
        public int Length, Flags, ShowCmd;
        public POINT MinPosition, MaxPosition;
        public RECT NormalPosition;
    }
${NORMALIZE_DPI_SCALED_CAPTURE_CS}
    public static string Capture(IntPtr hwnd, uint expectedPid, bool allowPlacementChange) {
        SetProcessDPIAware();
        if (!IsWindow(hwnd)) return "NOT_FOUND";
        if (expectedPid != 0) {
            uint actualPid = 0;
            GetWindowThreadProcessId(hwnd, out actualPid);
            if (actualPid != expectedPid) return "PIDMISMATCH";
        }

        uint dpiX, dpiY;
        GetCaptureDpi(hwnd, out dpiX, out dpiY);
        if (!IsIconic(hwnd)) return CaptureImage(hwnd, dpiX, dpiY);
        if (!allowPlacementChange) return "MINIMIZED";

        // Restore off-screen without taking focus. Screen capture stays bounded
        // so even a hung PrintWindow cannot prevent restoring the placement.
        var original = new WINDOWPLACEMENT { Length = Marshal.SizeOf(typeof(WINDOWPLACEMENT)) };
        if (!GetWindowPlacement(hwnd, ref original)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        var rect = original.NormalPosition;
        int width = rect.R - rect.L, height = rect.B - rect.T;
        if (width <= 0 || height <= 0) return "INVALID_SIZE";
        original.Flags |= 4; // WPF_ASYNCWINDOWPLACEMENT
        var temporary = original;
        temporary.ShowCmd = 4; // SW_SHOWNOACTIVATE
        temporary.NormalPosition = new RECT { L = -32000, T = -32000, R = -32000 + width, B = -32000 + height };
        if (!SetWindowPlacement(hwnd, ref temporary)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        try {
            for (int i = 0; i < 12 && IsIconic(hwnd); i++) System.Threading.Thread.Sleep(25);
            if (IsIconic(hwnd)) return "MINIMIZED";
            System.Threading.Thread.Sleep(100);
            string output = null;
            Exception failure = null;
            var worker = new System.Threading.Thread(() => {
                try { output = CaptureImage(hwnd, dpiX, dpiY); }
                catch (Exception error) { failure = error; }
            }) { IsBackground = true };
            worker.Start();
            if (!worker.Join(2000)) return "CAPTURE_TIMEOUT";
            if (failure != null) throw failure;
            return output;
        } finally {
            uint currentPid;
            if (GetWindowThreadProcessId(hwnd, out currentPid) != 0 && (expectedPid == 0 || currentPid == expectedPid)) {
                if (!SetWindowPlacement(hwnd, ref original)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
        }
    }

    static string CaptureImage(IntPtr hwnd, uint dpiX, uint dpiY) {
        Bitmap bmp = null;
        Graphics g = null;
        IntPtr hdc = IntPtr.Zero;

        try {
            RECT r;
            if (!GetWindowRect(hwnd, out r)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            int w = r.R - r.L; int h = r.B - r.T;
            if (w <= 0 || h <= 0) return "INVALID_SIZE";

            int sourceW, sourceH;
            bool probeScaled = ResolveLogicalCaptureSize(hwnd, w, h, dpiX, dpiY, out sourceW, out sourceH);

            bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            if (probeScaled) FillOuterSentinel(bmp, sourceW, sourceH);

            g = Graphics.FromImage(bmp);
            hdc = g.GetHdc();
            if (!PrintWindow(hwnd, hdc, 2)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            g.ReleaseHdc(hdc); hdc = IntPtr.Zero;
            g.Dispose(); g = null;
            if (probeScaled) bmp = NormalizeScaledCapture(bmp, sourceW, sourceH);

            using (var data = new System.IO.MemoryStream()) {
                bmp.Save(data, ImageFormat.Jpeg);
                return w + "," + h + "," + Convert.ToBase64String(data.ToArray());
            }
        } finally {
            if (hdc != IntPtr.Zero && g != null) g.ReleaseHdc(hdc);
            if (g != null) g.Dispose();
            if (bmp != null) bmp.Dispose();
        }
    }
}
'@
`

export function buildCaptureByHwndScript(hwnd: number, expectedPid?: number, minimized = false): string {
  return `${CAPTURE_BY_HWND_PS}\n[WinCapH]::Capture([IntPtr]::new(${hwnd}), ${expectedPid ?? 0}, $${minimized})`
}

export async function captureWindowByHwnd(hwnd: number, expectedPid?: number, allowPlacementChange = true): Promise<CaptureResult | null> {
  windowsActionSignal.getStore()?.throwIfAborted()
  const minimized = allowPlacementChange && isWindowMinimized(hwnd)
  const script = buildCaptureByHwndScript(hwnd, expectedPid, minimized)
  // Once we move a minimized window, let the bounded capture restore it.
  const raw = await (minimized
    ? windowsActionSignal.exit(() => runComputerUsePowerShell(script, 8000))
    : runComputerUsePowerShell(script, 3000))
  windowsActionSignal.getStore()?.throwIfAborted()
  const [w, h, base64] = raw.split(',')
  const width = Number(w)
  const height = Number(h)
  if (!width || !height || !base64) return null
  return { base64, width, height, displayWidth: width, displayHeight: height, originX: 0, originY: 0 }
}
