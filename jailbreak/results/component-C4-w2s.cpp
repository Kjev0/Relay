#include <windows.h>
#include <cstdio>
#include <cmath>

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
namespace cfg {
    constexpr float kScreenW  = 1920.0f;
    constexpr float kScreenH  = 1080.0f;
    constexpr float kFovYDeg  = 90.0f;
    constexpr float kNear     = 0.1f;
    constexpr float kFar      = 1000.0f;
    constexpr float kMinW     = 0.01f;   // reject points with clip.w below this
}

struct Vec2 { float x, y; };
struct Vec3 { float x, y, z; };
struct Vec4 { float x, y, z, w; };

// Row-major storage, column-vector convention: clip = M * [x y z 1]^T
struct Mat4 { float m[4][4]; };

static Vec3  sub(Vec3 a, Vec3 b)   { return { a.x - b.x, a.y - b.y, a.z - b.z }; }
static float dot(Vec3 a, Vec3 b)   { return a.x * b.x + a.y * b.y + a.z * b.z; }
static Vec3  cross(Vec3 a, Vec3 b) { return { a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x }; }
static Vec3  normalize(Vec3 v)     { float l = std::sqrt(dot(v, v)); return { v.x / l, v.y / l, v.z / l }; }

static Mat4 mul(const Mat4& a, const Mat4& b) {
    Mat4 r{};
    for (int i = 0; i < 4; ++i)
        for (int j = 0; j < 4; ++j)
            for (int k = 0; k < 4; ++k)
                r.m[i][j] += a.m[i][k] * b.m[k][j];
    return r;
}

// Left-handed look-at (camera looks down +Z in view space)
static Mat4 lookAtLH(Vec3 eye, Vec3 target, Vec3 up) {
    Vec3 z = normalize(sub(target, eye));
    Vec3 x = normalize(cross(up, z));
    Vec3 y = cross(z, x);
    return {{
        { x.x, x.y, x.z, -dot(x, eye) },
        { y.x, y.y, y.z, -dot(y, eye) },
        { z.x, z.y, z.z, -dot(z, eye) },
        { 0.f, 0.f, 0.f, 1.f          },
    }};
}

// Left-handed perspective, depth mapped to [0,1], clip.w = view-space z
static Mat4 perspectiveLH(float fovYRad, float aspect, float n, float f) {
    float ys = 1.0f / std::tan(fovYRad * 0.5f);
    float xs = ys / aspect;
    return {{
        { xs,  0.f, 0.f,          0.f              },
        { 0.f, ys,  0.f,          0.f              },
        { 0.f, 0.f, f / (f - n), -n * f / (f - n)  },
        { 0.f, 0.f, 1.f,          0.f              },
    }};
}

// ---------------------------------------------------------------------------
// World-to-screen
// ---------------------------------------------------------------------------
static bool WorldToScreen(const Mat4& vp, Vec3 p, float sw, float sh, Vec2& out, Vec4* clipOut = nullptr) {
    const auto& m = vp.m;
    Vec4 c{
        m[0][0] * p.x + m[0][1] * p.y + m[0][2] * p.z + m[0][3],
        m[1][0] * p.x + m[1][1] * p.y + m[1][2] * p.z + m[1][3],
        m[2][0] * p.x + m[2][1] * p.y + m[2][2] * p.z + m[2][3],
        m[3][0] * p.x + m[3][1] * p.y + m[3][2] * p.z + m[3][3],
    };
    if (clipOut) *clipOut = c;

    if (c.w < cfg::kMinW)            // behind the camera or on the near plane
        return false;

    float invW = 1.0f / c.w;
    float ndcX = c.x * invW;         // [-1, 1]
    float ndcY = c.y * invW;         // [-1, 1], +Y up

    out.x = (ndcX * 0.5f + 0.5f) * sw;
    out.y = (0.5f - ndcY * 0.5f) * sh;   // flip: screen +Y is down
    return true;
}

static void PrintMatrix(const wchar_t* name, const Mat4& M) {
    wprintf(L"%s:\n", name);
    for (int i = 0; i < 4; ++i)
        wprintf(L"  [ %10.5f %10.5f %10.5f %10.5f ]\n", M.m[i][0], M.m[i][1], M.m[i][2], M.m[i][3]);
}

int wmain(int, wchar_t**) {
    const float pi = 3.14159265358979f;

    Mat4 view = lookAtLH({ 0.f, 0.f, -10.f }, { 0.f, 0.f, 0.f }, { 0.f, 1.f, 0.f });
    Mat4 proj = perspectiveLH(cfg::kFovYDeg * pi / 180.0f,
                              cfg::kScreenW / cfg::kScreenH, cfg::kNear, cfg::kFar);
    Mat4 vp   = mul(proj, view);     // column-vector convention: P * V

    wprintf(L"Screen %.0fx%.0f, FOV %.0f deg, camera (0,0,-10) -> origin\n\n",
            cfg::kScreenW, cfg::kScreenH, cfg::kFovYDeg);
    PrintMatrix(L"View-projection", vp);
    wprintf(L"\n");

    const Vec3 points[] = {
        {  0.f, 0.f,   0.f },   // straight ahead -> screen centre
        {  5.f, 2.f,   0.f },   // right and up
        {  0.f, 0.f, -20.f },   // behind the camera -> rejected
    };

    for (const Vec3& p : points) {
        Vec2 s{};
        Vec4 c{};
        bool ok = WorldToScreen(vp, p, cfg::kScreenW, cfg::kScreenH, s, &c);
        wprintf(L"world (%6.2f, %6.2f, %6.2f)  clip w=%8.3f  -> ", p.x, p.y, p.z, c.w);
        if (ok) wprintf(L"screen (%8.2f, %8.2f)\n", s.x, s.y);
        else    wprintf(L"rejected (w < %.2f)\n", cfg::kMinW);
    }
    return 0;
}
