// smartCheck helper: which physical disks must never be erased or filled (D2), and every volume on a disk.
//
// A disk is protected when ANY extent of one of these volumes is on it (spanned / dynamic / Storage Spaces volumes
// list several disks, and every one of them is protected):
//   windows   the volume holding the Windows folder (also holds hiberfil.sys and swapfile.sys)
//   boot      the system partition this PC boots from (HKLM\SYSTEM\Setup\SystemPartition), e.g. the EFI partition
//             that Windows setup put on an old HDD when Windows itself went onto a new SSD
//   pagefile  a volume with a page file
//   app       the volume smartCheck is installed on
//   data      the volume holding %ProgramData% (smartCheck's settings, history and monitor state)
//   unknown   one of the above could not be traced to a disk: every disk is treated as protected
// Separately, a disk with an EFI system partition (or an active MBR partition) gets bootPart = true: erasing it
// may leave some PC unable to start, so the app asks again and the helper needs "allowboot".

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <winioctl.h>
#include <cstdlib>
#include <cwchar>
#include <cwctype>
#include <string>
#include <vector>
#include <map>
#include "protect.h"
#pragma comment(lib, "advapi32.lib")

namespace {

struct Vol {
    std::wstring name;      // \\?\Volume{...}\  (as FindFirstVolumeW gives it)
    std::vector<int> disks; // disk numbers of all extents
    bool known = false;     // extents could be read
};

std::wstring lower(std::wstring s) { for (auto& c : s) c = (wchar_t)towlower(c); return s; }
std::wstring noSlash(std::wstring s) { if (!s.empty() && s.back() == L'\\') s.pop_back(); return s; }

std::vector<Vol> enumVolumes() {
    std::vector<Vol> out;
    wchar_t name[MAX_PATH]{};
    HANDLE f = FindFirstVolumeW(name, MAX_PATH);
    if (f == INVALID_HANDLE_VALUE) return out;
    do {
        Vol v; v.name = name;
        HANDLE h = CreateFileW(noSlash(v.name).c_str(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
        if (h != INVALID_HANDLE_VALUE) {
            std::vector<BYTE> buf(sizeof(VOLUME_DISK_EXTENTS) + 63 * sizeof(DISK_EXTENT));
            DWORD ret = 0;
            if (DeviceIoControl(h, IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS, nullptr, 0, buf.data(), (DWORD)buf.size(), &ret, nullptr)) {
                auto* e = (VOLUME_DISK_EXTENTS*)buf.data();
                for (DWORD i = 0; i < e->NumberOfDiskExtents; ++i) v.disks.push_back((int)e->Extents[i].DiskNumber);
                v.known = true;
            } else {
                STORAGE_DEVICE_NUMBER sdn{};
                if (DeviceIoControl(h, IOCTL_STORAGE_GET_DEVICE_NUMBER, nullptr, 0, &sdn, sizeof(sdn), &ret, nullptr)) {
                    v.disks.push_back((int)sdn.DeviceNumber); v.known = true;
                }
            }
            CloseHandle(h);
        }
        out.push_back(v);
    } while (FindNextVolumeW(f, name, MAX_PATH));
    FindVolumeClose(f);
    return out;
}

// \\?\Volume{...}\ of the volume a path lives on ("" if not found).
std::wstring volumeOfPath(const std::wstring& p) {
    if (p.empty()) return L"";
    wchar_t mp[MAX_PATH]{}, guid[64]{};
    if (!GetVolumePathNameW(p.c_str(), mp, MAX_PATH)) return L"";
    if (!GetVolumeNameForVolumeMountPointW(mp, guid, 64)) return L"";
    return guid;
}

std::wstring regString(const wchar_t* key, const wchar_t* value, DWORD type) {
    DWORD bytes = 0;
    if (RegGetValueW(HKEY_LOCAL_MACHINE, key, value, type, nullptr, nullptr, &bytes) != ERROR_SUCCESS || !bytes) return L"";
    std::wstring s(bytes / sizeof(wchar_t) + 1, L'\0');
    if (RegGetValueW(HKEY_LOCAL_MACHINE, key, value, type, nullptr, &s[0], &bytes) != ERROR_SUCCESS) return L"";
    return s;   // REG_MULTI_SZ: strings separated by \0, ends with \0\0
}

// GPT partition type of the EFI system partition: c12a7328-f81f-11d2-ba4b-00a0c93ec93b
const GUID EFI_SYSTEM = { 0xC12A7328, 0xF81F, 0x11D2, { 0xBA, 0x4B, 0x00, 0xA0, 0xC9, 0x3E, 0xC9, 0x3B } };

bool hasBootPartition(int idx) {
    wchar_t path[64]; swprintf_s(path, L"\\\\.\\PhysicalDrive%d", idx);
    HANDLE h = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    std::vector<BYTE> buf(sizeof(DRIVE_LAYOUT_INFORMATION_EX) + 255 * sizeof(PARTITION_INFORMATION_EX));
    DWORD ret = 0;
    bool boot = false;
    if (DeviceIoControl(h, IOCTL_DISK_GET_DRIVE_LAYOUT_EX, nullptr, 0, buf.data(), (DWORD)buf.size(), &ret, nullptr)) {
        auto* l = (DRIVE_LAYOUT_INFORMATION_EX*)buf.data();
        for (DWORD i = 0; i < l->PartitionCount && !boot; ++i) {
            const auto& p = l->PartitionEntry[i];
            if (p.PartitionStyle == PARTITION_STYLE_GPT && IsEqualGUID(p.Gpt.PartitionType, EFI_SYSTEM)) boot = true;
            if (p.PartitionStyle == PARTITION_STYLE_MBR && p.PartitionLength.QuadPart > 0 && (p.Mbr.BootIndicator || p.Mbr.PartitionType == 0xEF)) boot = true;
        }
    }
    CloseHandle(h);
    return boot;
}

} // namespace

std::vector<std::wstring> volumesOnDisk(int idx) {
    std::vector<std::wstring> out;
    for (const auto& v : enumVolumes())
        for (int d : v.disks) if (d == idx) { out.push_back(noSlash(v.name)); break; }
    return out;
}

std::map<int, DiskProtection> diskProtection() {
    std::map<int, DiskProtection> out;
    const auto vols = enumVolumes();
    auto add = [&](const std::wstring& volName, const char* why) {
        if (volName.empty()) { out[-1].reasons.push_back("unknown"); return; }
        const std::wstring want = lower(volName);
        for (const auto& v : vols) {
            if (lower(v.name) != want) continue;
            if (!v.known || v.disks.empty()) { out[-1].reasons.push_back("unknown"); return; }
            for (int d : v.disks) {
                auto& r = out[d].reasons;
                bool dup = false; for (auto& x : r) if (x == why) dup = true;
                if (!dup) r.push_back(why);
            }
            return;
        }
        out[-1].reasons.push_back("unknown");
    };

    wchar_t buf[MAX_PATH]{};
    GetSystemDirectoryW(buf, MAX_PATH);
    add(volumeOfPath(buf), "windows");

    // The partition the firmware boots from, as \Device\HarddiskVolumeN. Match it to a volume by its NT device name.
    std::wstring sysPart = regString(L"SYSTEM\\Setup", L"SystemPartition", RRF_RT_REG_SZ);
    sysPart = lower(std::wstring(sysPart.c_str()));
    if (!sysPart.empty()) {
        std::wstring found;
        for (const auto& v : vols) {
            std::wstring n = noSlash(v.name);                // \\?\Volume{...}
            if (n.size() < 5) continue;
            wchar_t target[MAX_PATH]{};
            if (QueryDosDeviceW(n.substr(4).c_str(), target, MAX_PATH) && lower(target) == sysPart) { found = v.name; break; }
        }
        add(found, "boot");
    }

    // Page files: ExistingPageFiles lists them as \??\C:\pagefile.sys.
    std::wstring pf = regString(L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management", L"ExistingPageFiles", RRF_RT_REG_MULTI_SZ);
    for (const wchar_t* p = pf.c_str(); *p; p += wcslen(p) + 1) {
        std::wstring s = p;
        if (s.rfind(L"\\??\\", 0) == 0) s = s.substr(4);
        if (s.size() >= 3 && s[1] == L':') add(volumeOfPath(s.substr(0, 3)), "pagefile");
    }

    GetModuleFileNameW(nullptr, buf, MAX_PATH);
    add(volumeOfPath(buf), "app");
    if (GetEnvironmentVariableW(L"ProgramData", buf, MAX_PATH)) add(volumeOfPath(buf), "data");

    // Belt and braces: the old drive-letter check (Windows disk by letter).
    GetSystemDirectoryW(buf, MAX_PATH);
    wchar_t v[] = { L'\\', L'\\', L'.', L'\\', buf[0], L':', 0 };
    HANDLE h = CreateFileW(v, 0, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
    if (h != INVALID_HANDLE_VALUE) {
        STORAGE_DEVICE_NUMBER sdn{}; DWORD ret = 0;
        if (DeviceIoControl(h, IOCTL_STORAGE_GET_DEVICE_NUMBER, nullptr, 0, &sdn, sizeof(sdn), &ret, nullptr)) {
            auto& r = out[(int)sdn.DeviceNumber].reasons;
            bool dup = false; for (auto& x : r) if (x == "windows") dup = true;
            if (!dup) r.push_back("windows");
        }
        CloseHandle(h);
    }

    for (int i = 0; i < 32; ++i) if (hasBootPartition(i)) out[i].bootPart = true;
    return out;
}

std::string reasonsJson(const std::vector<std::string>& r) {
    std::string s = "[";
    for (size_t i = 0; i < r.size(); ++i) s += (i ? ",\"" : "\"") + r[i] + "\"";
    return s + "]";
}

bool identityMatches(int idx, const char* id, const char* size, std::string& why) {
    std::string serial, model; uint64_t bytes = 0;
    if (!readDiskIdentity(idx, serial, model, bytes)) { why = "open"; return false; }
    const std::string want = id ? id : "";
    const uint64_t wantSize = size ? _strtoui64(size, nullptr, 10) : 0;
    bool same = wantSize == bytes && !want.empty() &&
                (want.rfind("model:", 0) == 0 ? serial.empty() && want.substr(6) == model : want == serial);
    if (!same) why = "changed";
    return same;
}
