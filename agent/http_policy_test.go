package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const idleHTTPPolicy = `{"type":"policy","mode":"idle","sample_interval_sec":60,"report_interval_sec":180,"idle_policy_ttl_sec":60}`
const activeHTTPPolicy = `{"type":"policy","mode":"active","sample_interval_sec":10,"report_interval_sec":10,"policy_ttl_sec":30,"report_now":true}`

func httpReporterFixture(t *testing.T, bootstrap string, ack func(int, []Report) string) (*httpReporter, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	var gets, posts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Header.Get("Authorization") != "Bearer fixture-token" {
			t.Error("missing authorization")
		}
		switch req.Method + " " + req.URL.Path {
		case "GET /api/clients/policy":
			gets.Add(1)
			_, _ = io.WriteString(w, bootstrap)
		case "POST /api/clients/report":
			if req.Header.Get("X-Agent-Policy") != "inline-v1" {
				t.Error("missing inline policy request")
			}
			raw, err := io.ReadAll(req.Body)
			if err != nil {
				t.Error(err)
			}
			reports, err := decodeWireReports(raw)
			if err != nil {
				t.Error(err)
			}
			_, _ = io.WriteString(w, ack(int(posts.Add(1)), reports))
		default:
			t.Errorf("unexpected request %s %s", req.Method, req.URL.Path)
			http.NotFound(w, req)
		}
	}))
	oldURL, oldToken, oldInterval := serverURL, token, reportInterval
	serverURL, token = server.URL, "fixture-token"
	t.Cleanup(func() {
		server.Close()
		serverURL, token, reportInterval = oldURL, oldToken, oldInterval
	})
	preparer, state := basicInfoDeliveryFixture(t)
	preparer.lastBasicInfoAt = time.Now()
	return &httpReporter{preparer: preparer, probes: state, sample: time.Minute, upload: time.Minute}, &gets, &posts
}

func TestHTTPInlinePolicyBatchesAndSwitchesWithoutPolling(t *testing.T) {
	// The optional policy can exceed the 4 KiB limit for HTTP error messages.
	version := strings.Repeat("v", maxHTTPErrorBodyBytes+1)
	reporter, gets, posts := httpReporterFixture(t, idleHTTPPolicy, func(n int, batch []Report) string {
		expected := []int{1, 3, 1, 3}
		if n > len(expected) || len(batch) != expected[n-1] {
			t.Errorf("unexpected upload #%d with %d samples", n, len(batch))
		}
		policy := idleHTTPPolicy
		if n == 2 {
			policy = strings.TrimSuffix(activeHTTPPolicy, "}") + `,"ping_policy_version":"` + version + `"}`
		}
		return `{"success":true,"policy":` + policy + `}`
	})
	start := time.Now()
	for _, sec := range []int{0, 60, 120, 180} {
		reporter.step(start.Add(time.Duration(sec) * time.Second))
	}
	if reporter.sample != 10*time.Second || reporter.upload != 10*time.Second || !reporter.inline {
		t.Fatal("did not switch to active on the batch ACK")
	}
	reporter.probes.mu.Lock()
	gotVersion := reporter.probes.policyVersion
	reporter.probes.mu.Unlock()
	if gotVersion != version {
		t.Fatal("ACK did not update the probe policy")
	}
	for _, sec := range []int{190, 250, 310, 370} {
		reporter.step(start.Add(time.Duration(sec) * time.Second))
	}
	if gets.Load() != 1 || posts.Load() != 4 || reporter.sample != time.Minute || reporter.upload != 3*time.Minute {
		t.Fatalf("GET=%d POST=%d sample=%s upload=%s", gets.Load(), posts.Load(), reporter.sample, reporter.upload)
	}
}

func TestHTTPInlinePolicyFallbackAndRecovery(t *testing.T) {
	for _, failure := range []struct {
		name, response string
		accepted       bool
	}{
		{"legacy", `{"success":true}`, true},
		{"invalid interval", `{"success":true,"policy":{"type":"policy","report_interval_sec":0}}`, true},
		{"malformed policy", `{"success":true,"policy":{"report_interval_sec":"bad"}}`, true},
		{"wrong type", `{"success":true,"policy":{"type":"pong","report_interval_sec":180}}`, true},
		{"negative ACK", `{"success":false,"policy":` + idleHTTPPolicy + `}`, false},
	} {
		t.Run(failure.name, func(t *testing.T) {
			reporter, gets, posts := httpReporterFixture(t, activeHTTPPolicy, func(n int, batch []Report) string {
				if n == 2 {
					return failure.response
				}
				return fmt.Sprintf(`{"success":true,"policy":%s}`, activeHTTPPolicy)
			})
			start := time.Now()
			reporter.step(start)
			if !reporter.inline || gets.Load() != 1 || posts.Load() != 1 {
				t.Fatal("report_now must send exactly one initial upload")
			}
			reporter.preparer.pendingBasicInfo = &BasicInfo{Name: "synthetic"}
			reporter.step(start.Add(10 * time.Second))
			if reporter.inline || (reporter.preparer.pendingBasicInfo == nil) != failure.accepted {
				t.Fatal("fallback or ACK handling was incorrect")
			}
			// Simulate the next sample after the policy TTL has expired.
			reporter.step(start.Add(30 * time.Second))
			reporter.step(start.Add(60 * time.Second))
			if !reporter.inline || gets.Load() != 2 || posts.Load() != 4 {
				t.Fatalf("fallback/recovery GET=%d POST=%d inline=%v", gets.Load(), posts.Load(), reporter.inline)
			}
		})
	}
}
