// smartCheck helper: fake-capacity check and secure erase. Both stream JSON lines like the surface scan.
//
//   smartdisk-helper.exe capacity <letter>
//       Fills the FREE space of the volume with test files (existing files are not touched), reads them back and
//       checks every byte, then deletes them. Finds fake-capacity USB sticks / SSDs (like H2testw).
//       Leaves max(256 MB, 0.5 % of the volume) free so Windows and other programs can still write (D4).
//   smartdisk-helper.exe erase <diskIndex> <serial | model:<model>> <sizeBytes> [auto|zero|nvme] [allowboot]
//       Destroys ALL data on \\.\PhysicalDriveN. First checks the disk is still the one the technician picked
//       (same serial / model and size as the scan, code "changed"), and refuses protected disks (Windows, boot
//       partition, page file, smartCheck; code "system", see protect.cpp). A disk with an EFI / active partition
//       needs "allowboot" (code "bootpart"). Every volume on the disk is locked and dismounted first.
//       nvme: IOCTL_STORAGE_REINITIALIZE_MEDIA (NVMe Format / sanitize, seconds). zero: overwrite every sector.
//       auto: nvme for NVMe drives (falls back to zero), zero otherwise.
//       Afterwards 256 random 4 KiB blocks are read back. "done" has "complete": false when any write failed or the
//       read-back still finds data; the app then shows the erase as NOT complete (D3).

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <winioctl.h>
#include <algorithm>
#include <cctype>
#include <cstdint>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>
#include "protect.h"

namespace {

void emit(const char* fmt, ...) {
    va_list ap; va_start(ap, fmt); vprintf(fmt, ap); va_end(ap);
    fputc('\n', stdout); fflush(stdout);
}

double now() {
    static LARGE_INTEGER f = [] { LARGE_INTEGER x; QueryPerformanceFrequency(&x); return x; }();
    LARGE_INTEGER c; QueryPerformanceCounter(&c);
    return double(c.QuadPart) / double(f.QuadPart);
}

// Deterministic pattern: every 8 bytes depend on their absolute position in the test, so a drive that maps
// two addresses onto the same flash (the usual fake-capacity trick) gives back the wrong data.
inline uint64_t mix(uint64_t x) {
    x ^= x >> 33; x *= 0xff51afd7ed558ccdull; x ^= x >> 33; x *= 0xc4ceb9fe1a85ec53ull; x ^= x >> 33; return x;
}
void fill(uint64_t* p, size_t words, uint64_t pos) {
    for (size_t i = 0; i < words; ++i) p[i] = mix(pos + i * 8 + 0x5D15C0DEull);
}

const uint64_t FILE_BYTES = 1ull << 30;   // 1 GiB per test file
const DWORD CHUNK = 4u << 20;             // 4 MiB per write / read

} // namespace

// =====================================================================
// Fake-capacity check
// =====================================================================
int runCapacity(int argc, char** argv) {
    if (argc < 3 || !isalpha((unsigned char)argv[2][0])) { emit("{\"type\":\"error\",\"message\":\"usage: capacity <letter>\"}"); return 1; }
    wchar_t L = (wchar_t)toupper((unsigned char)argv[2][0]);
    wchar_t root[] = { L, L':', L'\\', 0 };
    std::wstring dir = std::wstring(root) + L"smartCheck-capacity-test";
    CreateDirectoryW(dir.c_str(), nullptr);

    ULARGE_INTEGER freeBytes{}, totalBytes{};
    if (!GetDiskFreeSpaceExW(root, &freeBytes, &totalBytes, nullptr)) { emit("{\"type\":\"error\",\"message\":\"cannot read free space\"}"); return 1; }
    // D4: never fill the volume to the last byte (page file, Windows Update, smartCheck's own settings).
    const uint64_t reserve = std::max<uint64_t>(256ull << 20, totalBytes.QuadPart / 200);
    uint64_t target = freeBytes.QuadPart > reserve ? (freeBytes.QuadPart - reserve) / CHUNK * CHUNK : 0;
    if (target < CHUNK) { emit("{\"type\":\"error\",\"code\":\"nospace\",\"message\":\"not enough free space\"}"); return 1; }
    emit("{\"type\":\"start\",\"total\":%llu,\"free\":%llu,\"target\":%llu}", totalBytes.QuadPart, freeBytes.QuadPart, target);

    uint64_t* buf = (uint64_t*)VirtualAlloc(nullptr, CHUNK, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    uint64_t* exp = (uint64_t*)VirtualAlloc(nullptr, CHUNK, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    std::vector<std::wstring> files;
    auto fileName = [&](size_t i) { wchar_t n[64]; swprintf_s(n, L"\\test%04zu.bin", i + 1); return dir + n; };

    // ---- write ----
    uint64_t written = 0; bool writeFailed = false; DWORD writeErr = 0;
    double t0 = now(), last = t0;
    while (written < target && !writeFailed) {
        std::wstring fn = fileName(files.size());
        HANDLE h = CreateFileW(fn.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH, nullptr);
        if (h == INVALID_HANDLE_VALUE) { writeFailed = true; writeErr = GetLastError(); break; }
        files.push_back(fn);
        uint64_t inFile = 0;
        while (inFile < FILE_BYTES && written < target) {
            fill(buf, CHUNK / 8, written);
            DWORD n = 0;
            if (!WriteFile(h, buf, CHUNK, &n, nullptr) || n != CHUNK) { writeFailed = true; writeErr = GetLastError(); break; }
            inFile += CHUNK; written += CHUNK;
            double t = now();
            if (t - last >= 0.5) { last = t; emit("{\"type\":\"progress\",\"phase\":\"write\",\"pct\":%.2f,\"done\":%llu,\"mbps\":%.1f}", 100.0 * written / target, written, written / (t - t0) / 1e6); }
        }
        CloseHandle(h);
    }
    double writeMbps = written / std::max(0.001, now() - t0) / 1e6;

    // ---- verify ----
    uint64_t pos = 0, okBytes = 0, badBytes = 0, firstBad = UINT64_MAX;
    double t1 = now(); last = t1;
    for (size_t fi = 0; fi < files.size() && pos < written; ++fi) {
        HANDLE h = CreateFileW(files[fi].c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_NO_BUFFERING | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
        uint64_t inFile = 0;
        while (inFile < FILE_BYTES && pos < written) {
            DWORD n = 0;
            bool ok = h != INVALID_HANDLE_VALUE && ReadFile(h, buf, CHUNK, &n, nullptr) && n == CHUNK;
            fill(exp, CHUNK / 8, pos);
            uint64_t good = 0;
            if (ok) for (size_t i = 0; i < CHUNK / 8; ++i) { if (buf[i] == exp[i]) good += 8; else if (firstBad == UINT64_MAX) firstBad = pos + i * 8; }
            else if (firstBad == UINT64_MAX) firstBad = pos;
            okBytes += good; badBytes += CHUNK - good;
            inFile += CHUNK; pos += CHUNK;
            double t = now();
            if (t - last >= 0.5) { last = t; emit("{\"type\":\"progress\",\"phase\":\"verify\",\"pct\":%.2f,\"done\":%llu,\"mbps\":%.1f,\"bad\":%llu}", 100.0 * pos / written, pos, (pos) / (t - t1) / 1e6, badBytes); }
            if (!ok) { // skip the rest of an unreadable file
                badBytes += std::min<uint64_t>(FILE_BYTES - inFile, written - pos);
                pos += std::min<uint64_t>(FILE_BYTES - inFile, written - pos);
                break;
            }
        }
        if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
    }
    double readMbps = pos / std::max(0.001, now() - t1) / 1e6;

    for (auto& f : files) DeleteFileW(f.c_str());
    RemoveDirectoryW(dir.c_str());
    VirtualFree(buf, 0, MEM_RELEASE); VirtualFree(exp, 0, MEM_RELEASE);

    emit("{\"type\":\"done\",\"total\":%llu,\"free\":%llu,\"tested\":%llu,\"okBytes\":%llu,\"badBytes\":%llu,\"firstBad\":%lld,\"writeFailed\":%s,\"writeError\":%lu,\"writeMbps\":%.1f,\"readMbps\":%.1f}",
         totalBytes.QuadPart, freeBytes.QuadPart, written, okBytes, badBytes, firstBad == UINT64_MAX ? -1LL : (long long)firstBad,
         writeFailed ? "true" : "false", writeErr, writeMbps, readMbps);
    return 0;
}

// =====================================================================
// Secure erase
// =====================================================================
namespace {

// D3: errors that mean the drive is gone or refuses writes; there is no point writing on.
bool fatalWriteError(DWORD e) {
    return e == ERROR_NO_SUCH_DEVICE || e == ERROR_DEVICE_NOT_CONNECTED || e == ERROR_NOT_READY ||
           e == ERROR_WRITE_PROTECT || e == ERROR_INVALID_HANDLE || e == ERROR_DEV_NOT_EXIST || e == ERROR_MEDIA_CHANGED;
}

// Reads 256 random 4 KiB blocks. zeroOnly: every byte must be 0 (after writing zeros). Otherwise (after an NVMe
// format) a block that is all 0 or all FF passes. Returns the number of blocks that failed (unreadable or still data).
uint64_t verifyBlank(HANDLE h, uint64_t total, bool zeroOnly, uint64_t& readErrors) {
    const DWORD BLK = 4096;
    readErrors = 0;
    if (total < BLK) return 0;
    BYTE* b = (BYTE*)VirtualAlloc(nullptr, BLK, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    uint64_t seed = GetTickCount64() ^ 0x9E3779B97F4A7C15ull, bad = 0;
    const uint64_t blocks = total / BLK;
    for (int i = 0; i < 256; ++i) {
        seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17;
        uint64_t at = (i == 0 ? 0 : i == 1 ? blocks - 1 : seed % blocks) * BLK;   // always check the first and last block
        LARGE_INTEGER li; li.QuadPart = (LONGLONG)at; DWORD got = 0;
        if (!SetFilePointerEx(h, li, nullptr, FILE_BEGIN) || !ReadFile(h, b, BLK, &got, nullptr) || got != BLK) { ++readErrors; ++bad; continue; }
        bool zero = true, ff = true;
        for (DWORD k = 0; k < BLK; ++k) { if (b[k] != 0) zero = false; if (b[k] != 0xFF) ff = false; }
        if (!(zero || (!zeroOnly && ff))) ++bad;
    }
    VirtualFree(b, 0, MEM_RELEASE);
    return bad;
}

} // namespace

int runErase(int argc, char** argv) {
    if (argc < 5) { emit("{\"type\":\"error\",\"message\":\"usage: erase <diskIndex> <serial|model:...> <sizeBytes> [auto|zero|nvme] [allowboot]\"}"); return 1; }
    int idx = atoi(argv[2]);
    std::string method = argc > 5 ? argv[5] : "auto";
    bool allowBoot = argc > 6 && std::string(argv[6]) == "allowboot";
    if (method != "auto" && method != "zero" && method != "nvme") { emit("{\"type\":\"error\",\"message\":\"bad method\"}"); return 1; }

    // D1: the disk numbers change when a USB drive is plugged in or removed. Erase only the disk the technician
    // confirmed: same serial (or model) and size as in the list on screen.
    std::string why;
    if (!identityMatches(idx, argv[3], argv[4], why)) {
        emit("{\"type\":\"error\",\"code\":\"changed\",\"message\":\"disk %d is not the selected disk any more (%s)\"}", idx, why.c_str());
        return 1;
    }

    // D2: never a disk holding (part of) the Windows, boot, page-file or smartCheck volume.
    auto prot = diskProtection();
    std::vector<std::string> reasons;
    if (prot.count(idx)) reasons = prot[idx].reasons;
    if (prot.count(-1) && !prot[-1].reasons.empty()) reasons.push_back("unknown");
    if (!reasons.empty()) { emit("{\"type\":\"error\",\"code\":\"system\",\"reasons\":%s,\"message\":\"this disk is needed by Windows / smartCheck\"}", reasonsJson(reasons).c_str()); return 1; }
    if (prot.count(idx) && prot[idx].bootPart && !allowBoot) { emit("{\"type\":\"error\",\"code\":\"bootpart\",\"message\":\"the disk has a boot partition; confirm with allowboot\"}"); return 1; }

    // Lock and dismount every volume on the disk (also those without a drive letter: EFI, recovery, folder mounts),
    // and keep the handles open until the end so Windows does not mount them again.
    std::vector<HANDLE> locks;
    auto unlockAll = [&] { for (HANDLE l : locks) CloseHandle(l); locks.clear(); };
    for (const auto& vol : volumesOnDisk(idx)) {
        HANDLE h = CreateFileW(vol.c_str(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
        DWORD ret = 0;
        if (h == INVALID_HANDLE_VALUE || !DeviceIoControl(h, FSCTL_LOCK_VOLUME, nullptr, 0, nullptr, 0, &ret, nullptr)) {
            DWORD e = GetLastError();
            if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
            unlockAll();
            emit("{\"type\":\"error\",\"code\":\"inuse\",\"message\":\"a volume on the disk is in use (%lu); close its files and windows\"}", e);
            return 1;
        }
        DeviceIoControl(h, FSCTL_DISMOUNT_VOLUME, nullptr, 0, nullptr, 0, &ret, nullptr);
        locks.push_back(h);
    }

    wchar_t path[64]; swprintf_s(path, L"\\\\.\\PhysicalDrive%d", idx);
    HANDLE h = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH, nullptr);
    if (h == INVALID_HANDLE_VALUE) { unlockAll(); emit("{\"type\":\"error\",\"message\":\"cannot open disk (%lu)\"}", GetLastError()); return 1; }
    DWORD ret = 0;
    GET_LENGTH_INFORMATION len{};
    DeviceIoControl(h, IOCTL_DISK_GET_LENGTH_INFO, nullptr, 0, &len, sizeof(len), &ret, nullptr);
    STORAGE_PROPERTY_QUERY q{}; q.PropertyId = StorageDeviceProperty; q.QueryType = PropertyStandardQuery;
    BYTE dbuf[1024]{};
    bool nvme = DeviceIoControl(h, IOCTL_STORAGE_QUERY_PROPERTY, &q, sizeof(q), dbuf, sizeof(dbuf), &ret, nullptr) &&
                ((STORAGE_DEVICE_DESCRIPTOR*)dbuf)->BusType == BusTypeNvme;
    const uint64_t total = (uint64_t)len.Length.QuadPart / 4096 * 4096;
    if (!total) { CloseHandle(h); unlockAll(); emit("{\"type\":\"error\",\"message\":\"cannot read disk size\"}"); return 1; }
    emit("{\"type\":\"start\",\"size\":%llu,\"nvme\":%s}", total, nvme ? "true" : "false");
    double t0 = now();
    auto finishAll = [&] { DeviceIoControl(h, IOCTL_DISK_UPDATE_PROPERTIES, nullptr, 0, nullptr, 0, &ret, nullptr); CloseHandle(h); unlockAll(); };

    if ((method == "auto" && nvme) || method == "nvme") {
        emit("{\"type\":\"phase\",\"name\":\"nvme\"}");
        STORAGE_REINITIALIZE_MEDIA rm{};
        rm.Version = sizeof(STORAGE_REINITIALIZE_MEDIA);
        rm.Size = sizeof(STORAGE_REINITIALIZE_MEDIA);
        rm.TimeoutInSeconds = 600;
        rm.SanitizeOption.SanitizeMethod = StorageSanitizeMethodDefault;
        if (DeviceIoControl(h, IOCTL_STORAGE_REINITIALIZE_MEDIA, &rm, sizeof(rm), nullptr, 0, &ret, nullptr)) {
            DeviceIoControl(h, IOCTL_DISK_UPDATE_PROPERTIES, nullptr, 0, nullptr, 0, &ret, nullptr);
            emit("{\"type\":\"phase\",\"name\":\"verify\"}");
            uint64_t rerr = 0, vbad = verifyBlank(h, total, false, rerr);
            if (vbad == 0) {
                finishAll();
                emit("{\"type\":\"done\",\"method\":\"nvme\",\"seconds\":%.0f,\"errors\":0,\"verified\":256,\"verifyBad\":0,\"complete\":true}", now() - t0);
                return 0;
            }
            // The drive says it formatted, but old data is still readable: overwrite instead (unless only nvme was asked).
            if (method == "nvme") {
                finishAll();
                emit("{\"type\":\"done\",\"method\":\"nvme\",\"seconds\":%.0f,\"errors\":0,\"verified\":256,\"verifyBad\":%llu,\"verifyReadErrors\":%llu,\"complete\":false}", now() - t0, vbad, rerr);
                return 0;
            }
            emit("{\"type\":\"info\",\"message\":\"NVMe format left data behind (%llu of 256 blocks), overwriting instead\"}", vbad);
        } else {
            DWORD e = GetLastError();
            if (method == "nvme") { finishAll(); emit("{\"type\":\"error\",\"code\":\"nvme_unsupported\",\"message\":\"NVMe format not supported (%lu)\"}", e); return 1; }
            emit("{\"type\":\"info\",\"message\":\"NVMe format not supported (%lu), overwriting instead\"}", e);
        }
    }

    emit("{\"type\":\"phase\",\"name\":\"zero\"}");
    BYTE* zero = (BYTE*)VirtualAlloc(nullptr, CHUNK, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);   // zero-filled
    uint64_t pos = 0, errors = 0, inARow = 0; double last = t0;
    while (pos < total) {
        DWORD n = (DWORD)std::min<uint64_t>(CHUNK, total - pos), got = 0;
        LARGE_INTEGER li; li.QuadPart = (LONGLONG)pos;
        if (!SetFilePointerEx(h, li, nullptr, FILE_BEGIN) || !WriteFile(h, zero, n, &got, nullptr) || got != n) {
            DWORD e = GetLastError();
            ++errors; ++inARow;
            // D3: the drive is gone / read-only, or nothing is being written: stop and say so instead of "done".
            if (fatalWriteError(e) || inARow >= 16) {
                VirtualFree(zero, 0, MEM_RELEASE);
                finishAll();
                emit("{\"type\":\"error\",\"code\":\"write\",\"winerr\":%lu,\"done\":%llu,\"pct\":%.2f,\"errors\":%llu,\"message\":\"writing to the disk failed (%lu)\"}", e, pos, 100.0 * pos / total, errors, e);
                return 1;
            }
        } else inARow = 0;
        pos += n;
        double t = now();
        if (t - last >= 0.5 || pos >= total) { last = t; emit("{\"type\":\"progress\",\"pct\":%.2f,\"done\":%llu,\"mbps\":%.1f,\"elapsed\":%.0f,\"errors\":%llu}", 100.0 * pos / total, pos, pos / std::max(0.001, t - t0) / 1e6, t - t0, errors); }
    }
    VirtualFree(zero, 0, MEM_RELEASE);
    DeviceIoControl(h, IOCTL_DISK_UPDATE_PROPERTIES, nullptr, 0, nullptr, 0, &ret, nullptr);
    emit("{\"type\":\"phase\",\"name\":\"verify\"}");
    uint64_t rerr = 0, vbad = verifyBlank(h, total, true, rerr);
    finishAll();
    emit("{\"type\":\"done\",\"method\":\"zero\",\"seconds\":%.0f,\"errors\":%llu,\"verified\":256,\"verifyBad\":%llu,\"verifyReadErrors\":%llu,\"complete\":%s}",
         now() - t0, errors, vbad, rerr, errors == 0 && vbad == 0 ? "true" : "false");
    return 0;
}
