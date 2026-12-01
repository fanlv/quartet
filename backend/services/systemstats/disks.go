package systemstats

import (
	"context"
	"fmt"

	"github.com/shirou/gopsutil/v4/disk"

	"github.com/fanlv/quartet/backend/types/model"
	quartetpath "github.com/fanlv/quartet/backend/types/path"
)

func collectDisks(ctx context.Context, report *model.SystemStats) {
	systemPath, err := systemDiskPath()
	if err == nil {
		report.Disk, err = readDisk(ctx, systemPath)
	}
	if err != nil {
		report.Errors = append(report.Errors, fmt.Sprintf("collect system disk: %v", err))
	}

	dataPath, err := quartetpath.LocalMemoryDir()
	if err != nil {
		report.Errors = append(report.Errors, fmt.Sprintf("resolve data disk: %v", err))
		return
	}
	if report.Disk != nil {
		same, err := sameVolume(systemPath, dataPath)
		if err != nil {
			report.Errors = append(report.Errors, fmt.Sprintf("compare system and data disks: %v", err))
			return
		}
		if same {
			return
		}
	}
	report.DataDisk, err = readDisk(ctx, dataPath)
	if err != nil {
		report.Errors = append(report.Errors, fmt.Sprintf("collect data disk: %v", err))
	}
}

func readDisk(ctx context.Context, path string) (*model.SystemDiskStats, error) {
	usage, err := disk.UsageWithContext(ctx, path)
	if err != nil {
		return nil, fmt.Errorf("read disk usage for %q: %w", path, err)
	}
	if usage.Total == 0 {
		return nil, fmt.Errorf("read disk usage for %q: total capacity is zero", path)
	}
	// Count reserved space and space used by sibling APFS volumes as occupied.
	available := min(usage.Free, usage.Total)
	used := usage.Total - available
	return &model.SystemDiskStats{
		Path: path, TotalBytes: usage.Total, UsedBytes: used, AvailableBytes: available,
		UsagePercent: 100 * float64(used) / float64(usage.Total),
	}, nil
}
