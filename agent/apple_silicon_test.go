package main

import (
	"testing"
	"time"
)

func TestAppleGPUReport(t *testing.T) {
	for _, tc := range []struct {
		counter string
		want    float64
		valid   bool
	}{
		{"0", 0, true}, {"28", 28, true}, {"37.5", 37.5, true}, {"100", 100, true},
		{"100.1", 0, false}, {"1000", 0, false}, {"1e3", 0, false},
		{"-2", 0, false}, {"unknown", 0, false}, {"", 0, false},
	} {
		raw := `+-o AGXAccelerator
    "PerformanceStatistics" = {"Renderer Utilization %"=16,"Device Utilization %"=` + tc.counter + `,"Tiler Utilization %"=72}
    "model" = "Apple M2 Pro"`
		var r Report
		r.applyAppleGPU([]byte(raw))
		if r.sampledGPUName != "Apple M2 Pro" {
			t.Errorf("counter %q: lost model %q", tc.counter, r.sampledGPUName)
		}
		if !tc.valid {
			if len(r.GPUs) != 0 {
				t.Errorf("counter %q generated a sample: %+v", tc.counter, r.GPUs)
			}
			continue
		}
		want := GPUInfo{DeviceName: "Apple M2 Pro", Utilization: tc.want}
		if len(r.GPUs) != 1 || r.GPUs[0] != want || r.GPU != tc.want {
			t.Errorf("counter %q: got %v, %+v", tc.counter, r.GPU, r.GPUs)
		}
	}
}

func TestAppleGPURequiresMatchingDevice(t *testing.T) {
	raw := `+-o Other
 | "model" = "Other accelerator"
 | "PerformanceStatistics" = {"Device Utilization %"=99}
+-o AGXAccelerator
    "model" = "Apple M3"
    "PerformanceStatistics" = {"Renderer Utilization %"=88}`
	if name, list := parseAppleGPU([]byte(raw)); name != "Apple M3" || len(list) != 0 {
		t.Fatalf("unexpected device or counter: %q, %+v", name, list)
	}
	for _, input := range []string{"", `"PerformanceStatistics"={"Device Utilization %"=0}`, `"model"="Other"`} {
		if name, list := parseAppleGPU([]byte(input)); name != "" || len(list) != 0 {
			t.Errorf("unexpected sample for %q", input)
		}
	}
}

func TestAppleGPUFirstAndRecoveredSample(t *testing.T) {
	if !appleSilicon {
		t.Skip("requires Apple Silicon host metadata")
	}
	p, _ := basicInfoDeliveryFixture(t)
	now := time.Now()
	for _, initialFailure := range []bool{false, true} {
		if initialFailure {
			p = &reportPreparer{lastBasicInfoAt: now}
		}
		var r Report
		r.applyAppleGPU([]byte("\"model\" = \"Apple M3\"\n\"PerformanceStatistics\" = {\"Device Utilization %\"=35}"))
		p.attachBasicInfoIfDue(&r, now.Add(time.Second))
		if r.BasicInfo == nil || r.BasicInfo.GPUName != "Apple M3" || r.GPU != 35 {
			t.Fatalf("missing GPU data (initial failure=%v)", initialFailure)
		}
		var missing Report
		p.attachBasicInfoIfDue(&missing, now.Add(2*basicInfoRefreshInterval))
		if missing.BasicInfo == nil || missing.BasicInfo.GPUName != "Apple M3" || len(missing.GPUs) != 0 {
			t.Fatal("a transient read failure must retain only the model")
		}
	}
}

func TestAppleCPUUsesSecondSample(t *testing.T) {
	const first = "      cpu\n us sy id\n  7  6 87\n"
	for input, want := range map[string]float64{
		first + " 13 10 77\n":  23,
		first + " 99  1  0\n":  100,
		first + "  0  0 100\n": 0,
		first + " 10 10 -2\n":  0,
		first:                  0,
		"":                     0,
	} {
		if got := parseAppleCPU([]byte(input)); got != want {
			t.Errorf("iostat %q: got %v, want %v", input, got, want)
		}
	}
}
