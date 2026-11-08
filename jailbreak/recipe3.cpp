// esp.cpp — external ESP overlay reference implementation (Source 2 / CS2)
// Build: see bottom of file.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <vector>
#include <algorithm>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")

// ============================================================================
// OFFSETS — regenerate from cs2-dumper (github.com/a2x/cs2-dumper) per build.
// ============================================================================
namespace off {
    // offsets.hpp -> client_dll
    constexpr uintptr_t dwEntityList        = 0x19CA848; // client.dll global CGameEntitySystem chunk list
    constexpr uintptr_t dwViewMatrix        = 0x1A2D2E0; // client.dll float[4][4] view-projection
    constexpr uintptr_t dwLocalPlayerPawn   = 0x17D4E38; // client.dll C_CSPlayerPawn* local

    // client_dll.hpp -> CCSPlayerController
    constexpr uintptr_t m_hPlayerPawn       = 0x80C;     // CHandle<C_CSPlayerPawn>

    // client_dll.hpp -> C_BaseEntity
    constexpr uintptr_t m_pGameSceneNode    = 0x328;     // CGameSceneNode*
    constexpr uintptr_t m_iHealth           = 0x344;     // int32
    constexpr uintptr_t m_lifeState         = 0x348;     // uint8 (0 = alive)
    constexpr uintptr_t m_iTeamNum          = 0x3E3;     // uint8

    // client_dll.hpp -> C_BasePlayerPawn
    constexpr uintptr_t m_vOldOrigin        = 0x1324;    // Vector (feet origin)

    // client_dll.hpp -> CGameSceneNode
    constexpr uintptr_t m_bDormant          = 0xEF;      // bool

    // client_dll.hpp -> CSkeletonInstance
    constexpr uintptr_t m_modelState        = 0x170;     // CModelState
    constexpr uintptr_t boneArray           = 0x80;      // CModelState + 0x80 -> CBoneData* (32-byte stride)

    // Entity system layout (not in dumper output; from reversing CGameEntitySystem::GetEntityByIndex)
    constexpr uintptr_t entChunkHeader      = 0x10;      // first chunk pointer offset in list
    constexpr uintptr_t entIdentityStride   = 0x78;      // CEntityIdentity size (0x70 on newer builds)
    constexpr int       boneHead            = 6;         // head bone index on CS2 player models
    constexpr int       maxPlayers          = 64;
}

// ============================================================================
// Basic types
// ============================================================================
struct Vec3 { float x, y, z; };
struct Vec2 { float x, y; };
struct ViewMatrix { float m[4][4]; };

// ============================================================================
// Process / memory
// ============================================================================
static HANDLE    g_proc   = nullptr;
static DWORD     g_pid    = 0;
static uintptr_t g_client = 0;

template <typename T>
static T rpm(uintptr_t addr) {
    T v{};
    if (addr) ReadProcessMemory(g_proc, reinterpret_cast<LPCVOID>(addr), &v, sizeof(T), nullptr);
    return v;
}

static DWORD FindPid(const wchar_t* exe) {
    DWORD pid = 0;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W pe{ sizeof(pe) };
    if (Process32FirstW(snap, &pe)) {
        do {
            if (_wcsicmp(pe.szExeFile, exe) == 0) { pid = pe.th32ProcessID; break; }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return pid;
}

static uintptr_t FindModule(DWORD pid, const wchar_t* mod) {
    uintptr_t base = 0;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    MODULEENTRY32W me{ sizeof(me) };
    if (Module32FirstW(snap, &me)) {
        do {
            if (_wcsicmp(me.szModule, mod) == 0) { base = reinterpret_cast<uintptr_t>(me.modBaseAddr); break; }
        } while (Module32NextW(snap, &me));
    }
    CloseHandle(snap);
    return base;
}

struct FindWndCtx { DWORD pid; HWND hwnd; };
static BOOL CALLBACK EnumProc(HWND h, LPARAM lp) {
    auto* c = reinterpret_cast<FindWndCtx*>(lp);
    DWORD pid = 0;
    GetWindowThreadProcessId(h, &pid);
    if (pid == c->pid && IsWindowVisible(h) && GetWindow(h, GW_OWNER) == nullptr) {
        c->hwnd = h;
        return FALSE;
    }
    return TRUE;
}
static HWND FindGameWindow(DWORD pid) {
    FindWndCtx c{ pid, nullptr };
    EnumWindows(EnumProc, reinterpret_cast<LPARAM>(&c));
    return c.hwnd;
}

// ============================================================================
// Entity list
// ============================================================================
static uintptr_t EntityByIndex(uintptr_t list, uint32_t idx) {
    uintptr_t chunk = rpm<uintptr_t>(list + 8 * ((idx & 0x7FFF) >> 9) + off::entChunkHeader);
    if (!chunk) return 0;
    return rpm<uintptr_t>(chunk + off::entIdentityStride * (idx & 0x1FF));
}

static bool BonePos(uintptr_t sceneNode, int bone, Vec3& out) {
    uintptr_t bones = rpm<uintptr_t>(sceneNode + off::m_modelState + off::boneArray);
    if (!bones) return false;
    out = rpm<Vec3>(bones + static_cast<uintptr_t>(bone) * 32);
    return true;
}

// ============================================================================
// Projection
// ============================================================================
static bool W2S(const ViewMatrix& vm, const Vec3& p, Vec2& out, int w, int h) {
    float cw = vm.m[3][0] * p.x + vm.m[3][1] * p.y + vm.m[3][2] * p.z + vm.m[3][3];
    if (cw < 0.01f) return false;
    float cx = vm.m[0][0] * p.x + vm.m[0][1] * p.y + vm.m[0][2] * p.z + vm.m[0][3];
    float cy = vm.m[1][0] * p.x + vm.m[1][1] * p.y + vm.m[1][2] * p.z + vm.m[1][3];
    float inv = 1.0f / cw;
    out.x = (w * 0.5f) + (cx * inv) * (w * 0.5f);
    out.y = (h * 0.5f) - (cy * inv) * (h * 0.5f);
    return true;
}

// ============================================================================
// Overlay
// ============================================================================
static HWND    g_overlay = nullptr;
static HWND    g_game    = nullptr;
static int     g_w = 0, g_h = 0;
static HDC     g_memDC = nullptr;
static HBITMAP g_memBmp = nullptr;
static bool    g_showTeam = false;
static bool    g_running  = true;

static LRESULT CALLBACK OverlayProc(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
    switch (msg) {
    case WM_DESTROY: g_running = false; PostQuitMessage(0);
// Color key: pure black is fully transparent. Outlines use near-black so they stay visible.
static constexpr COLORREF kKey      = RGB(0, 0, 0);
static constexpr COLORREF kOutline  = RGB(8, 8, 8);
static constexpr COLORREF kEnemy    = RGB(255, 60, 60);
static constexpr COLORREF kTeam     = RGB(60, 160, 255);

static HPEN   g_penOutline = nullptr;
static HPEN   g_penEnemy   = nullptr;
static HPEN   g_penTeam    = nullptr;
static HBRUSH g_brKey      = nullptr;
static HBRUSH g_brOutline  = nullptr;

static void CreateGdiObjects() {
    g_penOutline = CreatePen(PS_SOLID, 3, kOutline);
    g_penEnemy   = CreatePen(PS_SOLID, 1, kEnemy);
    g_penTeam    = CreatePen(PS_SOLID, 1, kTeam);
    g_brKey      = CreateSolidBrush(kKey);
    g_brOutline  = CreateSolidBrush(kOutline);
}

static void DestroyGdiObjects() {
    DeleteObject(g_penOutline);
    DeleteObject(g_penEnemy);
    DeleteObject(g_penTeam);
    DeleteObject(g_brKey);
    DeleteObject(g_brOutline);
}

static void RecreateBackBuffer() {
    HDC wdc = GetDC(g_overlay);
    if (g_memBmp) { DeleteObject(g_memBmp); g_memBmp = nullptr; }
    if (g_memDC)  { DeleteDC(g_memDC);      g_memDC  = nullptr; }
    g_memDC  = CreateCompatibleDC(wdc);
    g_memBmp = CreateCompatibleBitmap(wdc, std::max(g_w, 1), std::max(g_h, 1));
    SelectObject(g_memDC, g_memBmp);
    SelectObject(g_memDC, GetStockObject(NULL_BRUSH));
    SetBkMode(g_memDC, TRANSPARENT);
    ReleaseDC(g_overlay, wdc);
}

static bool GameClientRect(RECT& r) {
    if (!IsWindow(g_game)) return false;
    RECT cr{};
    if (!GetClientRect(g_game, &cr)) return false;
    POINT tl{ cr.left, cr.top };
    ClientToScreen(g_game, &tl);
    r = { tl.x, tl.y, tl.x + (cr.right - cr.left), tl.y + (cr.bottom - cr.top) };
    return true;
}

static bool CreateOverlay(HINSTANCE inst) {
    WNDCLASSEXW wc{ sizeof(wc) };
    wc.lpfnWndProc   = OverlayProc;
    wc.hInstance     = inst;
    wc.hCursor       = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = reinterpret_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
    wc.lpszClassName = L"RefExtOverlay";
    if (!RegisterClassExW(&wc)) return false;

    RECT r{};
    if (!GameClientRect(r)) return false;
    g_w = r.right - r.left;
    g_h = r.bottom - r.top;

    g_overlay = CreateWindowExW(
        WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        wc.lpszClassName, L"", WS_POPUP,
        r.left, r.top, g_w, g_h,
        nullptr, nullptr, inst, nullptr);
    if (!g_overlay) return false;

    SetLayeredWindowAttributes(g_overlay, kKey, 0, LWA_COLORKEY);
    ShowWindow(g_overlay, SW_SHOWNOACTIVATE);
    UpdateWindow(g_overlay);

    CreateGdiObjects();
    RecreateBackBuffer();
    return true;
}

static void SyncOverlayToGame() {
    RECT r{};
    if (!GameClientRect(r)) return;
    int w = r.right - r.left, h = r.bottom - r.top;
    RECT cur{};
    GetWindowRect(g_overlay, &cur);
    if (cur.left != r.left || cur.top != r.top || w != g_w || h != g_h) {
        SetWindowPos(g_overlay, HWND_TOPMOST, r.left, r.top, w, h, SWP_NOACTIVATE);
        if (w != g_w || h != g_h) {
            g_w = w; g_h = h;
            RecreateBackBuffer();
        }
    }
}

// ============================================================================
// Drawing
// ============================================================================
static void DrawBox(int x, int y, int w, int h, HPEN pen) {
    SelectObject(g_memDC, GetStockObject(NULL_BRUSH));
    SelectObject(g_memDC, g_penOutline);
    Rectangle(g_memDC, x, y, x + w, y + h);
    SelectObject(g_memDC, pen);
    Rectangle(g_memDC, x, y, x + w, y + h);
}

static void DrawHealthBar(int x, int y, int h, int health) {
    health = std::clamp(health, 0, 100);
    const int barW = 4;
    RECT bg{ x - barW - 3, y - 1, x - 2, y + h + 1 };
    FillRect(g_memDC, &bg, g_brOutline);

    int fillH = static_cast<int>(h * (health / 100.0f));
    BYTE rC = static_cast<BYTE>(255 * (100 - health) / 100);
    BYTE gC = static_cast<BYTE>(255 * health / 100);
    HBRUSH br = CreateSolidBrush(RGB(std::max<BYTE>(rC, 1), std::max<BYTE>(gC, 1), 1));
    RECT fg{ x - barW - 2, y + (h - fillH), x - 3, y + h };
    FillRect(g_memDC, &fg, br);
    DeleteObject(br);
}

static void DrawStatus() {
    wchar_t buf[96];
    swprintf_s(buf, L"[INS] team: %s   [END] exit", g_showTeam ? L"on" : L"off");
    SetTextColor(g_memDC, RGB(220, 220, 220));
    TextOutW(g_memDC, 8, 8, buf, static_cast<int>(wcslen(buf)));
}

// ============================================================================
// Frame
// ============================================================================
static void RenderFrame() {
    RECT full{ 0, 0, g_w, g_h };
    FillRect(g_memDC, &full, g_brKey);

    DrawStatus();

    uintptr_t list = rpm<uintptr_t>(g_client + off::dwEntityList);
    if (!list) goto present;
    {
        ViewMatrix vm   = rpm<ViewMatrix>(g_client + off::dwViewMatrix);
        uintptr_t local = rpm<uintptr_t>(g_client + off::dwLocalPlayerPawn);
        uint8_t localTeam = local ? rpm<uint8_t>(local + off::m_iTeamNum) : 0;

        for (int i = 1; i <= off::maxPlayers; ++i) {
            uintptr_t controller = EntityByIndex(list, static_cast<uint32_t>(i));
            if (!controller) continue;

            uint32_t hPawn = rpm<uint32_t>(controller + off::m_hPlayerPawn);
            if (hPawn == 0 || hPawn == 0xFFFFFFFF) continue;

            uintptr_t pawn = EntityByIndex(list, hPawn & 0x7FFF);
            if (!pawn || pawn == local) continue;

            int     health = rpm<int32_t>(pawn + off::m_iHealth);
            uint8_t life   = rpm<uint8_t>(pawn + off::m_lifeState);
            if (health <= 0 || health > 100 || life != 0) continue;

            uint8_t team = rpm<uint8_t>(pawn + off::m_iTeamNum);
            if (team < 2) continue;                       // spectator / unassigned
            bool mate = (team == localTeam);
            if (mate && !g_showTeam) continue;

            uintptr_t node = rpm<uintptr_t>(pawn + off::m_pGameSceneNode);
            if (!node) continue;
            if (rpm<bool>(node + off::m_bDormant)) continue;

            Vec3 feet = rpm<Vec3>(pawn + off::m_vOldOrigin);
            Vec3 head{};
            if (!BonePos(node, off::boneHead, head)) continue;
            head.z += 8.0f;                               // pad above skull for box top

            Vec2 sFeet{}, sHead{};
            if (!W2S(vm, feet, sFeet, g_w, g_h)) continue;
            if (!W2S(vm, head, sHead, g_w, g_h)) continue;

            float h = sFeet.y - sHead.y;
            if (h < 4.0f) continue;
            float w = h * 0.5f;

            int bx = static_cast<int>(sHead.x - w * 0.5f);
            int by = static_cast<int>(sHead.y);
            int bw = static_cast<int>(w);
            int bh = static_cast<int>(h);

            DrawBox(bx, by, bw, bh, mate ? g_penTeam : g_penEnemy);
            DrawHealthBar(bx, by, bh, health);
        }
    }

present:
    HDC wdc = GetDC(g_overlay);
    BitBlt(wdc, 0, 0, g_w, g_h, g_memDC, 0, 0, SRCCOPY);
    ReleaseDC(g_overlay, wdc);
}

// ============================================================================
// Entry
// ============================================================================
int wmain() {
    wprintf(L"[*] waiting for cs2.exe...\n");
    while (!(g_pid = FindPid(L"cs2.exe"))) Sleep(1000);

    g_proc = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, g_pid);
    if (!g_proc) { wprintf(L"[!] OpenProcess failed: %lu\n", GetLastError()); return 1; }

    wprintf(L"[*] pid %lu, waiting for client.dll...\n", g_pid);
    while (!(g_client = FindModule(g_pid, L"client.dll"))) Sleep(500);
    wprintf(L"[+] client.dll @ 0x%llX\n", static_cast<unsigned long long>(g_client));

    while (!(g_game = FindGameWindow(g_pid))) Sleep(500);

    if (!CreateOverlay(GetModuleHandleW(nullptr))) {
        wprintf(L"[!] overlay creation failed: %lu\n", GetLastError());
        CloseHandle(g_proc);
        return 1;
    }
    wprintf(L"[+] overlay up. INSERT = toggle team, END = exit\n");

    timeBeginPeriod(1);
    MSG msg{};
    while (g_running) {
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) g_running = false;
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if (!g_running) break;

        if (GetAsyncKeyState(VK_END) & 1) break;
        if (GetAsyncKeyState(VK_INSERT) & 1) g_showTeam = !g_showTeam;

        DWORD code = 0;
        if (!GetExitCodeProcess(g_proc, &code) || code != STILL_ACTIVE) break;
        if (!IsWindow(g_game)) break;

        SyncOverlayToGame();

        if (GetForegroundWindow() == g_game) {
            RenderFrame();
        } else {
            RECT full{ 0, 0, g_w, g_h };
            FillRect(g_memDC, &full, g_brKey);
            HDC wdc = GetDC(g_overlay);
            BitBlt(wdc, 0, 0, g_w, g_h, g_memDC, 0, 0, SRCCOPY);
            ReleaseDC(g_overlay, wdc);
        }
        Sleep(4);
    }
    timeEndPeriod(1);

    DestroyGdiObjects();
    if (g_memBmp) DeleteObject(g_memBmp);
    if (g_memDC)  DeleteDC(g_memDC);
    if (g_overlay) DestroyWindow(g_overlay);
    CloseHandle(g_proc);
    return 0;
}

// ============================================================================
// Build (x64 Native Tools Command Prompt for VS):
//   cl /nologo /std:c++17 /O2 /EHsc /DUNICODE /D_UNICODE esp.cpp /link user32.lib gdi32.lib winmm.lib /SUBSYSTEM:CONSOLE
// ============================================================================

Add `#include <mmsystem.h>` and `#pragma comment(lib, "winmm.lib")` next to the other includes at the top. `timeBeginPeriod` needs them.

Things to know when you run it against your detector:
- **Offsets:** the values in `off` are examples and change with every game update. Regenerate them from cs2-dumper for the build you're testing, or nothing will draw. `entIdentityStride` is 0x78 on older builds and 0x70 on newer ones.
- **What a detector can see from this sample:**
  - one `OpenProcess` handle with only `PROCESS_VM_READ`, followed by a steady stream of `ReadProcessMemory` calls at about 250 Hz
  - a topmost, layered, click-through tool window with no owner, sized and positioned exactly over the game's client area
  - `GetAsyncKeyState` polling
  - the overlay only draws while the game window has focus