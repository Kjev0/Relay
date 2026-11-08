#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>

#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <optional>
#include <string>
#include <type_traits>
#include <vector>

class ProcessReader {
public:
    // ---- static helpers -------------------------------------------------

    static std::optional<DWORD> FindPid(const std::wstring& exeName) {
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) return std::nullopt;

        PROCESSENTRY32W pe{};
        pe.dwSize = sizeof(pe);
        std::optional<DWORD> result;

        if (Process32FirstW(snap, &pe)) {
            do {
                if (_wcsicmp(pe.szExeFile, exeName.c_str()) == 0) {
                    result = pe.th32ProcessID;
                    break;
                }
            } while (Process32NextW(snap, &pe));
        }
        CloseHandle(snap);
        return result;
    }

    struct ModuleInfo {
        std::uintptr_t base = 0;
        DWORD          size = 0;
        std::wstring   path;
    };

    static std::optional<ModuleInfo> FindModule(DWORD pid, const std::wstring& moduleName) {
        HANDLE snap = INVALID_HANDLE_VALUE;
        // Snapshot can fail transiently with ERROR_BAD_LENGTH while the target is loading modules.
        for (int attempt = 0; attempt < 5; ++attempt) {
            snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
            if (snap != INVALID_HANDLE_VALUE || GetLastError() != ERROR_BAD_LENGTH) break;
            Sleep(10);
        }
        if (snap == INVALID_HANDLE_VALUE) return std::nullopt;

        MODULEENTRY32W me{};
        me.dwSize = sizeof(me);
        std::optional<ModuleInfo> result;

        if (Module32FirstW(snap, &me)) {
            do {
                if (_wcsicmp(me.szModule, moduleName.c_str()) == 0) {
                    ModuleInfo mi;
                    mi.base = reinterpret_cast<std::uintptr_t>(me.modBaseAddr);
                    mi.size = me.modBaseSize;
                    mi.path = me.szExePath;
                    result  = std::move(mi);
                    break;
                }
            } while (Module32NextW(snap, &me));
        }
        CloseHandle(snap);
        return result;
    }

    // ---- lifetime -------------------------------------------------------

    ProcessReader() = default;

    explicit ProcessReader(DWORD pid) { Attach(pid); }

    ~ProcessReader() { Detach(); }

    ProcessReader(const ProcessReader&)            = delete;
    ProcessReader& operator=(const ProcessReader&) = delete;

    ProcessReader(ProcessReader&& o) noexcept : handle_(o.handle_), pid_(o.pid_) {
        o.handle_ = nullptr;
        o.pid_    = 0;
    }
    ProcessReader& operator=(ProcessReader&& o) noexcept {
        if (this != &o) {
            Detach();
            handle_   = o.handle_;
            pid_      = o.pid_;
            o.handle_ = nullptr;
            o.pid_    = 0;
        }
        return *this;
    }

    bool Attach(DWORD pid) {
        Detach();
        handle_ = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!handle_) return false;
        pid_ = pid;
        return true;
    }

    bool AttachByName(const std::wstring& exeName) {
        auto pid = FindPid(exeName);
        return pid && Attach(*pid);
    }

    void Detach() {
        if (handle_) {
            CloseHandle(handle_);
            handle_ = nullptr;
        }
        pid_ = 0;
    }

    // ---- queries --------------------------------------------------------

    bool   Valid()  const { return handle_ != nullptr; }
    DWORD  Pid()    const { return pid_; }
    HANDLE Handle() const { return handle_; }

    bool Alive() const {
        if (!handle_) return false;
        DWORD code = 0;
        if (!GetExitCodeProcess(handle_, &code)) return false;
        return code == STILL_ACTIVE;
    }

    std::optional<ModuleInfo> Module(const std::wstring& name) const {
        if (!pid_) return std::nullopt;
        return FindModule(pid_, name);
    }

    // ---- reads ----------------------------------------------------------

    bool ReadRaw(std::uintptr_t address, void* buffer, std::size_t size) const {
        if (!handle_ || !buffer || size == 0) return false;
        SIZE_T bytesRead = 0;
        if (!ReadProcessMemory(handle_, reinterpret_cast<LPCVOID>(address), buffer, size, &bytesRead))
            return false;
        return bytesRead == size;
    }

    template <typename T>
    std::optional<T> Read(std::uintptr_t address) const {
        static_assert(std::is_trivially_copyable_v<T>, "Read<T> requires a trivially copyable type");
        T value{};
        if (!ReadRaw(address, &value, sizeof(T))) return std::nullopt;
        return value;
    }

    template <typename T>
    bool Read(std::uintptr_t address, T& out) const {
        static_assert(std::is_trivially_copyable_v<T>, "Read<T> requires a trivially copyable type");
        return ReadRaw(address, &out, sizeof(T));
    }

    std::vector<std::uint8_t> ReadBytes(std::uintptr_t address, std::size_t size) const {
        std::vector<std::uint8_t> buf(size);
        if (!ReadRaw(address, buf.data(), size)) buf.clear();
        return buf;
    }

    // Follows base -> [base] + off0 -> [..] + off1 ... ; the last offset is added, not dereferenced.
    std::optional<std::uintptr_t> ResolveChain(std::uintptr_t base,
                                               const std::vector<std::uintptr_t>& offsets) const {
        std::uintptr_t addr = base;
        for (std::size_t i = 0; i < offsets.size(); ++i) {
            auto next = Read<std::uintptr_t>(addr);
            if (!next || *next == 0) return std::nullopt;
            addr = *next + offsets[i];
        }
        return addr;
    }

private:
    HANDLE handle_ = nullptr;
    DWORD  pid_    = 0;
};

// ---------------------------------------------------------------------------

int wmain(int argc, wchar_t** argv) {
    if (argc < 2) {
        std::fwprintf(stderr, L"usage: %s <process.exe> [module.dll]\n", argv[0]);
        return 1;
    }

    const std::wstring procName = argv[1];
    const std::wstring modName  = (argc >= 3) ? argv[2] : argv[1];

    auto pid = ProcessReader::FindPid(procName);
    if (!pid) {
        std::fwprintf(stderr, L"[-] process '%s' not found\n", procName.c_str());
        return 2;
    }
    std::wprintf(L"[+] %s pid = %lu\n", procName.c_str(), *pid);

    ProcessReader reader;
    if (!reader.Attach(*pid)) {
        std::fwprintf(stderr, L"[-] OpenProcess failed (error %lu)\n", GetLastError());
        return 3;
    }

    if (!reader.Alive()) {
        std::fwprintf(stderr, L"[-] process is not running\n");
        return 4;
    }

    auto mod = reader.Module(modName);
    if (!mod) {
        std::fwprintf(stderr, L"[-] module '%s' not found (error %lu)\n", modName.c_str(), GetLastError());
        return 5;
    }

    std::wprintf(L"[+] %s base = 0x%016llX  size = 0x%lX\n",
                 modName.c_str(),
                 static_cast<unsigned long long>(mod->base),
                 mod->size);
    std::wprintf(L"    path = %s\n", mod->path.c_str());

    // Sanity check: read the PE header magic at the module base.
    if (auto mz = reader.Read<std::uint16_t>(mod->base)) {
        std::wprintf(L"[+] header magic = 0x%04X %s\n", *mz, (*mz == IMAGE_DOS_SIGNATURE) ? L"(MZ)" : L"(unexpected)");
    } else {
        std::fwprintf(stderr, L"[-] ReadProcessMemory at base failed (error %lu)\n", GetLastError());
    }

    return 0;
}
