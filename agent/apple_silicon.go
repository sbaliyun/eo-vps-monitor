package main

import (
	"bytes"
	"context"
	"regexp"
	"runtime"
	"strconv"
	"strings"
)

const appleSilicon = runtime.GOOS == "darwin" && runtime.GOARCH == "arm64"

var (
	appleDeviceName = regexp.MustCompile(`(?m)^[| \t]*"model"[ \t]*=[ \t]*"(Apple [^"\r\n]{1,95})"`)
	appleDeviceUse  = regexp.MustCompile(`"Device Utilization %"[ \t]*=[ \t]*([0-9]{1,3}(?:\.[0-9]+)?)[ \t]*[,}]`)
)

// ioreg may list multiple accelerators. Only pair a model with the device-wide
// counter in its own entry, never with a renderer or tiler counter.
func parseAppleGPU(raw []byte) (string, []GPUInfo) {
	var name string
	for entry := range bytes.SplitSeq(raw, []byte("\n+-o ")) {
		model := appleDeviceName.FindSubmatch(entry)
		if model == nil {
			continue
		}
		name = strings.TrimSpace(string(model[1]))
		sample := appleDeviceUse.FindSubmatch(entry)
		if sample == nil {
			continue
		}
		value, err := strconv.ParseFloat(string(sample[1]), 64)
		if err == nil && value >= 0 && value <= 100 {
			// Unified memory is not dedicated VRAM. No GPU temperature here.
			return name, []GPUInfo{{DeviceName: name, Utilization: value}}
		}
	}
	return name, nil
}

func (r *Report) collectAppleGPU() {
	raw, err := runBoundedCommand(context.Background(), auxiliaryCommandTimeout,
		"/usr/sbin/ioreg", "-r", "-c", "IOAccelerator", "-l", "-w", "0", "-d", "1")
	if err != nil {
		return
	}
	r.applyAppleGPU(raw)
}

func (r *Report) applyAppleGPU(raw []byte) {
	r.sampledGPUName, r.GPUs = parseAppleGPU(raw)
	if len(r.GPUs) > 0 {
		r.GPU = r.GPUs[0].Utilization
	}
}

func setAppleHostLabels(info *BasicInfo, version string) {
	info.OS = strings.TrimSpace("macOS " + version)
	raw, err := runBoundedCommand(context.Background(), auxiliaryCommandTimeout,
		"/usr/sbin/sysctl", "-n", "kern.hv_vmm_present")
	if err == nil && strings.TrimSpace(string(raw)) == "0" {
		info.Virtualization = "物理机"
	}
}

// The standard cross-compiled Darwin Agent uses CGO_ENABLED=0, where
// gopsutil cannot read CPU times. Match its one-second sampling interval.
func readAppleCPU() float64 {
	raw, err := runBoundedCommand(context.Background(), auxiliaryCommandTimeout,
		"/usr/sbin/iostat", "-d", "-C", "-n", "0", "-c", "2", "-w", "1")
	if err != nil {
		return 0
	}
	return parseAppleCPU(raw)
}

func parseAppleCPU(raw []byte) float64 {
	// CPU-only output is "cpu", "us sy id", a boot average, then our sample.
	fields := strings.Fields(string(raw))
	if len(fields) != 10 || fields[0] != "cpu" || fields[1] != "us" || fields[2] != "sy" || fields[3] != "id" {
		return 0
	}
	idle, err := strconv.Atoi(fields[9])
	if err != nil || idle < 0 || idle > 100 {
		return 0
	}
	return float64(100 - idle)
}
