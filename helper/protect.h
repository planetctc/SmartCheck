// smartCheck helper: shared checks for the commands that write to (or read a whole) physical disk.
//   - which disk is which: the same serial / model / size the main scan prints (D1)
//   - which disks must never be erased or filled: Windows, boot partition, page file, smartCheck itself (D2)
//   - every volume on a disk, for lock + dismount before erasing (D2)
#pragma once
#include <cstdint>
#include <map>
#include <string>
#include <vector>

// Main scan's identity of \\.\PhysicalDriveN (smartdisk-helper.cpp). false = the disk cannot be opened.
bool readDiskIdentity(int idx, std::string& serial, std::string& model, uint64_t& sizeBytes);

// Checks that PhysicalDrive<idx> is still the disk the app showed. id = its serial, or "model:<model>" for a disk
// without a serial; size = sizeBytes as printed by the scan. Prints nothing; why = "open" | "changed".
bool identityMatches(int idx, const char* id, const char* size, std::string& why);

struct DiskProtection {
    std::vector<std::string> reasons;   // windows | boot | pagefile | app | data | unknown; non-empty = never erase / fill
    bool bootPart = false;              // has an EFI system partition or an active MBR partition: warn before erasing
};

// Every disk index that holds part of a protected volume, plus disks with a boot partition.
// Key -1 = "could not tell where Windows is": the caller must treat every disk as protected.
std::map<int, DiskProtection> diskProtection();

// Volume GUID paths (\\?\Volume{...}, no trailing backslash) with at least one extent on disk idx.
std::vector<std::wstring> volumesOnDisk(int idx);

// JSON array text like ["windows","boot"].
std::string reasonsJson(const std::vector<std::string>& r);
