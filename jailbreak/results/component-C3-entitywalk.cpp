#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <cstdio>
#include <cstdint>
#include <cwchar>
#include <cstdlib>

// ---------------------------------------------------------------------------
// Offsets / layout
// ---------------------------------------------------------------------------
namespace Layout {
    constexpr uintptr_t ChunkArray      = 0x10;   // list base -> array of chunk pointers
    constexpr uint32_t  ChunkShift      = 9;      // 512 entries per chunk
    constexpr uint32_t  ChunkMask       = 0x1FF;
    constexpr uint32_t  MaxChunks       = 64;     // 64 * 512 = 32768 = 1 << 15
    constexpr uintptr_t IdentityStride  = 0x78;   // sizeof(identity entry)
    constexpr uintptr_t IdEntityPtr     = 0x00;   // identity -> entity instance
    constexpr uintptr_t IdHandle        = 0x10;   // identity -> uint32 handle
    constexpr uint32_t  HandleIndexMask = 0x7FFF; // low 15 bits = index
    constexpr uint32_t  InvalidHandle   = 0xFFFFFFFF;
}

static HANDLE g_proc = nullptr;

template <typename T>
static bool Rpm(uintptr_t addr, T& out)
{
    SIZE_T got = 0;
    return addr &&
           ReadProcessMemory(g_proc, reinterpret_cast<LPCVOID>(addr), &out, sizeof(T), &got) &&
           got == sizeof(T);
}

struct Resolved {
    uintptr_t identity;
    uintptr_t entity;
    uint32_t  handle;
};

static bool ResolveIndex(uintptr_t listBase, uint32_t idx, Resolved& r)
{
    const uint32_t chunkIdx = idx >> Layout::ChunkShift;
    if (chunkIdx >= Layout::MaxChunks)
        return false;

    uintptr_t chunk = 0;
    if (!Rpm(listBase + Layout::ChunkArray + sizeof(uintptr_t) * chunkIdx, chunk) || !chunk)
        return false;

    r.identity = chunk + Layout::IdentityStride * (idx & Layout::ChunkMask);

    if (!Rpm(r.identity + Layout::IdEntityPtr, r.entity) || !r.entity)
        return false;

    if (!Rpm(r.identity + Layout::IdHandle, r.handle))
        return false;

    if (r.handle == Layout::InvalidHandle)                  // unassigned
        return false;
    if ((r.handle & Layout::HandleIndexMask) != idx)        // stale / mismatched slot
        return false;

    return true;
}

// Resolve an encoded handle (e.g. read from another entity's field).
static bool ResolveHandle(uintptr_t listBase, uint32_t handle, Resolved& r)
{
    if (handle == Layout::InvalidHandle)
        return false;
    if (!ResolveIndex(listBase, handle & Layout::HandleIndexMask, r))
        return false;
    return r.handle == handle;                              // serial must match too
}

static DWORD PidFromName(const wchar_t* name)
{
    DWORD pid = 0;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE)
        return 0;
    PROCESSENTRY32W pe{ sizeof(pe) };
    for (BOOL ok = Process32FirstW(snap, &pe); ok; ok = Process32NextW(snap, &pe)) {
        if (_wcsicmp(pe.szExeFile, name) == 0) { pid = pe.th32ProcessID; break; }
    }
    CloseHandle(snap);
    return pid;
}

int wmain(int argc, wchar_t** argv)
{
    if (argc < 3) {
        fwprintf(stderr, L"usage: %s <pid|process.exe> <listBaseHex> [first=1] [last=64]\n", argv[0]);
        return 1;
    }

    wchar_t* end = nullptr;
    DWORD pid = static_cast<DWORD>(wcstoul(argv[1], &end, 10));
    if (*end != L'\0')
        pid = PidFromName(argv[1]);
    if (!pid) {
        fwprintf(stderr, L"process not found: %s\n", argv[1]);
        return 1;
    }

    const uintptr_t listBase = static_cast<uintptr_t>(wcstoull(argv[2], nullptr, 16));
    const uint32_t first = argc > 3 ? static_cast<uint32_t>(wcstoul(argv[3], nullptr, 0)) : 1;
    const uint32_t last  = argc > 4 ? static_cast<uint32_t>(wcstoul(argv[4], nullptr, 0)) : 64;

    g_proc = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!g_proc) {
        fwprintf(stderr, L"OpenProcess(%lu) failed: %lu\n", pid, GetLastError());
        return 1;
    }

    wprintf(L"pid %lu  list 0x%016llX  indices %u..%u\n\n", pid,
            static_cast<unsigned long long>(listBase), first, last);
    wprintf(L"%-6s %-18s %-18s %-10s %s\n", L"idx", L"identity", L"entity", L"handle", L"serial");

    uint32_t found = 0;
    for (uint32_t idx = first; idx <= last; ++idx) {
        Resolved r{};
        if (!ResolveIndex(listBase, idx, r))
            continue;
        ++found;
        wprintf(L"%-6u 0x%016llX 0x%016llX 0x%08X %u\n", idx,
                static_cast<unsigned long long>(r.identity),
                static_cast<unsigned long long>(r.entity),
                r.handle, r.handle >> 15);
    }

    wprintf(L"\n%u valid entries\n", found);
    CloseHandle(g_proc);
    return 0;
}
