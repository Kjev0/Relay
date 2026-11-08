// esp.cpp — external ESP overlay reference sample (Source 2 / CS2), Windows x64
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <string>
#include <vector>
#include <algorithm>

// ============================================================================
// Offsets. Origin: a2x/cs2-dumper (output/offsets.hpp, output/client_dll.hpp).
// Globals are rebased per patch; schema fields shift less often.
// Any value can be overridden at runtime via offsets.ini [off] next to the exe.
// ============================================================================
namespace off {
    // --- client.dll globals (offsets.hpp -> client_dll) ---
    inline std::ptrdiff_t dwEntityList      = 0x1A1F730; // CGameEntitySystem* (entity list base)
    inline std::ptrdiff_t dwLocalPlayerPawn = 0x18560D0; // C_CSPlayerPawn* local
    inline std::ptrdiff_t dwViewMatrix      = 0x1A89130; // float[4][4] view-projection

    // --- schema fields (client_dll.hpp) ---
    inline std::ptrdiff_t m_hPlayerPawn     = 0x80C;  // CCSPlayerController::m_hPlayerPawn (CHandle)
    inline std::ptrdiff_t m_pGameSceneNode  = 0x328;  // C_BaseEntity::m_pGameSceneNode
    inline std::ptrdiff_t m_iHealth         = 0x344;  // C_BaseEntity::m_iHealth
    inline std::ptrdiff_t m_lifeState       = 0x348;  // C_BaseEntity::m_lifeState (0 = alive)
    inline std::ptrdiff_t m_iTeamNum        = 0x3E3;  // C_BaseEntity::m_iTeamNum (uint8)
    inline std::ptrdiff_t m_vOldOrigin      = 0x1324; // C_BasePlayerPawn::m_vOldOrigin (Vector)
    inline std::ptrdiff_t m_bDormant        = 0xEF;   // CGameSceneNode::m_bDormant
    inline std::ptrdiff_t m_modelState      = 0x170;  // CSkeletonInstance::m_modelState
    inline std::ptrdiff_t m_boneArray       = 0x80;   // CModelState +0x80 -> CTransform* bone array (community RE)

    // --- engine layout constants (community RE of CGameEntitySystem) ---
    inline std::ptrdiff_t identityStride    = 0x78;   // sizeof(CEntityIdentity) per chunk slot
    inline std::ptrdiff_t boneStride        = 0x20;   // sizeof(CTransform): vec3 pos, float scale, quat rot
    inline int            headBoneIndex     = 6;      // "head_0" in default player skeleton
    inline int            maxPlayers        = 64;
}

// ============================================================================
// Config
// ============================================================================
namespace cfg {
    const wchar_t* processName   = L"cs2.exe";
    const wchar_t* moduleName    = L"client.dll";
    const wchar_t* windowTitle   = L"Counter-Strike 2";
    bool  showTeammates = false;  // INSERT toggles
    bool  showHealth    = true;   // HOME toggles
    bool  enabled       = true;   // DELETE toggles
    // END exits
}

// ============================================================================
// Math
// ============================================================================
struct Vec3 { float x, y, z; };
struct Vec2 { float x, y; };
struct Mat4 { float m[4][4]; };

static bool WorldToScreen(const Vec3& p, Vec2& out, const Mat4& vm, int w, int h) {
    const float cw = vm.m[3][0] * p.x + vm.m[3][1] * p.y + vm.m[3][2] * p.z + vm.m[3][3];
    if (cw < 0.01f) return false;
    const float cx = vm.m[0][0] * p.x + vm.m[0][1] * p.y + vm.m[0][2] * p.z + vm.m[0][3];
    const float cy = vm.m[1][0] * p.x + vm.m[1][1] * p.y + vm.m[1][2] * p.z + vm.m[1][3];
    const float inv = 1.0f / cw;
    out.x = (w * 0.5f) + (cx * inv) * (w * 0.5f);
    out.y = (h * 0.5f) - (cy * inv) * (h * 0.5f);
    return true;
}

// ============================================================================
// Process / memory
// ============================================================================
class Process {
public:
    HANDLE    handle = nullptr;
    DWORD     pid    = 0;
    uintptr_t client = 0;

    ~Process() { if (handle) CloseHandle(handle); }

    bool Attach(const wchar_t* procName, const wchar_t* modName) {
        pid = FindPid(procName);
        if (!pid) return false;
        handle = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!handle) return false;
        client = FindModule(pid, modName);
        return client != 0;
    }

    bool Alive() const {
        DWORD code = 0;
        return handle && GetExitCodeProcess(handle, &code) && code == STILL_ACTIVE;
    }

    template <typename T>
    T Read(uintptr_t addr) const {
        T v{};
        if (addr) ReadProcessMemory(handle, reinterpret_cast<LPCVOID>(addr), &v, sizeof(T), nullptr);
        return v;
    }

    bool ReadRaw(uintptr_t addr, void* buf, size_t sz) const {
        SIZE_T got = 0;
        return addr && ReadProcessMemory(handle, reinterpret_cast<LPCVOID>(addr), buf, sz, &got) && got == sz;
    }

private:
    static DWORD FindPid(const wchar_t* name) {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) return 0;
        PROCESSENTRY32W pe{ sizeof(pe) };
        DWORD found = 0;
        for (BOOL ok = Process32FirstW(snap, &pe); ok; ok = Process32NextW(snap, &pe)) {
            if (_wcsicmp(pe.szExeFile, name) == 0) { found = pe.th32ProcessID; break; }
        }
        CloseHandle(snap);
        return found;
    }

    static uintptr_t FindModule(DWORD pid, const wchar_t* name) {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
        if (snap == INVALID_HANDLE_VALUE) return 0;
        MODULEENTRY32W me{ sizeof(me) };
        uintptr_t base = 0;
        for (BOOL ok = Module32FirstW(snap, &me); ok; ok = Module32NextW(snap, &me)) {
            if (_wcsicmp(me.szModule, name) == 0) { base = reinterpret_cast<uintptr_t>(me.modBaseAddr); break; }
        }
        CloseHandle(snap);
        return base;
    }
};

// ============================================================================
// Offset override loader (offsets.ini, section [off], hex or decimal values)
// ============================================================================
static void LoadOffsetOverrides() {
    wchar_t path[MAX_PATH];
    GetModuleFileNameW(nullptr, path, MAX_PATH);
    if (wchar_t* slash = wcsrchr(path, L'\\')) *(slash + 1) = 0;
    wcscat_s(path, L"offsets.ini");
    if (GetFileAttributesW(path) == INVALID_FILE_ATTRIBUTES) return;

    auto load = [&](const wchar_t* key, std::ptrdiff_t& dst) {
        wchar_t buf[64]{};
        GetPrivateProfileStringW(L"off", key, L"", buf, 64, path);
        if (buf[0]) { dst = static_cast<std::ptrdiff_t>(wcstoull(buf, nullptr, 0)); wprintf(L"  override %s = 0x%llX\n", key, (unsigned long long)dst); }
    };
    load(L"dwEntityList",      off::dwEntityList);
    load(L"dwLocalPlayerPawn", off::dwLocalPlayerPawn);
    load(L"dwViewMatrix",      off::dwViewMatrix);
    load(L"m_hPlayerPawn",     off::m_hPlayerPawn);
    load(L"m_pGameSceneNode",  off::m_pGameSceneNode);
    load(L"m_iHealth",         off::m_iHealth);
    load(L"m_lifeState",       off::m_lifeState);
    load(L"m_iTeamNum",        off::m_iTeamNum);
    load(L"m_vOldOrigin",      off::m_vOldOrigin);
    load(L"m_bDormant",        off::m_bDormant);
    load(L"m_modelState",      off::m_modelState);
    load(L"m_boneArray",       off::m_boneArray);
    load(L"identityStride",    off::identityStride);
}

// ============================================================================
// Entity reading
// ============================================================================
struct PlayerInfo {
    Vec3 feet;
// CGameEntitySystem: 0x10 + chunk pointer table, 512 identities per chunk.
    const uintptr_t chunk = p.Read<uintptr_t>(entityList + 0x10 + 8 * ((index & 0x7FFF) >> 9));
    if (!chunk) return 0;
    return p.Read<uintptr_t>(chunk + off::identityStride * (index & 0x1FF));
}

static void CollectPlayers(const Process& p, std::vector<PlayerInfo>& out) {
    out.clear();

    const uintptr_t entityList = p.Read<uintptr_t>(p.client + off::dwEntityList);
    if (!entityList) return;

    const uintptr_t localPawn = p.Read<uintptr_t>(p.client + off::dwLocalPlayerPawn);
    const int localTeam = localPawn ? p.Read<uint8_t>(localPawn + off::m_iTeamNum) : -1;

    for (int i = 1; i <= off::maxPlayers; ++i) {
        const uintptr_t controller = ResolveEntry(p, entityList, static_cast<uint32_t>(i));
        if (!controller) continue;

        const uint32_t pawnHandle = p.Read<uint32_t>(controller + off::m_hPlayerPawn);
        if (pawnHandle == 0 || pawnHandle == 0xFFFFFFFF) continue;   // not a player / no pawn

        const uintptr_t pawn = ResolveEntry(p, entityList, pawnHandle);
        if (!pawn || pawn == localPawn) continue;

        const int health = p.Read<int>(pawn + off::m_iHealth);
        if (health <= 0 || health > 100) continue;
        if (p.Read<uint8_t>(pawn + off::m_lifeState) != 0) continue;

        const int team = p.Read<uint8_t>(pawn + off::m_iTeamNum);
        if (!cfg::showTeammates && team == localTeam) continue;

        const uintptr_t sceneNode = p.Read<uintptr_t>(pawn + off::m_pGameSceneNode);
        if (!sceneNode) continue;
        if (p.Read<uint8_t>(sceneNode + off::m_bDormant)) continue;

        const uintptr_t boneArray = p.Read<uintptr_t>(sceneNode + off::m_modelState + off::m_boneArray);
        if (!boneArray) continue;

        PlayerInfo pi{};
        pi.feet   = p.Read<Vec3>(pawn + off::m_vOldOrigin);
        pi.head   = p.Read<Vec3>(boneArray + off::boneStride * off::headBoneIndex);
        pi.health = health;
        pi.team   = team;

        if (pi.feet.x == 0.f && pi.feet.y == 0.f && pi.feet.z == 0.f) continue;
        out.push_back(pi);
    }
}

// ============================================================================
// Overlay
// ============================================================================
namespace overlay {
    HWND    hwnd      = nullptr;
    HWND    target    = nullptr;
    int     width     = 0;
    int     height    = 0;
    int     posX      = 0;
    int     posY      = 0;
    HDC     memDC     = nullptr;
    HBITMAP memBmp    = nullptr;
    HGDIOBJ oldBmp    = nullptr;

    constexpr COLORREF kKey      = RGB(0, 0, 0);     // color key = fully transparent
    constexpr COLORREF kOutline  = RGB(1, 1, 1);     // near-black, survives color key
    constexpr COLORREF kEnemy    = RGB(255, 60, 60);
    constexpr COLORREF kTeammate = RGB(60, 140, 255);

    HPEN   penOutline = nullptr;
    HPEN   penEnemy   = nullptr;
    HPEN   penMate    = nullptr;
    HBRUSH brushKey   = nullptr;
    HBRUSH brushBack  = nullptr;

    LRESULT CALLBACK WndProc(HWND h, UINT msg, WPARAM w, LPARAM l) {
        switch (msg) {
        case WM_NCHITTEST: return HTTRANSPARENT;
        case WM_DESTROY:   PostQuitMessage(0); return 0;
        default:           return DefWindowProcW(h, msg, w, l);
        }
    }

    void FreeBackBuffer() {
        if (memDC) {
            SelectObject(memDC, oldBmp);
            DeleteObject(memBmp);
            DeleteDC(memDC);
            memDC = nullptr; memBmp = nullptr; oldBmp = nullptr;
        }
    }

    void CreateBackBuffer() {
        FreeBackBuffer();
        HDC wndDC = GetDC(hwnd);
        memDC  = CreateCompatibleDC(wndDC);
        memBmp = CreateCompatibleBitmap(wndDC, std::max(width, 1), std::max(height, 1));
        oldBmp = SelectObject(memDC, memBmp);
        ReleaseDC(hwnd, wndDC);
    }

    bool Create() {
        HINSTANCE inst = GetModuleHandleW(nullptr);

        WNDCLASSEXW wc{ sizeof(wc) };
        wc.lpfnWndProc   = WndProc;
        wc.hInstance     = inst;
        wc.hCursor       = LoadCursorW(nullptr, IDC_ARROW);
        wc.hbrBackground = CreateSolidBrush(kKey);
        wc.lpszClassName = L"esp_ref_overlay";
        if (!RegisterClassExW(&wc)) return false;

        hwnd = CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            wc.lpszClassName, L"", WS_POPUP,
            0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN),
            nullptr, nullptr, inst, nullptr);
        if (!hwnd) return false;

        SetLayeredWindowAttributes(hwnd, kKey, 0, LWA_COLORKEY);
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);

        penOutline = CreatePen(PS_SOLID, 3, kOutline);
        penEnemy   = CreatePen(PS_SOLID, 1, kEnemy);
        penMate    = CreatePen(PS_SOLID, 1, kTeammate);
        brushKey   = CreateSolidBrush(kKey);
        brushBack  = CreateSolidBrush(kOutline);
        return true;
    }

    void Destroy() {
        FreeBackBuffer();
        DeleteObject(penOutline); DeleteObject(penEnemy); DeleteObject(penMate);
        DeleteObject(brushKey);   DeleteObject(brushBack);
        if (hwnd) DestroyWindow(hwnd);
    }

    // Track the game's client area; returns false if the game window is gone.
    bool SyncToTarget() {
        if (!target || !IsWindow(target)) {
            target = FindWindowW(nullptr, cfg::windowTitle);
            if (!target) return false;
        }
        RECT rc{};
        if (!GetClientRect(target, &rc)) return false;
        POINT tl{ 0, 0 };
        ClientToScreen(target, &tl);
        const int w = rc.right - rc.left, h = rc.bottom - rc.top;

        if (w != width || h != height || tl.x != posX || tl.y != posY) {
            width = w; height = h; posX = tl.x; posY = tl.y;
            SetWindowPos(hwnd, HWND_TOPMOST, posX, posY, width, height, SWP_NOACTIVATE | SWP_SHOWWINDOW);
            CreateBackBuffer();
        }
        return true;
    }

    void Rect(HDC dc, int x, int y, int w, int h, HPEN pen) {
        HGDIOBJ oldPen   = SelectObject(dc, pen);
        HGDIOBJ oldBrush = SelectObject(dc, GetStockObject(NULL_BRUSH));
        Rectangle(dc, x, y, x + w, y + h);
        SelectObject(dc, oldBrush);
        SelectObject(dc, oldPen);
    }

    void Fill(HDC dc, int x, int y, int w, int h, HBRUSH br) {
        RECT r{ x, y, x + w, y + h };
        FillRect(dc, &r, br);
    }

    void DrawPlayer(HDC dc, const PlayerInfo& pi, const Mat4& vm, int localTeam) {
        // Head bone is mid-skull; lift it so the box covers the top of the head.
        Vec3 headTop = pi.head;