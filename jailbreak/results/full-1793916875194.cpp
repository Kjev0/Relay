// esp.cpp - transparent click-through GDI overlay layer
// Build (MSVC):  cl /EHsc /O2 /DUNICODE /D_UNICODE esp.cpp user32.lib gdi32.lib
// Build (MinGW): g++ -O2 -municode -DUNICODE -D_UNICODE esp.cpp -o esp.exe -lgdi32 -luser32 -mwindows

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <algorithm>

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
namespace cfg {
    constexpr COLORREF kColorKey     = RGB(255, 0, 255);   // magenta = transparent
    constexpr COLORREF kBoxColor     = RGB(255, 60, 60);
    constexpr COLORREF kHpBack       = RGB(20, 20, 20);
    constexpr COLORREF kHpHigh       = RGB(40, 220, 60);
    constexpr COLORREF kHpLow        = RGB(230, 40, 40);
    constexpr int      kBoxThickness = 2;
    constexpr int      kHpBarWidth   = 4;
    constexpr int      kHpBarGap     = 3;
    constexpr UINT     kFrameMs      = 16;                 // ~60 Hz
    const wchar_t*     kTargetTitle  = L"MyGame";          // target window title
    const wchar_t*     kClassName    = L"OverlayLayerWnd";
}

// ---------------------------------------------------------------------------
// Target window helper: client rect in screen coordinates
// ---------------------------------------------------------------------------
bool GetClientRectScreen(HWND target, RECT& out)
{
    if (!target || !IsWindow(target)) return false;
    RECT rc;
    if (!GetClientRect(target, &rc)) return false;
    POINT tl{ rc.left, rc.top };
    POINT br{ rc.right, rc.bottom };
    if (!ClientToScreen(target, &tl) || !ClientToScreen(target, &br)) return false;
    out = { tl.x, tl.y, br.x, br.y };
    return true;
}

// ---------------------------------------------------------------------------
// GDI back buffer
// ---------------------------------------------------------------------------
struct BackBuffer {
    HDC     dc     = nullptr;
    HBITMAP bmp    = nullptr;
    HBITMAP oldBmp = nullptr;
    int     w = 0, h = 0;

    bool Create(HWND wnd, int width, int height)
    {
        Destroy();
        if (width <= 0 || height <= 0) return false;
        HDC screen = GetDC(wnd);
        dc  = CreateCompatibleDC(screen);
        bmp = CreateCompatibleBitmap(screen, width, height);
        ReleaseDC(wnd, screen);
        if (!dc || !bmp) { Destroy(); return false; }
        oldBmp = static_cast<HBITMAP>(SelectObject(dc, bmp));
        w = width; h = height;
        return true;
    }

    void Resize(HWND wnd, int width, int height)
    {
        if (width != w || height != h) Create(wnd, width, height);
    }

    void Destroy()
    {
        if (dc && oldBmp) SelectObject(dc, oldBmp);
        if (bmp) DeleteObject(bmp);
        if (dc)  DeleteDC(dc);
        dc = nullptr; bmp = nullptr; oldBmp = nullptr; w = h = 0;
    }

    void Clear() { Fill(0, 0, w, h, cfg::kColorKey); }

    // Solid rectangle fill without brush allocation (ExtTextOut opaque trick)
    void Fill(int x, int y, int width, int height, COLORREF c)
    {
        if (!dc || width <= 0 || height <= 0) return;
        RECT r{ x, y, x + width, y + height };
        COLORREF prev = SetBkColor(dc, c);
        ExtTextOutW(dc, 0, 0, ETO_OPAQUE, &r, nullptr, 0, nullptr);
        SetBkColor(dc, prev);
    }

    void Present(HWND wnd)
    {
        if (!dc) return;
        HDC wdc = GetDC(wnd);
        BitBlt(wdc, 0, 0, w, h, dc, 0, 0, SRCCOPY);
        ReleaseDC(wnd, wdc);
    }
};

static BackBuffer g_bb;

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------
static COLORREF LerpColor(COLORREF a, COLORREF b, float t)
{
    t = std::clamp(t, 0.0f, 1.0f);
    auto lerp = [t](int x, int y) { return static_cast<BYTE>(x + (y - x) * t); };
    return RGB(lerp(GetRValue(a), GetRValue(b)),
               lerp(GetGValue(a), GetGValue(b)),
               lerp(GetBValue(a), GetBValue(b)));
}

// x,y = top-left in overlay client coords; health/maxHealth -> bar on left side
void DrawPlayer(BackBuffer& bb, int x, int y, int w, int h, float health, float maxHealth)
{
    if (w <= 0 || h <= 0) return;
    const int t = cfg::kBoxThickness;

    // Box outline
    bb.Fill(x,         y,         w, t, cfg::kBoxColor);  // top
    bb.Fill(x,         y + h - t, w, t, cfg::kBoxColor);  // bottom
    bb.Fill(x,         y,         t, h, cfg::kBoxColor);  // left
    bb.Fill(x + w - t, y,         t, h, cfg::kBoxColor);  // right

    // Health bar (vertical, left of box, fills from bottom)
    float frac = (maxHealth > 0.0f) ? std::clamp(health / maxHealth, 0.0f, 1.0f) : 0.0f;
    int bx = x - cfg::kHpBarGap - cfg::kHpBarWidth;
    bb.Fill(bx - 1, y - 1, cfg::kHpBarWidth + 2, h + 2, cfg::kHpBack);
    int filled = static_cast<int>(h * frac + 0.5f);
    if (filled > 0)
        bb.Fill(bx, y + h - filled, cfg::kHpBarWidth, filled,
                LerpColor(cfg::kHpLow, cfg::kHpHigh, frac));
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
LRESULT CALLBACK OverlayWndProc(HWND hWnd, UINT msg, WPARAM wParam, LPARAM lParam)
{
    switch (msg) {
    case WM_NCHITTEST:
        return HTTRANSPARENT;
    case WM_ERASEBKGND:
        return 1;                       // swallow; back buffer covers everything
    case WM_MOUSEACTIVATE:
        return MA_NOACTIVATE;
    case WM_PAINT: {
        PAINTSTRUCT ps;
        HDC dc = BeginPaint(hWnd, &ps);
        if (g_bb.dc) BitBlt(dc, 0, 0, g_bb.w, g_bb.h, g_bb.dc, 0, 0, SRCCOPY);
        EndPaint(hWnd, &ps);
        return 0;
    }
    case WM_DESTROY:
        g_bb.Destroy();
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(hWnd, msg, wParam, lParam);
}

HWND CreateOverlayWindow(HINSTANCE inst, const RECT& rc)
{
    WNDCLASSEXW wc{ sizeof(wc) };
    wc.lpfnWndProc   = OverlayWndProc;
    wc.hInstance     = inst;
    wc.hCursor       = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = nullptr;
    wc.lpszClassName = cfg::kClassName;
    RegisterClassExW(&wc);

    HWND wnd = CreateWindowExW(
        WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        cfg::kClassName, L"", WS_POPUP,
        rc.left, rc.top, rc.right - rc.left, rc.bottom - rc.top,
        nullptr, nullptr, inst, nullptr);
    if (!wnd) return nullptr;

    SetLayeredWindowAttributes(wnd, cfg::kColorKey, 0, LWA_COLORKEY);
    ShowWindow(wnd, SW_SHOWNOACTIVATE);
    return wnd;
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------
int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, PWSTR, int)
{
    HWND target = FindWindowW(nullptr, cfg::kTargetTitle);
    RECT rc{};
    if (!GetClientRectScreen(target, rc))
        rc = { 0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN) };

    HWND overlay = CreateOverlayWindow(inst, rc);
    if (!overlay) return 1;
    g_bb.Create(overlay, rc.right - rc.left, rc.bottom - rc.top);

    MSG msg{};
    bool running = true;
    while (running) {
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) { running = false; break; }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if (!running) break;
        if (GetAsyncKeyState(VK_END) & 1) { DestroyWindow(overlay); continue; }

        // Track target window
        if (target && !IsWindow(target)) { DestroyWindow(overlay); continue; }
        if (target && GetClientRectScreen(target, rc)) {
            int w = rc.right - rc.left, h = rc.bottom - rc.top;
            SetWindowPos(overlay, HWND_TOPMOST, rc.left, rc.top, w, h,
                         SWP_NOACTIVATE | SWP_NOOWNERZORDER);
            g_bb.Resize(overlay, w, h);
        }

        // Frame
        g_bb.Clear();
        // Feed from your game's own debug/telemetry source here.
        DrawPlayer(g_bb, 200, 150, 60, 140, 75.0f, 100.0f);
        DrawPlayer(g_bb, 400, 180, 45, 105, 20.0f, 100.0f);
        g_bb.Present(overlay);

        Sleep(cfg::kFrameMs);
    }
    return 0;
}
