// smartCheck helper: benchmark and read-only surface scan.
// Both stream one JSON object per line on stdout so the app can show progress; the app cancels by killing the process.
//
//   smartdisk-helper.exe bench <letter> [sizeMiB]   -> sequential / random read+write speed, using a temp file on that volume
//   smartdisk-helper.exe scan <diskIndex> [<serial | model:<model>> <sizeBytes>]
//       -> reads every sector of \\.\PhysicalDriveN (never writes). With serial + size it first checks the disk is still
//          the one picked in the app (code "changed"), so bad sectors are never recorded under another disk (D1).

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <winioctl.h>
#include <cstdint>
#include <cstdarg>
#include <cctype>
#include <cstdlib>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>
#include <functional>
#include <algorithm>
#include "protect.h"

static void emit(const char* fmt, ...) {
    va_list ap; va_start(ap, fmt);
    vprintf(fmt, ap);
    va_end(ap);
    fputc('\n', stdout);
    fflush(stdout);
}

static double now() {
    static LARGE_INTEGER f = [] { LARGE_INTEGER x; QueryPerformanceFrequency(&x); return x; }();
    LARGE_INTEGER c; QueryPerformanceCounter(&c);
    return double(c.QuadPart) / double(f.QuadPart);
}

static uint64_t rng = 0x9E3779B97F4A7C15ull;
static uint64_t next() { rng ^= rng << 13; rng ^= rng >> 7; rng ^= rng << 17; return rng; }

// =====================================================================
// Benchmark
// =====================================================================

struct IoResult { double mbps = 0, iops = 0; bool ok = true; };

// Keeps `qd` overlapped requests in flight for `seconds`. Sequential tests walk the file and wrap around.
// Writes take their data from a large random pool (rotating offset) so no two blocks repeat;
// reads land in per-slot buffers.
const size_t POOL = size_t(64) << 20;

static IoResult runIo(HANDLE h, uint64_t fileSize, DWORD block, int qd, bool write, bool sequential, double seconds, BYTE* buf, BYTE* pool) {
    std::vector<OVERLAPPED> ov(qd);
    std::vector<HANDLE> ev(qd);
    for (int i = 0; i < qd; ++i) { ev[i] = CreateEventW(nullptr, TRUE, FALSE, nullptr); }
    const uint64_t blocks = fileSize / block;
    uint64_t seq = 0, bytes = 0, ops = 0, poolOff = 0;
    IoResult r;

    auto issue = [&](int i) -> bool {
        uint64_t idx = sequential ? (seq++ % blocks) : (next() % blocks);
        uint64_t off = idx * block;
        ZeroMemory(&ov[i], sizeof(OVERLAPPED));
        ov[i].hEvent = ev[i];
        ResetEvent(ev[i]);
        ov[i].Offset = DWORD(off); ov[i].OffsetHigh = DWORD(off >> 32);
        BYTE* p = buf + size_t(i) * block;
        if (write) { p = pool + poolOff; poolOff = (poolOff + block) % (POOL - block + 1) / 4096 * 4096; }
        BOOL ok = write ? WriteFile(h, p, block, nullptr, &ov[i]) : ReadFile(h, p, block, nullptr, &ov[i]);
        return ok || GetLastError() == ERROR_IO_PENDING;
    };

    double t0 = now(), end = t0 + seconds;
    for (int i = 0; i < qd; ++i) if (!issue(i)) { r.ok = false; break; }
    int pending = r.ok ? qd : 0;
    while (pending > 0) {
        DWORD w = WaitForMultipleObjects(DWORD(qd), ev.data(), FALSE, 5000);
        if (w == WAIT_TIMEOUT) continue;
        int i = int(w - WAIT_OBJECT_0);
        if (i < 0 || i >= qd) { r.ok = false; break; }
        DWORD got = 0;
        if (!GetOverlappedResult(h, &ov[i], &got, FALSE)) { r.ok = false; ResetEvent(ev[i]); --pending; continue; }
        bytes += got; ++ops;
        if (now() < end && r.ok) { if (!issue(i)) { r.ok = false; ResetEvent(ev[i]); --pending; } }
        else { ResetEvent(ev[i]); --pending; }
    }
    double dt = now() - t0;
    if (dt > 0) { r.mbps = bytes / dt / 1e6; r.iops = ops / dt; }
    for (auto e : ev) CloseHandle(e);
    return r;
}

int runBench(int argc, char** argv) {
    if (argc < 3 || !isalpha((unsigned char)argv[2][0])) { emit("{\"type\":\"error\",\"message\":\"usage: bench <letter> [sizeMiB]\"}"); return 1; }
    wchar_t letter = wchar_t(toupper((unsigned char)argv[2][0]));
    uint64_t sizeMiB = argc > 3 ? _strtoui64(argv[3], nullptr, 10) : 1024;
    if (sizeMiB < 64) sizeMiB = 64;
    if (sizeMiB > 8192) sizeMiB = 8192;
    const uint64_t fileSize = sizeMiB << 20;

    wchar_t root[] = { letter, L':', L'\\', 0 };
    ULARGE_INTEGER freeBytes{};
    if (!GetDiskFreeSpaceExW(root, &freeBytes, nullptr, nullptr)) { emit("{\"type\":\"error\",\"message\":\"cannot read free space\"}"); return 1; }
    if (freeBytes.QuadPart < fileSize + (256ull << 20)) {
        emit("{\"type\":\"error\",\"code\":\"nospace\",\"message\":\"not enough free space\",\"free\":%llu}", freeBytes.QuadPart);
        return 1;
    }

    wchar_t path[64]; swprintf_s(path, L"%c:\\smartCheck-bench.tmp", letter);
    DeleteFileW(path);   // leftover from a killed run
    HANDLE h = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS,
        FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH |
        FILE_FLAG_OVERLAPPED | FILE_FLAG_DELETE_ON_CLOSE, nullptr);
    if (h == INVALID_HANDLE_VALUE) { emit("{\"type\":\"error\",\"message\":\"cannot create test file (%lu)\"}", GetLastError()); return 1; }

    const DWORD maxBlock = 1 << 20; const int maxQd = 32;
    BYTE* buf = (BYTE*)VirtualAlloc(nullptr, size_t(maxBlock) * 8 > size_t(4096) * maxQd ? size_t(maxBlock) * 8 : size_t(4096) * maxQd,
                                    MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    BYTE* pool = (BYTE*)VirtualAlloc(nullptr, POOL, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!buf || !pool) { CloseHandle(h); emit("{\"type\":\"error\",\"message\":\"out of memory\"}"); return 1; }
    // Random content so compressing controllers can't cheat.
    for (size_t i = 0; i < POOL / 8; ++i) ((uint64_t*)pool)[i] = next();

    emit("{\"type\":\"start\",\"sizeMiB\":%llu,\"tests\":6}", sizeMiB);

    // Prepare: fill the whole file once so reads hit real data.
    emit("{\"type\":\"phase\",\"name\":\"prepare\"}");
    {
        OVERLAPPED o{}; o.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        double last = now();
        for (uint64_t off = 0; off < fileSize; off += maxBlock) {
            o.Offset = DWORD(off); o.OffsetHigh = DWORD(off >> 32); ResetEvent(o.hEvent);
            DWORD got = 0;
            BYTE* src = pool + size_t(off % POOL);
            if (off && off % POOL == 0) for (size_t i = 0; i < POOL / 8; ++i) ((uint64_t*)pool)[i] ^= next();
            BOOL ok = WriteFile(h, src, maxBlock, nullptr, &o);
            if (!ok && GetLastError() != ERROR_IO_PENDING) { emit("{\"type\":\"error\",\"message\":\"write failed (%lu)\"}", GetLastError()); CloseHandle(o.hEvent); CloseHandle(h); return 1; }
            if (!GetOverlappedResult(h, &o, &got, TRUE)) { emit("{\"type\":\"error\",\"message\":\"write failed (%lu)\"}", GetLastError()); CloseHandle(o.hEvent); CloseHandle(h); return 1; }
            if (now() - last > 0.5) { last = now(); emit("{\"type\":\"progress\",\"phase\":\"prepare\",\"pct\":%.1f}", 100.0 * off / fileSize); }
        }
        CloseHandle(o.hEvent);
    }

    struct T { const char* name; DWORD block; int qd; bool write; bool seq; };
    const T tests[] = {
        { "seqRead",   1 << 20, 8,  false, true  },
        { "seqWrite",  1 << 20, 8,  true,  true  },
        { "rnd4kQ32Read",  4096, 32, false, false },
        { "rnd4kQ32Write", 4096, 32, true,  false },
        { "rnd4kQ1Read",   4096, 1,  false, false },
        { "rnd4kQ1Write",  4096, 1,  true,  false },
    };
    for (const auto& t : tests) {
        emit("{\"type\":\"phase\",\"name\":\"%s\"}", t.name);
        Sleep(5000);  // rest between tests, like CrystalDiskMark's default interval
        IoResult r = runIo(h, fileSize, t.block, t.qd, t.write, t.seq, 5.0, buf, pool);
        emit("{\"type\":\"result\",\"test\":\"%s\",\"mbps\":%.1f,\"iops\":%.0f,\"ok\":%s}", t.name, r.mbps, r.iops, r.ok ? "true" : "false");
    }
    CloseHandle(h);   // DELETE_ON_CLOSE removes the file
    VirtualFree(buf, 0, MEM_RELEASE);
    VirtualFree(pool, 0, MEM_RELEASE);
    emit("{\"type\":\"done\"}");
    return 0;
}

// =====================================================================
// Surface scan (read-only)
// =====================================================================

// P3: SSDs (no seek penalty) are read with overlapped I/O, 4 MiB at a time, 4 reads in flight; NVMe drives were
// several times slower than they can be at 1 MiB, one at a time. Hard disks keep plain 1 MiB reads one by one, so
// the time of each read still shows a slow area exactly. Unknown drives count as hard disks.
// SMARTCHECK_SCAN_MODE=hdd|ssd forces a mode (testing).
static bool noSeekPenalty(HANDLE h) {
    const char* force = getenv("SMARTCHECK_SCAN_MODE");
    if (force && !strcmp(force, "ssd")) return true;
    if (force && !strcmp(force, "hdd")) return false;
    STORAGE_PROPERTY_QUERY q{};
    q.PropertyId = StorageDeviceSeekPenaltyProperty;
    q.QueryType = PropertyStandardQuery;
    DEVICE_SEEK_PENALTY_DESCRIPTOR d{};
    DWORD r = 0;
    return DeviceIoControl(h, IOCTL_STORAGE_QUERY_PROPERTY, &q, sizeof(q), &d, sizeof(d), &r, nullptr) && r >= sizeof(d) && !d.IncursSeekPenalty;
}

int runScan(int argc, char** argv) {
    if (argc < 3) { emit("{\"type\":\"error\",\"message\":\"usage: scan <diskIndex>\"}"); return 1; }
    int idx = atoi(argv[2]);
    std::string why;
    if (argc >= 5 && !identityMatches(idx, argv[3], argv[4], why)) {
        emit("{\"type\":\"error\",\"code\":\"changed\",\"message\":\"disk %d is not the selected disk any more (%s)\"}", idx, why.c_str());
        return 1;
    }
    wchar_t path[64]; swprintf_s(path, L"\\\\.\\PhysicalDrive%d", idx);
    // GENERIC_READ only: the scan never writes to the disk.
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_FLAG_NO_BUFFERING, nullptr);
    if (h == INVALID_HANDLE_VALUE) { emit("{\"type\":\"error\",\"message\":\"cannot open disk (%lu)\"}", GetLastError()); return 1; }

    DWORD ret = 0;
    GET_LENGTH_INFORMATION len{};
    if (!DeviceIoControl(h, IOCTL_DISK_GET_LENGTH_INFO, nullptr, 0, &len, sizeof(len), &ret, nullptr)) {
        emit("{\"type\":\"error\",\"message\":\"cannot read disk size\"}"); CloseHandle(h); return 1;
    }
    DISK_GEOMETRY_EX geo{};
    DWORD sector = 512;
    if (DeviceIoControl(h, IOCTL_DISK_GET_DRIVE_GEOMETRY_EX, nullptr, 0, &geo, sizeof(geo), &ret, nullptr) && geo.Geometry.BytesPerSector)
        sector = geo.Geometry.BytesPerSector;

    const uint64_t total = uint64_t(len.Length.QuadPart) / sector * sector;
    const DWORD MIB = 1 << 20;
    const int CELLS = 1000;
    const double SLOW = 0.2, VERY_SLOW = 0.6;   // seconds per 1 MiB read (scaled to the read size)
    BYTE* buf = (BYTE*)VirtualAlloc(nullptr, MIB, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);   // HDD reads and re-reads

    // P3: second handle for the overlapped reads on an SSD (the first one stays synchronous for re-reading bad areas).
    bool ssd = noSeekPenalty(h);
    HANDLE ho = INVALID_HANDLE_VALUE;
    const int SSD_QD = 4;
    struct Slot { OVERLAPPED ov; HANDLE ev; BYTE* buf; uint64_t pos; DWORD n; double t; bool pending; DWORD err; };
    Slot slots[SSD_QD] = {};
    if (ssd) {
        ho = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_FLAG_NO_BUFFERING | FILE_FLAG_OVERLAPPED, nullptr);
        for (auto& sl : slots) {
            if (ho == INVALID_HANDLE_VALUE) break;
            sl.ev = CreateEventW(nullptr, TRUE, FALSE, nullptr);
            sl.buf = (BYTE*)VirtualAlloc(nullptr, 4 * MIB, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
            if (!sl.ev || !sl.buf) { CloseHandle(ho); ho = INVALID_HANDLE_VALUE; }
        }
        if (ho == INVALID_HANDLE_VALUE) ssd = false;   // could not set it up: read like a hard disk
    }
    const DWORD chunk = ssd ? 4 * MIB : MIB;
    const int QD = ssd ? SSD_QD : 1;
    const double scale = double(chunk) / MIB;

    emit("{\"type\":\"start\",\"size\":%llu,\"sector\":%lu,\"cells\":%d,\"mode\":\"%s\",\"chunk\":%lu,\"qd\":%d}", total, sector, CELLS, ssd ? "ssd" : "hdd", chunk, QD);

    std::vector<int> cell(CELLS, -1);
    std::vector<uint64_t> badLbas;
    uint64_t bad = 0, slow = 0, verySlow = 0, pos = 0;
    double t0 = now(), lastEmit = t0;
    std::string pendingCells;   // finished cells not yet sent, starting at pendingFrom
    int pendingFrom = 0, lastCell = -1;

    auto readAt = [&](uint64_t off, DWORD n, DWORD& got) {
        LARGE_INTEGER li; li.QuadPart = LONGLONG(off);
        if (!SetFilePointerEx(h, li, nullptr, FILE_BEGIN)) return false;
        return ReadFile(h, buf, n, &got, nullptr) && got == n;
    };
    auto flushCells = [&](int upTo) {
        for (int c = lastCell + 1; c <= upTo && c < CELLS; ++c) {
            if (cell[c] < 0) cell[c] = 0;
            if (pendingCells.empty()) pendingFrom = c;
            pendingCells += (pendingCells.empty() ? "" : ",") + std::to_string(cell[c]);
        }
        if (upTo > lastCell) lastCell = upTo;
    };

    // J6: a failed read is first checked for "the drive is gone" (USB box unplugged, drive dropped off the bus):
    // that is not millions of bad sectors. Otherwise the chunk is narrowed down 1 MiB -> 64 KiB -> 4 KiB -> sector
    // (good parts are skipped), with a time budget per chunk so a bad area cannot hang the scan for hours.
    const double CHUNK_BUDGET = 20.0 * scale;   // seconds per chunk (20 s per MiB) for re-reading a bad chunk
    const int ALL_BAD_RUN = int(64 / scale);    // 64 MiB of fully bad chunks in a row: skip 1 GiB as one bad area
    const uint64_t SKIP = 1ull << 30;
    auto gone = [](DWORD e) {
        return e == ERROR_NO_SUCH_DEVICE || e == ERROR_DEVICE_NOT_CONNECTED || e == ERROR_NOT_READY ||
               e == ERROR_INVALID_HANDLE || e == ERROR_DEV_NOT_EXIST || e == ERROR_MEDIA_CHANGED || e == ERROR_FILE_NOT_FOUND;
    };
    std::vector<std::pair<uint64_t, uint64_t>> ranges;   // bad LBA ranges [first, last]
    bool estimated = false, disconnected = false, rangesFull = false;
    DWORD goneErr = 0;
    auto markBad = [&](uint64_t off, uint64_t len) {
        if (!len) return;
        const uint64_t a = off / sector, b = (off + len - 1) / sector;
        bad += b - a + 1;
        for (uint64_t l = a; l <= b && badLbas.size() < 200; ++l) badLbas.push_back(l);
        if (!ranges.empty() && ranges.back().second + 1 >= a) ranges.back().second = std::max(ranges.back().second, b);
        else if (ranges.size() < 200) ranges.push_back({ a, b });
        else rangesFull = true;
    };
    std::function<void(uint64_t, uint64_t, double)> probe = [&](uint64_t off, uint64_t len, double deadline) {
        uint64_t step = len > 65536 ? 65536 : len > 4096 ? 4096 : sector;
        if (step < sector) step = sector;
        for (uint64_t o = off; o < off + len; o += step) {
            const uint64_t l = std::min<uint64_t>(step, off + len - o);
            if (now() > deadline) { markBad(o, off + len - o); estimated = true; return; }   // out of time: rest counts as bad
            DWORD g = 0;
            if (readAt(o, (DWORD)l, g)) continue;
            DWORD e = GetLastError();
            if (gone(e)) { disconnected = true; goneErr = e; return; }
            if (l <= sector) markBad(o, l); else probe(o, l, deadline);
            if (disconnected) return;
        }
    };
    auto cellOf = [&](uint64_t p) { return std::min(CELLS - 1, int((p * CELLS) / total)); };
    int allBadRun = 0;

    // Chunks come back in disk order: one read at a time on a hard disk, up to QD reads in flight on an SSD.
    struct Chunk { uint64_t pos; DWORD n; bool ok; DWORD err; double dt; };
    uint64_t nextPos = 0;   // next chunk to read (SSD: to queue)
    int head = 0, queued = 0;
    double lastDone = 0;
    auto submit = [&]() {
        while (ssd && queued < QD && nextPos < total) {
            Slot& sl = slots[(head + queued) % QD];
            sl.pos = nextPos;
            sl.n = DWORD(std::min<uint64_t>(chunk, total - nextPos));
            ZeroMemory(&sl.ov, sizeof(sl.ov));
            sl.ov.Offset = DWORD(nextPos & 0xFFFFFFFFull);
            sl.ov.OffsetHigh = DWORD(nextPos >> 32);
            sl.ov.hEvent = sl.ev;
            ResetEvent(sl.ev);
            sl.t = now();
            sl.pending = true; sl.err = 0;
            if (!ReadFile(ho, sl.buf, sl.n, nullptr, &sl.ov)) {
                DWORD e = GetLastError();
                if (e != ERROR_IO_PENDING) { sl.pending = false; sl.err = e ? e : ERROR_READ_FAULT; }
            }
            nextPos += sl.n;
            ++queued;
        }
    };
    auto drain = [&]() {   // stop the reads in flight (a skipped dead area, the drive gone, the end)
        if (!ssd || !queued) return;
        CancelIoEx(ho, nullptr);
        for (int i = 0; i < queued; ++i) { Slot& sl = slots[(head + i) % QD]; DWORD g = 0; if (sl.pending) GetOverlappedResult(ho, &sl.ov, &g, TRUE); }
        head = 0; queued = 0;
    };
    auto take = [&](Chunk& c) -> bool {
        if (!ssd) {
            if (nextPos >= total) return false;
            c.pos = nextPos; c.n = DWORD(std::min<uint64_t>(chunk, total - nextPos));
            DWORD got = 0;
            const double s = now();
            c.ok = readAt(c.pos, c.n, got);
            c.err = c.ok ? 0 : GetLastError();
            c.dt = now() - s;
            nextPos += c.n;
            return true;
        }
        submit();
        if (!queued) return false;
        Slot& sl = slots[head];
        c.pos = sl.pos; c.n = sl.n;
        if (sl.pending) {
            DWORD got = 0;
            const BOOL r = GetOverlappedResult(ho, &sl.ov, &got, TRUE);
            c.ok = r && got == sl.n;
            c.err = r ? 0 : GetLastError();   // a short read is not "the drive is gone": re-read it in small pieces
        } else { c.ok = false; c.err = sl.err; }
        // Time this read held things up: from when it was queued or the previous one came back, whichever is later.
        // (Measured from queueing alone, a slow USB stick would look slow everywhere with 4 reads waiting in line.)
        const double t = now();
        c.dt = t - std::max(sl.t, lastDone);
        lastDone = t;
        sl.pending = false;
        head = (head + 1) % QD; --queued;
        submit();   // keep the queue full while this chunk is looked at
        return true;
    };
    auto seekTo = [&](uint64_t p) { drain(); nextPos = p; lastDone = 0; };
    auto cleanup = [&]() {
        drain();
        if (ho != INVALID_HANDLE_VALUE) CloseHandle(ho);
        for (auto& sl : slots) { if (sl.ev) CloseHandle(sl.ev); if (sl.buf) VirtualFree(sl.buf, 0, MEM_RELEASE); }
        CloseHandle(h);
        VirtualFree(buf, 0, MEM_RELEASE);
    };

    Chunk ck{};
    while (take(ck)) {
        pos = ck.pos;
        const DWORD n = ck.n;
        const bool ok = ck.ok;
        const double dt = ck.dt;
        int state = 0;   // 0 ok, 1 slow, 2 very slow, 3 unreadable
        uint64_t skipBytes = 0;
        if (!ok) {
            DWORD e = ck.err;
            uint64_t before = bad;
            if (gone(e)) { disconnected = true; goneErr = e; }
            else probe(pos, n, now() + CHUNK_BUDGET);
            if (disconnected) {
                cleanup();
                emit("{\"type\":\"error\",\"code\":\"disconnected\",\"winerr\":%lu,\"pct\":%.2f,\"bad\":%llu,\"message\":\"the disk stopped responding during the scan (%lu)\"}",
                     goneErr, 100.0 * pos / total, bad, goneErr);
                return 1;
            }
            const uint64_t badHere = bad - before;
            if (badHere) {
                state = 3;
                allBadRun = badHere * sector >= n ? allBadRun + 1 : 0;
                if (allBadRun >= ALL_BAD_RUN && pos + n < total) {   // a large dead area: mark the next 1 GiB bad and move on
                    skipBytes = std::min<uint64_t>(SKIP, total - pos - n) / sector * sector;
                    allBadRun = 0; estimated = true;
                }
            } else {
                allBadRun = 0;
                if (dt >= VERY_SLOW * scale) { state = 2; ++verySlow; }
                else if (dt >= SLOW * scale) { state = 1; ++slow; }
            }
        } else {
            allBadRun = 0;
            if (dt >= VERY_SLOW * scale) { state = 2; ++verySlow; }
            else if (dt >= SLOW * scale) { state = 1; ++slow; }
        }

        for (int c = cellOf(pos); c <= cellOf(pos + n - 1); ++c) if (state > cell[c]) cell[c] = state;   // a 4 MiB read can cover two cells of a small drive
        pos += n;
        if (skipBytes) {
            markBad(pos, skipBytes);
            for (int k = cellOf(pos); k <= cellOf(pos + skipBytes - 1); ++k) cell[k] = 3;
            pos += skipBytes;
            seekTo(pos);
        }
        int doneCell = int((pos * CELLS) / total) - 1;
        if (pos >= total) doneCell = CELLS - 1;
        if (doneCell > lastCell) flushCells(doneCell);

        double t = now();
        if (t - lastEmit >= 0.5 || pos >= total) {
            lastEmit = t;
            double el = t - t0;
            emit("{\"type\":\"progress\",\"pct\":%.2f,\"done\":%llu,\"mbps\":%.1f,\"elapsed\":%.0f,\"bad\":%llu,\"slow\":%llu,\"verySlow\":%llu,\"from\":%d,\"cells\":[%s]}",
                 100.0 * pos / total, pos, el > 0 ? pos / el / 1e6 : 0.0, el, bad, slow, verySlow,
                 pendingCells.empty() ? lastCell + 1 : pendingFrom, pendingCells.c_str());
            pendingCells.clear();
        }
    }
    cleanup();

    std::string lbas, rj;
    for (size_t i = 0; i < badLbas.size(); ++i) lbas += (i ? "," : "") + std::to_string(badLbas[i]);
    for (size_t i = 0; i < ranges.size(); ++i) rj += (i ? ",[" : "[") + std::to_string(ranges[i].first) + "," + std::to_string(ranges[i].second) + "]";
    // bad = bad sectors (an estimate when a time budget ran out or a dead area was skipped).
    emit("{\"type\":\"done\",\"bad\":%llu,\"badEstimated\":%s,\"slow\":%llu,\"verySlow\":%llu,\"seconds\":%.0f,\"badLbas\":[%s],\"badRanges\":[%s],\"badRangesTruncated\":%s}",
         bad, estimated ? "true" : "false", slow, verySlow, now() - t0, lbas.c_str(), rj.c_str(), rangesFull ? "true" : "false");
    return 0;
}
