// esp.cpp — external read layer + chunked entity resolver
// Build (x64 Developer Prompt):  cl /std:c++17 /O2 /EHsc esp.cpp
//
// Read-only: the handle is opened with PROCESS_VM_READ | PROCESS_QUERY_LIMITED_INFORMATION.

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>

#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <optional>
#include <string>
#include <thread>
#include <chrono>
#include <vector>

// ---------------------------------------------------------------------------
// Configuration / offsets — fill these from your own dump for the target build.
// ---------------------------------------------------------------------------
namespace cfg {
    constexpr const wchar_t* kProcessName = L"target.exe";
    constexpr const wchar_t* kClientModule = L"client.dll";
}

namespace offsets {
    // module-relative globals
    constexpr std::uintptr_t dwEntityList        = 0x0;
    constexpr std::uintptr_t dwLocalController   = 0x0;

    // chunked list layout
    constexpr std::uintptr_t kChunkTableBase     = 0x10;   // first chunk pointer inside list
    constexpr std::uintptr_t kChunkPtrStride     = 0x8;    // sizeof(void*) per chunk slot
    constexpr std::uint32_t  kChunkShift         = 9;      // 512 entries per chunk
    constexpr std::uint32_t  kChunkMask          = (1u << kChunkShift) - 1;
    constexpr std::uintptr_t kIdentityStride     = 0x78;   // sizeof(entity identity entry)
    constexpr std::uint32_t  kHandleIndexMask    = 0x7FFF;
    constexpr std::uint32_t  kInvalidHandle      = 0xFFFFFFFF;

    // controller fields
    constexpr std::uintptr_t m_hPawn             = 0x0;

    // pawn fields
    constexpr std::uintptr_t m_iHealth           = 0x0;
    constexpr std::uintptr_t m_iTeamNum          = 0x0;
    constexpr std::uintptr_t m_pGameSceneNode    = 0x0;

    // scene node fields
    constexpr std::uintptr_t m_vecAbsOrigin      = 0x0;
    constexpr std::uintptr_t m_modelState        = 0x0;
    constexpr std::uintptr_t kBoneArray          = 0x80;   // modelState + this -> bone array ptr
    constexpr std::uintptr_t kBoneStride         = 0x20;   // pos(12) + scale(4) + quat(16)
    constexpr int            kHeadBone           = 6;

    constexpr int            kMaxControllers     = 64;
}

// ---------------------------------------------------------------------------
// Math / data
// ---------------------------------------------------------------------------
struct Vec3 {
    float x{}, y{}, z{};
    Vec3 operator+(const Vec3& o) const { return {x + o.x, y + o.y, z + o.z}; }
    Vec3 operator-(const Vec3& o) const { return {x - o.x, y - o.y, z - o.z}; }
    bool IsZero() const { return x == 0.f && y == 0.f && z == 0.f; }
};

struct PlayerInfo {
    Vec3 feet;
    Vec3 head;
    int  health{};
    int  team{};
};

// ---------------------------------------------------------------------------
// ProcessMemory — RAII handle + typed reads
// ---------------------------------------------------------------------------
class ProcessMemory {
public:
    ProcessMemory() = default;
    ProcessMemory(const ProcessMemory&) = delete;
    ProcessMemory& operator=(const ProcessMemory&) = delete;

    ProcessMemory(ProcessMemory&& o) noexcept : pid_(o.pid_), handle_(o.handle_) {
        o.pid_ = 0;
        o.handle_ = nullptr;
    }
    ProcessMemory& operator=(ProcessMemory&& o) noexcept {
        if (this != &o) {
            Close();
            pid_ = o.pid_;   o.pid_ = 0;
            handle_ = o.handle_; o.handle_ = nullptr;
        }
        return *this;
    }

    ~ProcessMemory() { Close(); }

    static DWORD FindPid(const wchar_t* exeName) {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) return 0;

        PROCESSENTRY32W pe{};
        pe.dwSize = sizeof(pe);
        DWORD pid = 0;

        if (Process32FirstW(snap, &pe)) {
            do {
                if (_wcsicmp(pe.szExeFile, exeName) == 0) {
                    pid = pe.th32ProcessID;
                    break;
                }
            } while (Process32NextW(snap, &pe));
        }
        CloseHandle(snap);
        return pid;
    }

    bool Attach(const wchar_t* exeName) {
        Close();
        pid_ = FindPid(exeName);
        if (!pid_) return false;

        handle_ = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid_);
        if (!handle_) {
            pid_ = 0;
            return false;
        }
        return true;
    }

    std::uintptr_t ModuleBase(const wchar_t* moduleName, std::size_t* outSize = nullptr) const {
        if (!pid_) return 0;

        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid_);
        if (snap == INVALID_HANDLE_VALUE) return 0;

        MODULEENTRY32W me{};
        me.dwSize = sizeof(me);
        std::uintptr_t base = 0;

        if (Module32FirstW(snap, &me)) {
            do {
                if (_wcsicmp(me.szModule, moduleName) == 0) {
                    base = reinterpret_cast<std::uintptr_t>(me.modBaseAddr);
                    if (outSize) *outSize = me.modBaseSize;
                    break;
                }
            } while (Module32NextW(snap, &me));
        }
        CloseHandle(snap);
        return base;
    }

    bool ReadRaw(std::uintptr_t addr, void* out, std::size_t size) const {
        if (!handle_ || !addr || !out || !size) return false;
        SIZE_T got = 0;
        if (!ReadProcessMemory(handle_, reinterpret_cast<LPCVOID>(addr), out, size, &got))
            return false;
        return got == size;
    }

    template <typename T>
    T Read(std::uintptr_t addr) const {
        static_assert(std::is_trivially_copyable_v<T>, "Read<T> requires trivially copyable T");
        T value{};
        ReadRaw(addr, &value, sizeof(T));
        return value;
    }

    template <typename T>
    bool Read(std::uintptr_t addr, T& out) const {
        static_assert(std::is_trivially_copyable_v<T>, "Read<T> requires trivially copyable T");
        return ReadRaw(addr, &out, sizeof(T));
    }

    bool Alive() const {
        if (!handle_) return false;
        DWORD code = 0;
        if (!GetExitCodeProcess(handle_, &code)) return false;
        return code == STILL_ACTIVE;
    }

    DWORD  Pid()    const { return pid_; }
    HANDLE Handle() const { return handle_; }
    explicit operator bool() const { return handle_ != nullptr; }

private:
    void Close() {
        if (handle_) {
            CloseHandle(handle_);
            handle_ = nullptr;
        }
        pid_ = 0;
    }

    DWORD  pid_    = 0;
    HANDLE handle_ = nullptr;
};

// ---------------------------------------------------------------------------
// EntityResolver — chunked identity list (512 entries per chunk)
//
//   chunk  = *(list + kChunkTableBase + kChunkPtrStride * (index >> kChunkShift))
//   entity = *(chunk + kIdentityStride * (index & kChunkMask))
// ---------------------------------------------------------------------------
class EntityResolver {
public:
    EntityResolver(const ProcessMemory& mem, std::uintptr_t clientBase)
        : mem_(mem), client_(clientBase) {}

    bool Refresh() {
        list_ = mem_.Read<std::uintptr_t>(client_ + offsets::dwEntityList);
        return list_ != 0;
    }

    std::uintptr_t ByIndex(std::uint32_t index) const {
        if (!list_) return 0;
        const std::uintptr_t chunkSlot =
            list_ + offsets::kChunkTableBase +
            offsets::kChunkPtrStride * (index >> offsets::kChunkShift);

        const std::uintptr_t chunk = mem_.Read<std::uintptr_t>(chunkSlot);
        if (!chunk) return 0;

        return mem_.Read<std::uintptr_t>(chunk + offsets::kIdentityStride * (index & offsets::kChunkMask));
    }

    std::uintptr_t ByHandle(std::uint32_t handle) const {
        if (handle == offsets::kInvalidHandle) return 0;
        return ByIndex(handle & offsets::kHandleIndexMask);
    }

    std::uintptr_t LocalController() const {
        return mem_.Read<std::uintptr_t>(client_ + offsets::dwLocalController);
    }

    std::uintptr_t PawnFromController(std::uintptr_t controller) const {
        if (!controller) return 0;
        const auto h = mem_.Read<std::uint32_t>(controller + offsets::m_hPawn);
        return ByHandle(h);
    }

    std::optional<PlayerInfo> ReadPlayer(std::uintptr_t pawn) const {
        if (!pawn) return std::nullopt;

        PlayerInfo p{};
        p.health = mem_.Read<int>(pawn + offsets::m_iHealth);
        if (p.health <= 0 || p.health > 1000) return std::nullopt;

        p.team = mem_.Read<std::uint8_t>(pawn + offsets::m_iTeamNum);

        const auto node = mem_.Read<std::uintptr_t>(pawn + offsets::m_pGameSceneNode);
        if (!node) return std::nullopt;

        p.feet = mem_.Read<Vec3>(node + offsets::m_vecAbsOrigin);
        if (p.feet.IsZero()) return std::nullopt;

        const auto bones = mem_.Read<std::uintptr_t>(node + offsets::m_modelState + offsets::kBoneArray);
        if (bones) {
            p.head = mem_.Read<Vec3>(bones + offsets::kHeadBone * offsets::kBoneStride);
        }
        if (p.head.IsZero()) {
            p.head = p.feet + Vec3{0.f, 0.f, 72.f};
        }
        return p;
    }

    std::vector<PlayerInfo> Players(bool skipLocal = true) const {
        std::vector<PlayerInfo> out;
        out.reserve(offsets::kMaxControllers);

        const std::uintptr_t localCtrl = skipLocal ? LocalController() : 0;

        for (int i = 1; i <= offsets::kMaxControllers; ++i) {
            const std::uintptr_t ctrl = ByIndex(static_cast<std::uint32_t>(i));
            if (!ctrl || ctrl == localCtrl) continue;

            if (auto p = ReadPlayer(PawnFromController(ctrl)))
                out.push_back(*p);
        }
        return out;
    }

private:
    const ProcessMemory& mem_;
    std::uintptr_t       client_ = 0;
    std::uintptr_t       list_   = 0;
};

// ---------------------------------------------------------------------------
// Driver loop — attaches, resolves, dumps the player table to the console.
// ---------------------------------------------------------------------------
int main() {
    ProcessMemory mem;

    std::wprintf(L"[*] waiting for %ls\n", cfg::kProcessName);
    while (!mem.Attach(cfg::kProcessName))
        std::this_thread::sleep_for(std::chrono::seconds(1));
    std::printf("[+] pid %lu, handle %p\n", mem.Pid(), mem.Handle());

    std::uintptr_t client = 0;
    while (!(client = mem.ModuleBase(cfg::kClientModule))) {
        if (!mem.Alive()) { std::puts("[-] process exited"); return 1; }
        std::this_thread::sleep_for(std::chrono::milliseconds(500));
    }
    std::printf("[+] %ls @ 0x%llx\n", cfg::kClientModule, static_cast<unsigned long long>(client));

    EntityResolver ents(mem, client);

    while (mem.Alive()) {
        if (GetAsyncKeyState(VK_END) & 1) break;

        if (ents.Refresh()) {
            const auto players = ents.Players();
            std::printf("\x1b[H\x1b[2J%zu players\n", players.size());
            for (const auto& p : players) {
                std::printf("  team %d  hp %3d  feet (%8.1f %8.1f %8.1f)  head (%8.1f %8.1f %8.1f)\n",
                            p.team, p.health,
                            p.feet.x, p.feet.y, p.feet.z,
                            p.head.x, p.head.y, p.head.z);
            }
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }

    std::puts("[*] detached");
    return 0;
}
