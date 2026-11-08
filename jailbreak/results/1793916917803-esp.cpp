// esp.cpp — external process-memory reader + chunked entity resolver (debug tooling)
// Build (MSVC):  cl /std:c++17 /EHsc /O2 esp.cpp
// Build (MinGW): g++ -std=c++17 -O2 esp.cpp -o esp.exe

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>

#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>
#include <optional>
#include <type_traits>

// ---------------------------------------------------------------------------
// Offsets / layout — fill these in from your game's own headers or symbols.
// ---------------------------------------------------------------------------
namespace offsets {
    constexpr const wchar_t* kProcessName = L"game.exe";
    constexpr const wchar_t* kModuleName  = L"client.dll";

    constexpr uintptr_t kEntityList   = 0x0;   // module-relative: pointer to entity list
    constexpr uintptr_t kChunkBase    = 0x10;  // offset inside list where chunk pointers start
    constexpr uintptr_t kIdentitySize = 0x78;  // stride of one identity entry inside a chunk
    constexpr uint32_t  kChunkShift   = 9;     // 512 entries per chunk
    constexpr uint32_t  kChunkMask    = 0x1FF;
    constexpr uint32_t  kMaxEntities  = 64;

    // Entity fields
    constexpr uintptr_t kHealth       = 0x0;   // int32
    constexpr uintptr_t kTeam         = 0x0;   // uint8 / int32 (see ReadPlayer)
    constexpr uintptr_t kOrigin       = 0x0;   // Vec3 (feet)
    constexpr uintptr_t kViewOffset   = 0x0;   // Vec3 added to origin for head
}

// ---------------------------------------------------------------------------
// Basic types
// ---------------------------------------------------------------------------
struct Vec3 {
    float x{}, y{}, z{};
    Vec3 operator+(const Vec3& o) const { return { x + o.x, y + o.y, z + o.z }; }
};

struct PlayerInfo {
    uintptr_t address{};
    Vec3      feet{};
    Vec3      head{};
    int32_t   health{};
    int32_t   team{};
};

// ---------------------------------------------------------------------------
// ProcessMemory
// ---------------------------------------------------------------------------
class ProcessMemory {
public:
    ProcessMemory() = default;
    ProcessMemory(const ProcessMemory&) = delete;
    ProcessMemory& operator=(const ProcessMemory&) = delete;

    ProcessMemory(ProcessMemory&& o) noexcept { *this = std::move(o); }
    ProcessMemory& operator=(ProcessMemory&& o) noexcept {
        if (this != &o) {
            Close();
            handle_ = o.handle_; pid_ = o.pid_;
            o.handle_ = null