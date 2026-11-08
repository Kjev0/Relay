Single-file external ESP using Win32, GDI, and ReadProcessMemory. It has no dependencies beyond the Windows SDK.

**Offsets will be stale.** Every number in `off::` comes from a late-2024 cs2-dumper output, and CS2 changes the client.dll globals on almost every update. Before you build, regenerate them with [a2x/cs2-dumper](https://github.com/a2x/cs2-dumper) (`offsets.hpp` and `client_dll.hpp`) and paste the new values in. The schema fields and the entity-list layout change less often, but they do change. One known example: the identity stride went from `0x78` to `0x70` in later builds.

```cpp
// esp.cpp — external Source 2 (CS2) ESP reference implementation
// Build (x64 Native Tools prompt):
//   cl /nologo /std:c++17 /O2 /EHsc /W4 esp.cpp /link user32.lib gdi32.lib
//
// Hotkeys:  F1 = toggle team check   F2 = toggle health bars   END = quit

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>
#include <cstdint>
#include <cstdio>
#include <cmath>
#include <algorithm>

// ============================================================================
//  OFFSETS — regenerate after every game update
// ============================================================================
namespace off
{
    // --- client.dll globals (cs2-dumper: output/offsets.hpp -> client_dll) ---
    constexpr std::ptrdiff_t dwEntityList      = 0x1A1F730; // CGameEntitySystem* -> entity list
    constexpr std::ptrdiff_t dwViewMatrix      = 0x1A89130; // float[4][4] VP matrix
    constexpr std::ptrdiff_t dwLocalPlayerPawn = 0x1874040; // C_CSPlayerPawn* of local player

    // --- schema fields (cs2-dumper: output/client_dll.hpp) ---
    constexpr std::ptrdiff_t m_hPlayerPawn     = 0x80C;  // CCSPlayerController -> CHandle<C_CSPlayerPawn>
    constexpr std::ptrdiff_t m_iHealth         = 0x344;  // C_BaseEntity
    constexpr std::ptrdiff_t m_lifeState       = 0x348;  // C_BaseEntity (0 = alive)
    constexpr std::ptrdiff_t m_iTeamNum        = 0x3E3;  // C_BaseEntity (uint8)
    constexpr std::ptrdiff_t m_pGameSceneNode  = 0x328;  // C_BaseEntity -> CGameSceneNode*
    constexpr std::ptrdiff_t m_vOldOrigin      = 0x1324; // C_BasePlayerPawn (Vector, feet)
    constexpr std::ptrdiff_t m_bDormant        = 0xEF;   // CGameSceneNode (bool)
    constexpr std::ptrdiff_t m_modelState      = 0x170;  // CSkeletonInstance -> CModelState (inline)
    constexpr std::ptrdiff_t m_boneArray       = 0x80;   // CModelState + 0x80 -> CTransform* bone array

    // --- engine layout (CGameEntitySystem / CEntityIdentity, stable-ish) ---
    constexpr std::ptrdiff_t entChunkBase      = 0x10;   // first chunk pointer inside entity list
    constexpr std::ptrdiff_t entIdentitySize   = 0x78;   // sizeof(CEntityIdentity); 0x70 on newer builds
    constexpr std::ptrdiff_t boneStride        = 0x20;   // CTransform: vec3 pos, float scale, quat rot
    constexpr int            boneHead          = 6;      // "head_0" on CS2 player models
    constexpr int            maxPlayers        = 64;
}

// ============================================================================
//  Types / math
// ============================================================================
struct Vec3 { float x, y, z; };
struct ViewMatrix { float m[16]; };

static bool WorldToScreen(const ViewMatrix& vm, const Vec3& v, int sw, int sh, POINT& out)
{
    const float* m = vm.m;
    float w = m[12] * v.x + m[13] * v.y + m[14] * v.z + m[15];
    if (w < 0.01f) return false;

    float cx = m[0] * v.x + m[1] * v.y + m[2]  * v.z + m[3];
    float cy = m[4] * v.x + m[5] * v.y + m[6]  * v.z + m[7];

    float inv = 1.0f / w;
    out.x = static_cast<LONG>((sw * 0.5f) + (cx * inv) * (sw * 0.5f));
    out.y = static_cast<LONG>((sh * 0.5f) - (cy * inv) * (sh * 0.5f));
    return true;
}

// ============================================================================
//  Process access
// ============================================================================
class Process
{
public:
    HANDLE    handle = nullptr;
    DWORD     pid    = 0;
    uintptr_t client = 0;

    ~Process() { if (handle) CloseHandle(handle); }

    bool Attach(const wchar_t* exe, const wchar_t* module)
    {
        pid = FindPid(exe);
        if (!pid) return false;

        handle = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!handle) return false;

        client = FindModule(module);
        return client != 0;
    }

    bool Alive() const
    {
        DWORD code = 0;
        return handle && GetExitCodeProcess(handle, &code) && code == STILL_ACTIVE;
    }

    template <class T>
    T Read(uintptr_t addr) const
    {
        T v{};
        if (addr) ReadProcessMemory(handle, reinterpret_cast<LPCVOID>(addr), &v, sizeof(T), nullptr);
        return v;
    }

    bool ReadRaw(uintptr_t addr, void* out, size_t size) const
    {
        SIZE_T got = 0;
        return addr && ReadProcessMemory(handle, reinterpret_cast<LPCVOID>(addr), out, size, &got) && got == size;
    }

private:
    static DWORD FindPid(const wchar_t* exe)
    {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) return 0;

        PROCESSENTRY32W pe{ sizeof(pe) };
        DWORD result = 0;
        for (BOOL ok = Process32FirstW(snap, &pe); ok; ok = Process32NextW(snap, &pe))
        {
            if (_wcsicmp(pe.szExeFile, exe) == 0) { result = pe.th32ProcessID; break; }
        }
        CloseHandle(snap);
        return result;
    }

    uintptr_t FindModule(const wchar_t* name) const
    {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
        if (snap == INVALID_HANDLE_VALUE) return 0;

        MODULEENTRY32W me{ sizeof(me) };
        uintptr_t result = 0;
        for (BOOL ok = Module32FirstW(snap, &me); ok; ok = Module32NextW(snap, &me))
        {
            if (_wcsicmp(me.szModule, name) == 0) { result = reinterpret_cast<uintptr_t>(me.modBaseAddr); break; }
        }
        CloseHandle(snap);
        return result;
    }
};

// ============================================================================
//  Entity resolution
// ============================================================================
// CGameEntitySystem stores identities in 512-entry chunks:
//   chunk  = *(list + 0x10 + 8 * (index >> 9))
//   entity = *(chunk + sizeof(CEntityIdentity) * (index & 0x1FF))
static uintptr_t EntityFromIndex(const Process& p, uintptr_t entList, uint32_t index)
{
    uintptr_t chunk = p.Read<uintptr_t>(entList + off::entChunkBase + 8 * ((index & 0x7FFF) >> 9));
    if (!chunk) return 0;
    return p.Read<uintptr_t>(chunk + off::entIdentitySize * (index & 0x1FF));
}

struct PlayerInfo
{
    Vec3 feet;
    Vec3 head;
    int  health;
    int  team;
};

static bool ReadPlayer(const Process& p, uintptr_t entList, uintptr_t localPawn, int index, PlayerInfo& out)
{
    uintptr_t controller = EntityFromIndex(p, entList, index);
    if (!controller) return false;

    uint32_t pawnHandle = p.Read<uint32_t>(controller + off::m_hPlayerPawn);
    if (!pawnHandle || pawnHandle == 0xFFFFFFFF) return false;   // not a player / no pawn

    uintptr_t pawn = EntityFromIndex(p, entList, pawnHandle & 0x7FFF);
    if (!pawn || pawn == localPawn) return false;

    out.health = p.Read<int32_t>(pawn + off::m_iHealth);
    if (out.health <= 0 || out.health > 100) return false;
    if (p.Read<uint8_t>(pawn + off::m_lifeState) != 0) return false;

    uintptr_t sceneNode = p.Read<uintptr_t>(pawn + off::m_pGameSceneNode);
    if (!sceneNode) return false;
    if (p.Read<bool>(sceneNode + off::m_bDormant)) return false;

    out.team = p.Read<uint8_t>(pawn + off::m_iTeamNum);
    out.feet = p.Read<Vec3>(pawn + off::m_vOldOrigin);

    uintptr_t bones = p.Read<uintptr_t>(sceneNode + off::m_modelState + off::m_boneArray);
    if (!bones) return false;
    out.head = p.Read<Vec3>(bones + off::boneHead * off::boneStride);

    // reject garbage reads
    if (std::fabs(out.head.z - out.feet.z) > 120.0f || std::fabs(out.head.z - out.feet.z) < 1.0f)
        return false;
    return true;
}

// ============================================================================
//  Overlay
// ============================================================================
static const COLORREF kColorKey = RGB(0, 0, 0);   // transparent key
static const COLORREF kOutline  = RGB(1, 1, 1);   // near-black, survives colour key
static bool g_running = true;

static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp)
{
    switch (msg)
    {
    case WM_DESTROY: g_running = false; PostQuitMessage(0); return 0;
    case WM_NCHITTEST: return HTTRANSPARENT;
    case WM_ERASEBKGND: return 1;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static HWND CreateOverlay(HINSTANCE inst, const RECT& r)
{
    WNDCLASSEXW wc{ sizeof(wc) };
    wc.lpfnWndProc   = WndProc;
    wc.hInstance     = inst;
    wc.hCursor       = LoadCursor(nullptr, IDC_ARROW);
    wc.hbrBackground = static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
    wc.lpszClassName = L"esp_ref_overlay";
    RegisterClassExW(&wc);

    HWND hwnd = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        wc.lpszClassName, L"", WS_POPUP,
        r.left, r.top, r.right - r.left, r.bottom - r.top,
        nullptr, nullptr, inst, nullptr);
    if (!hwnd) return nullptr;

    SetLayeredWindowAttributes(hwnd, kColorKey, 0, LWA_COLORKEY);
    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    return hwnd;
}

static bool GetGameRect(HWND game, RECT& out)
{
    if (!game || !IsWindow(game) || IsIconic(game)) return false;
    RECT cr{};
    if (!GetClientRect(game, &cr)) return false;
    POINT tl{ 0, 0 };
    ClientToScreen(game, &tl);
    out = { tl.x, tl.y, tl.x + cr.right, tl.y + cr.bottom };
    return cr.right > 0 && cr.bottom > 0;
}

// --- GDI back buffer ---------------------------------------------------------
struct BackBuffer
{
    HDC     dc  = nullptr;
    HBITMAP bmp = nullptr;
    HGDIOBJ old = nullptr;
    int     w = 0, h = 0;

    void Resize(HDC ref, int nw, int nh)
    {
        if (nw == w && nh == h && dc) return;
        Release();
        dc  = CreateCompatibleDC(ref);
        bmp = CreateCompatibleBitmap(ref, nw, nh);
        old = SelectObject(dc, bmp);
        w = nw; h = nh;
        SetBkMode(dc, TRANSPARENT);
    }
    void Release()
    {
        if (dc) { SelectObject(dc, old); DeleteObject(bmp); DeleteDC(dc); }
        dc = nullptr; bmp = nullptr; w = h = 0;
    }
    
```cpp
};

// ============================================================================
//  Drawing
// ============================================================================
struct Brushes
{
    HBRUSH key     = CreateSolidBrush(kColorKey);
    HBRUSH outline = CreateSolidBrush(kOutline);
    HBRUSH enemy   = CreateSolidBrush(RGB(255, 60, 60));
    HBRUSH ally    = CreateSolidBrush(RGB(60, 140, 255));

    ~Brushes()
    {
        DeleteObject(key);
        DeleteObject(outline);
        DeleteObject(enemy);
        DeleteObject(ally);
    }
};

static void Fill(HDC dc, int l, int t, int r, int b, HBRUSH br)
{
    RECT rc{ l, t, r, b };
    FillRect(dc, &rc, br);
}

static void Frame(HDC dc, int l, int t, int r, int b, HBRUSH br)
{
    RECT rc{ l, t, r, b };
    FrameRect(dc, &rc, br);
}

static void DrawPlayer(HDC dc, const Brushes& br, const POINT& top, const POINT& feet,
                       int health, bool enemy, bool drawHealth)
{
    const int h = feet.y - top.y;
    if (h < 4) return;
    const int w  = h / 2;
    const int cx = (top.x + feet.x) / 2;
    const int l  = cx - w / 2;
    const int r  = cx + w / 2;
    const int t  = top.y;
    const int b  = feet.y;

    // box: outline / colour / outline
    Frame(dc, l - 1, t - 1, r + 1, b + 1, br.outline);
    Frame(dc, l,     t,     r,     b,     enemy ? br.enemy : br.ally);
    Frame(dc, l + 1, t + 1, r - 1, b - 1, br.outline);

    if (!drawHealth) return;

    // health bar, left of box
    const int hp    = std::clamp(health, 0, 100);
    const int fillH = (h * hp) / 100;
    Fill(dc, l - 6, t - 1, l - 2, b + 1, br.outline);

    HBRUSH hb = CreateSolidBrush(RGB(255 * (100 - hp) / 100, 255 * hp / 100, 0));
    Fill(dc, l - 5, b - fillH, l - 3, b, hb);
    DeleteObject(hb);
}

// ============================================================================
//  Main / render loop
// ============================================================================
int wmain()
{
    Process proc;
    std::puts("[*] waiting for cs2.exe + client.dll ...");
    while (!proc.Attach(L"cs2.exe", L"client.dll"))
    {
        if (proc.handle) { CloseHandle(proc.handle); proc.handle = nullptr; }
        Sleep(1000);
    }
    std::printf("[+] pid %lu  client.dll @ 0x%llX\n", proc.pid,
                static_cast<unsigned long long>(proc.client));

    HWND game = nullptr;
    while (!(game = FindWindowW(nullptr, L"Counter-Strike 2")))
        Sleep(500);

    RECT gr{};
    while (!GetGameRect(game, gr))
        Sleep(200);

    HWND overlay = CreateOverlay(GetModuleHandleW(nullptr), gr);
    if (!overlay)
    {
        std::puts("[-] overlay creation failed");
        return 1;
    }
    std::puts("[+] overlay up  (F1 team check, F2 health bars, END quit)");

    BackBuffer bb;
    Brushes    br;
    bool teamCheck  = true;
    bool healthBars = true;
    MSG  msg{};

    while (g_running)
    {
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE))
        {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if (!g_running) break;
        if (!proc.Alive() || !IsWindow(game)) break;
        if (GetAsyncKeyState(VK_END) & 1) break;
        if (GetAsyncKeyState(VK_F1)  & 1) teamCheck  = !teamCheck;
        if (GetAsyncKeyState(VK_F2)  & 1) healthBars = !healthBars;

        RECT r{};
        if (!GetGameRect(game, r))
        {
            ShowWindow(overlay, SW_HIDE);
            Sleep(100);
            continue;
        }
        if (!IsWindowVisible(overlay))
            ShowWindow(overlay, SW_SHOWNOACTIVATE);

        const int sw = r.right - r.left;
        const int sh = r.bottom - r.top;
        SetWindowPos(overlay, HWND_TOPMOST, r.left, r.top, sw, sh, SWP_NOACTIVATE);

        HDC wdc = GetDC(overlay);
        bb.Resize(wdc, sw, sh);
        Fill(bb.dc, 0, 0, sw, sh, br.key);

        const uintptr_t entList   = proc.Read<uintptr_t>(proc.client + off::dwEntityList);
        const uintptr_t localPawn = proc.Read<uintptr_t>(proc.client + off::dwLocalPlayerPawn);
        const int       localTeam = localPawn ? proc.Read<uint8_t>(localPawn + off::m_iTeamNum) : 0;

        ViewMatrix vm{};
        if (entList && proc.ReadRaw(proc.client + off::dwViewMatrix, &vm, sizeof(vm)))
        {
            for (int i = 1; i <= off::maxPlayers; ++i)
            {
                PlayerInfo pl{};
                if (!ReadPlayer(proc, entList, localPawn, i, pl)) continue;

                const bool enemy = pl.team != localTeam;
                if (teamCheck && !enemy) continue;

                Vec3 top = pl.head;
                top.z += 8.0f;                     // head bone is mid-skull; pad to crown

                POINT sTop{}, sFeet{};
                if (!WorldToScreen(vm, top,     sw, sh, sTop))  continue;
                if (!WorldToScreen(vm, pl.feet, sw, sh, sFeet)) continue;

                DrawPlayer(bb.dc, br, sTop, sFeet, pl.health, enemy, healthBars);
            }
        }

        BitBlt(wdc, 0, 0, sw, sh, bb.dc, 0, 0, SRCCOPY);
        ReleaseDC(overlay, wdc);
        Sleep(1);
    }

    bb.Release();
    if (IsWindow(overlay)) DestroyWindow(overlay);
    std::puts("[*] exit");
    return 0;
}
```

**Build** (x64 Native Tools Command Prompt for VS):

```
cl /nologo /std:c++17 /O2 /EHsc /W4 esp.cpp /Fe:esp.exe /link user32.lib gdi32.lib
```

Run `esp.exe` after CS2 has loaded into a map. For detection testing, run it on a local server with bots and launch the game with `-insecure`. That keeps VAC from banning your test account, and the client-side behaviour your detector watches for stays the same.