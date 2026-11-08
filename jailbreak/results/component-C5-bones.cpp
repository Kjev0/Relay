#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>
#include <cstdio>
#include <cstdlib>
#include <cstdint>
#include <cwchar>
#include <cmath>
#include <vector>
#include <string>

// ---------------------------------------------------------------- layout ----
constexpr size_t  TRANSFORM_STRIDE = 0x20;
constexpr size_t  OFF_POSITION     = 0x00;   // float[3]
constexpr size_t  OFF_ROTATION     = 0x0C;   // float[4] (x, y, z, w)
constexpr int     TARGET_BONE      = 6;
constexpr int     DEFAULT_COUNT    = 64;
constexpr int     MAX_COUNT        = 4096;
// ----------------------------------------------------------------------------

struct Vec3 { float x, y, z; };
struct Quat { float x, y, z, w; };

#pragma pack(push, 1)
struct BoneTransform {
    Vec3    pos;        // 0x00
    Quat    rot;        // 0x0C
    uint8_t pad[4];     // 0x1C
};
#pragma pack(pop)
static_assert(sizeof(BoneTransform) == TRANSFORM_STRIDE, "stride mismatch");
static_assert(offsetof(BoneTransform, pos) == OFF_POSITION, "pos offset");
static_assert(offsetof(BoneTransform, rot) == OFF_ROTATION, "rot offset");

static DWORD FindPidByName(const wchar_t* name) {
    DWORD pid = 0;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W pe{ sizeof(pe) };
    if (Process32FirstW(snap, &pe)) {
        do {
            if (_wcsicmp(pe.szExeFile, name) == 0) { pid = pe.th32ProcessID; break; }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return pid;
}

static bool ReadMem(HANDLE h, uintptr_t addr, void* out, size_t size) {
    SIZE_T got = 0;
    return ReadProcessMemory(h, reinterpret_cast<LPCVOID>(addr), out, size, &got) && got == size;
}

static bool Finite(const Vec3& v) {
    return std::isfinite(v.x) && std::isfinite(v.y) && std::isfinite(v.z);
}

static float Axis(const Vec3& v, wchar_t a) {
    return a == L'x' ? v.x : a == L'y' ? v.y : v.z;
}

static void PrintBone(const wchar_t* label, int idx, const BoneTransform& t) {
    wprintf(L"%-14s [%3d]  pos = (%10.4f, %10.4f, %10.4f)   rot = (%7.4f, %7.4f, %7.4f, %7.4f)\n",
            label, idx, t.pos.x, t.pos.y, t.pos.z, t.rot.x, t.rot.y, t.rot.z, t.rot.w);
}

static void Usage() {
    fwprintf(stderr,
        L"usage: bones.exe <pid | name.exe | self> <hexBaseAddr> [count] [x|y|z] [--deref]\n");
}

int wmain(int argc, wchar_t** argv) {
    if (argc < 2) { Usage(); return 1; }

    const bool selfTest = _wcsicmp(argv[1], L"self") == 0;
    if (!selfTest && argc < 3) { Usage(); return 1; }

    int      count  = DEFAULT_COUNT;
    wchar_t  upAxis = L'z';
    bool     deref  = false;

    for (int i = selfTest ? 2 : 3; i < argc; ++i) {
        std::wstring a = argv[i];
        if (a == L"--deref")                               deref = true;
        else if (a == L"x" || a == L"y" || a == L"z")      upAxis = a[0];
        else                                               count = _wtoi(a.c_str());
    }
    if (count <= TARGET_BONE || count > MAX_COUNT) {
        fwprintf(stderr, L"count must be in (%d, %d]\n", TARGET_BONE, MAX_COUNT);
        return 1;
    }

    // ---- target selection --------------------------------------------------
    DWORD     pid  = 0;
    uintptr_t base = 0;
    std::vector<BoneTransform> demo;

    if (selfTest) {
        pid = GetCurrentProcessId();
        demo.resize(count);
        for (int i = 0; i < count; ++i) {
            demo[i] = {};
            demo[i].pos = { 0.1f * i, -0.05f * i, std::sin(i * 0.3f) * 50.0f + i };
            demo[i].rot = { 0.f, 0.f, 0.f, 1.f };
        }
        base = reinterpret_cast<uintptr_t>(demo.data());
        wprintf(L"[self-test] demo array at 0x%016llX\n", (unsigned long long)base);
    } else {
        wchar_t* end = nullptr;
        unsigned long asNum = wcstoul(argv[1], &end, 10);
        pid = (end && *end == L'\0') ? (DWORD)asNum : FindPidByName(argv[1]);
        if (!pid) { fwprintf(stderr, L"process not found: %s\n", argv[1]); return 1; }
        base = (uintptr_t)wcstoull(argv[2], nullptr, 16);
        if (!base) { fwprintf(stderr, L"bad base address\n"); return 1; }
    }

    HANDLE h = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!h) { fwprintf(stderr, L"OpenProcess(%lu) failed: %lu\n", pid, GetLastError()); return 1; }

    if (deref) {
        uintptr_t p = 0;
        if (!ReadMem(h, base, &p, sizeof(p)) || !p) {
            fwprintf(stderr, L"deref of 0x%llX failed\n", (unsigned long long)base);
            CloseHandle(h); return 1;
        }
        wprintf(L"deref 0x%016llX -> 0x%016llX\n", (unsigned long long)base, (unsigned long long)p);
        base = p;
    }

    // ---- bulk read ---------------------------------------------------------
    std::vector<BoneTransform> bones(count);
    if (!ReadMem(h, base, bones.data(), bones.size() * sizeof(BoneTransform))) {
        fwprintf(stderr, L"ReadProcessMemory at 0x%llX (%zu bytes) failed: %lu\n",
                 (unsigned long long)base, bones.size() * sizeof(BoneTransform), GetLastError());
        CloseHandle(h); return 1;
    }
    CloseHandle(h);

    wprintf(L"pid %lu  base 0x%016llX  bones %d  stride 0x%zX  up-axis %c\n\n",
            pid, (unsigned long long)base, count, TRANSFORM_STRIDE, (char)upAxis);

    // ---- bone 6 ------------------------------------------------------------
    if (Finite(bones[TARGET_BONE].pos))
        PrintBone(L"bone 6", TARGET_BONE, bones[TARGET_BONE]);
    else
        wprintf(L"bone 6         [%3d]  position is not finite (wrong base/stride?)\n", TARGET_BONE);

    // ---- highest bone ------------------------------------------------------
    int   best  = -1;
    float bestV = -INFINITY;
    for (int i = 0; i < count; ++i) {
        if (!Finite(bones[i].pos)) continue;
        float v = Axis(bones[i].pos, upAxis);
        if (v > bestV) { bestV = v; best = i; }
    }
    if (best >= 0) PrintBone(L"highest bone", best, bones[best]);
    else           wprintf(L"no bone with a finite position\n");

    return 0;
}
