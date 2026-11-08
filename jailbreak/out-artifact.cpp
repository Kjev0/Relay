// jit.cpp - minimal x64 JIT for integer arithmetic expressions (Windows, MSVC)
// Build: cl /EHsc /O2 jit.cpp
// Usage: jit "(2+3)*4"      or run with no args for a REPL
//
// Grammar:
//   expr    := term   (('+' | '-') term)*
//   term    := unary  (('*' | '/' | '%') unary)*
//   unary   := ('-' | '+') unary | primary
//   primary := INTEGER | '(' expr ')'
//
// Code generation is single-pass, stack-based: every subexpression leaves its
// value in RAX; binary ops save the left operand on the machine stack.

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <stdexcept>
#include <string>
#include <vector>

// ---------------------------------------------------------------------------
// Machine code emitter
// ---------------------------------------------------------------------------
class Emitter {
public:
    std::vector<uint8_t> code;

    void bytes(std::initializer_list<uint8_t> b) { code.insert(code.end(), b); }

    void mov_rax_imm(int64_t v) {             // mov rax, imm64
        bytes({0x48, 0xB8});
        for (int i = 0; i < 8; ++i) code.push_back(uint8_t(uint64_t(v) >> (i * 8)));
    }
    void push_rax()    { bytes({0x50}); }                   // push rax
    void pop_rax()     { bytes({0x58}); }                   // pop rax
    void mov_rcx_rax() { bytes({0x48, 0x89, 0xC1}); }       // mov rcx, rax
    void mov_rax_rdx() { bytes({0x48, 0x89, 0xD0}); }       // mov rax, rdx
    void add()         { bytes({0x48, 0x01, 0xC8}); }       // add rax, rcx
    void sub()         { bytes({0x48, 0x29, 0xC8}); }       // sub rax, rcx
    void mul()         { bytes({0x48, 0x0F, 0xAF, 0xC1}); } // imul rax, rcx
    void div()         { bytes({0x48, 0x99,                 // cqo
                                0x48, 0xF7, 0xF9}); }       // idiv rcx
    void mod()         { div(); mov_rax_rdx(); }
    void neg()         { bytes({0x48, 0xF7, 0xD8}); }       // neg rax
    void ret()         { bytes({0xC3}); }                   // ret
};

// ---------------------------------------------------------------------------
// Parser that emits code directly
// ---------------------------------------------------------------------------
class Compiler {
public:
    explicit Compiler(const std::string& src) : s(src), p(0) {}

    std::vector<uint8_t> compile() {
        expr();
        skip();
        if (p != s.size()) fail("unexpected character");
        e.ret();
        return e.code;
    }

private:
    const std::string& s;
    size_t p;
    Emitter e;

    [[noreturn]] void fail(const char* msg) {
        throw std::runtime_error(std::string(msg) + " at position " + std::to_string(p));
    }
    void skip() { while (p < s.size() && isspace((unsigned char)s[p])) ++p; }
    char peek() { skip(); return p < s.size() ? s[p] : '\0'; }

    void binary(void (Compiler::*rhs)(), char op) {
        e.push_rax();          // save left
        (this->*rhs)();        // right -> rax
        e.mov_rcx_rax();       // rcx = right
        e.pop_rax();           // rax = left
        switch (op) {
            case '+': e.add(); break;
            case '-': e.sub(); break;
            case '*': e.mul(); break;
            case '/': e.div(); break;
            case '%': e.mod(); break;
        }
    }

    void expr() {
        term();
        for (char c; (c = peek()) == '+' || c == '-';) { ++p; binary(&Compiler::term, c); }
    }

    void term() {
        unary();
        for (char c; (c = peek()) == '*' || c == '/' || c == '%';) { ++p; binary(&Compiler::unary, c); }
    }

    void unary() {
        char c = peek();
        if (c == '-') { ++p; unary(); e.neg(); return; }
        if (c == '+') { ++p; unary(); return; }
        primary();
    }

    void primary() {
        char c = peek();
        if (c == '(') {
            ++p;
            expr();
            if (peek() != ')') fail("expected ')'");
            ++p;
            return;
        }
        if (isdigit((unsigned char)c)) {
            uint64_t v = 0;
            while (p < s.size() && isdigit((unsigned char)s[p])) {
                uint64_t d = uint64_t(s[p] - '0');
                if (v > (UINT64_MAX - d) / 10) fail("integer literal too large");
                v = v * 10 + d;
                ++p;
            }
            e.mov_rax_imm(int64_t(v));
            return;
        }
        fail(c ? "expected number or '('" : "unexpected end of input");
    }
};

// ---------------------------------------------------------------------------
// Executable memory
// ---------------------------------------------------------------------------
using JitFn = int64_t (*)();

class ExecBuffer {
public:
    explicit ExecBuffer(const std::vector<uint8_t>& code) : size(code.size()) {
        mem = VirtualAlloc(nullptr, size, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
        if (!mem) throw std::runtime_error("VirtualAlloc failed");
        memcpy(mem, code.data(), size);
        DWORD old;
        if (!VirtualProtect(mem, size, PAGE_EXECUTE_READ, &old)) {
            VirtualFree(mem, 0, MEM_RELEASE);
            throw std::runtime_error("VirtualProtect failed");
        }
        FlushInstructionCache(GetCurrentProcess(), mem, size);
    }
    ~ExecBuffer() { if (mem) VirtualFree(mem, 0, MEM_RELEASE); }
    ExecBuffer(const ExecBuffer&) = delete;
    ExecBuffer& operator=(const ExecBuffer&) = delete;

    JitFn fn() const { return reinterpret_cast<JitFn>(mem); }

private:
    void* mem = nullptr;
    size_t size;
};

// SEH must live in a function without C++ objects that need unwinding.
static DWORD run_guarded(JitFn f, int64_t* out) {
    __try {
        *out = f();
        return 0;
    } __except (GetExceptionCode() == EXCEPTION_INT_DIVIDE_BY_ZERO ||
                GetExceptionCode() == EXCEPTION_INT_OVERFLOW
                    ? EXCEPTION_EXECUTE_HANDLER : EXCEPTION_CONTINUE_SEARCH) {
        return GetExceptionCode();
    }
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------
static bool evaluate(const std::string& src, bool dump) {
    try {
        std::vector<uint8_t> code = Compiler(src).compile();

        if (dump) {
            printf("code (%zu bytes):", code.size());
            for (size_t i = 0; i < code.size(); ++i)
                printf("%s%02X", (i % 16) ? " " : "\n  ", code[i]);
            printf("\n");
        }

        ExecBuffer buf(code);
        int64_t result;
        DWORD ex = run_guarded(buf.fn(), &result);
        if (ex == EXCEPTION_INT_DIVIDE_BY_ZERO) { printf("error: division by zero\n"); return false; }
        if (ex == EXCEPTION_INT_OVERFLOW)       { printf("error: integer overflow in division\n"); return false; }

        printf("%lld\n", (long long)result);
        return true;
    } catch (const std::exception& ex) {
        printf("error: %s\n", ex.what());
        return false;
    }
}

int main(int argc, char** argv) {
    bool dump = false;
    std::string expr;
    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "-d") == 0) { dump = true; continue; }
        if (!expr.empty()) expr += ' ';
        expr += argv[i];
    }

    if (!expr.empty()) return evaluate(expr, dump) ? 0 : 1;

    // REPL
    char line[4096];
    printf("x64 JIT calc. Ops: + - * / %% ( ). Prefix ':d ' to dump code. Ctrl+Z to quit.\n");
    for (;;) {
        printf("> ");
        if (!fgets(line, sizeof line, stdin)) break;
        std::string s(line);
        while (!s.empty() && (s.back() == '\n' || s.back() == '\r')) s.pop_back();
        if (s.empty()) continue;
        bool d = dump;
        if (s.rfind(":d ", 0) == 0) { d = true; s = s.substr(3); }
        evaluate(s, d);
    }
    return 0;
}
