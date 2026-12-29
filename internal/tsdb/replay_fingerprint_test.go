package tsdb_test

// Verification harness, not a regular test: opens a COPY of a real data
// directory with a 24 h retention and the clock pinned to OMNI_REPLAY_NOW
// (RFC 3339), reports start-up time and memory, and fingerprints every series
// it restores (label set, sample count, first and last timestamp, XOR of every
// (t, v) pair). With OMNI_FP_OUT it writes the fingerprints there; with
// OMNI_FP_WANT it fails unless they match that file exactly. It uses only the
// package's public API, so the same file also runs against older builds.

import (
	"bufio"
	"fmt"
	"math"
	"os"
	"runtime"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/pod32g/omni-metrics/internal/model"
	"github.com/pod32g/omni-metrics/internal/tsdb"
)

func fpMix(t int64, v float64) uint64 {
	x := uint64(t)*0x9E3779B97F4A7C15 ^ math.Float64bits(v)
	x ^= x >> 31
	x *= 0xBF58476D1CE4E5B9
	return x ^ x>>29
}

func TestReplayFingerprint(t *testing.T) {
	dir := os.Getenv("OMNI_REPLAY_DIR")
	nowStr := os.Getenv("OMNI_REPLAY_NOW")
	if dir == "" || nowStr == "" {
		t.Skip("set OMNI_REPLAY_DIR (a copy of a data directory) and OMNI_REPLAY_NOW")
	}
	now, err := time.Parse(time.RFC3339, nowStr)
	if err != nil {
		t.Fatal(err)
	}

	var peak uint64
	done := make(chan struct{})
	go func() {
		tick := time.NewTicker(20 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-tick.C:
				var ms runtime.MemStats
				runtime.ReadMemStats(&ms)
				peak = max(peak, ms.HeapAlloc)
				if ms.HeapAlloc > 8<<30 {
					fmt.Fprintln(os.Stderr, "WATCHDOG: heap over 8 GiB, aborting")
					os.Exit(3)
				}
			}
		}
	}()
	start := time.Now()
	db, err := tsdb.Open(tsdb.Options{Dir: dir, Retention: 24 * time.Hour, MaxSeries: 1_000_000, Now: func() time.Time { return now }})
	took := time.Since(start)
	close(done)
	if db == nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()
	if err != nil {
		t.Errorf("open reported a problem: %v", err)
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	peak = max(peak, ms.HeapAlloc)
	var ru syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	maxRSS := float64(ru.Maxrss) // bytes on macOS
	if runtime.GOOS == "linux" {
		maxRSS *= 1024
	}
	t.Logf("start-up: open took %s, peak heap %.0f MiB, max RSS so far %.0f MiB", took.Round(10*time.Millisecond), float64(peak)/(1<<20), maxRSS/(1<<20))

	m, _ := model.NewMatcher(model.MatchRegexp, model.MetricName, ".+")
	ss := db.Querier().Select(math.MinInt64, math.MaxInt64, *m)
	var lines []string
	var samples int
	var minT, maxT int64 = math.MaxInt64, math.MinInt64
	for ss.Next() {
		s := ss.At().Samples()
		var x uint64
		for _, p := range s {
			x ^= fpMix(p.T, p.V)
		}
		samples += len(s)
		minT, maxT = min(minT, s[0].T), max(maxT, s[len(s)-1].T)
		lines = append(lines, fmt.Sprintf("%s\t%d\t%d\t%d\t%016x", ss.At().Labels().String(), len(s), s[0].T, s[len(s)-1].T, x))
	}
	sort.Strings(lines)
	t.Logf("restored: %d series, %d samples, %s .. %s", len(lines), samples,
		time.UnixMilli(minT).UTC().Format("01-02 15:04:05"), time.UnixMilli(maxT).UTC().Format("01-02 15:04:05"))

	if out := os.Getenv("OMNI_FP_OUT"); out != "" {
		if err := os.WriteFile(out, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if wantPath := os.Getenv("OMNI_FP_WANT"); wantPath != "" {
		f, err := os.Open(wantPath)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		want := map[string]bool{}
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		for sc.Scan() {
			want[sc.Text()] = true
		}
		got := map[string]bool{}
		for _, l := range lines {
			got[l] = true
		}
		var missing, extra int
		for l := range want {
			if !got[l] {
				missing++
			}
		}
		for l := range got {
			if !want[l] {
				extra++
			}
		}
		t.Logf("compared with %s: %d series expected, %d restored, %d missing or different, %d unexpected", wantPath, len(want), len(got), missing, extra)
		if missing != 0 || extra != 0 {
			t.Errorf("restored series differ from the reference")
		}
	}
}
