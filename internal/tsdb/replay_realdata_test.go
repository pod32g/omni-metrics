package tsdb_test

// Measurement harness, not a regular test: replays a real WAL directory with the
// production retention and reports time, series, samples and heap. It runs only
// when OMNI_REPLAY_DIR names a COPY of a data directory (replay truncates torn
// tails in place). A watchdog aborts the process if the heap passes
// OMNI_REPLAY_MAX_GIB (default 8), so a regression can't exhaust the machine.

import (
	"fmt"
	"os"
	"runtime"
	"strconv"
	"testing"
	"time"

	"github.com/pod32g/omni-metrics/internal/model"
	"github.com/pod32g/omni-metrics/internal/tsdb"
)

func TestReplayRealData(t *testing.T) {
	dir := os.Getenv("OMNI_REPLAY_DIR")
	if dir == "" {
		t.Skip("set OMNI_REPLAY_DIR to a copy of a data directory")
	}
	maxGiB := 8.0
	if v, err := strconv.ParseFloat(os.Getenv("OMNI_REPLAY_MAX_GIB"), 64); err == nil {
		maxGiB = v
	}
	var peak uint64
	done := make(chan struct{})
	go func() {
		tick := time.NewTicker(500 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-tick.C:
				var ms runtime.MemStats
				runtime.ReadMemStats(&ms)
				if ms.HeapAlloc > peak {
					peak = ms.HeapAlloc
				}
				if float64(ms.HeapAlloc) > maxGiB*(1<<30) {
					fmt.Fprintf(os.Stderr, "WATCHDOG: heap %.1f GiB > %.1f GiB, aborting\n", float64(ms.HeapAlloc)/(1<<30), maxGiB)
					os.Exit(3)
				}
			}
		}
	}()

	start := time.Now()
	db, err := tsdb.Open(tsdb.Options{Dir: dir, Retention: 24 * time.Hour, MaxSeries: 1_000_000})
	took := time.Since(start)
	close(done)
	if db == nil {
		t.Fatalf("open: %v", err)
	}
	defer db.Close()
	if err != nil {
		t.Logf("open reported (partial recovery): %v", err)
	}

	m, _ := model.NewMatcher(model.MatchRegexp, model.MetricName, ".+")
	ss := db.Querier().Select(0, 1<<62, *m)
	var series, samples int
	var minT, maxT int64 = 1 << 62, 0
	for ss.Next() {
		s := ss.At().Samples()
		series++
		samples += len(s)
		if len(s) > 0 {
			minT = min(minT, s[0].T)
			maxT = max(maxT, s[len(s)-1].T)
		}
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	openPeak := peak
	t.Logf("open took %s; head series %d (queried %d), samples %d", took.Round(time.Millisecond), db.HeadSeries(), series, samples)
	t.Logf("sample range %s .. %s", time.UnixMilli(minT).UTC().Format(time.RFC3339), time.UnixMilli(maxT).UTC().Format(time.RFC3339))
	t.Logf("peak heap during open %.2f GiB; heap after %.2f GiB; sys %.2f GiB",
		float64(openPeak)/(1<<30), float64(ms.HeapAlloc)/(1<<30), float64(ms.Sys)/(1<<30))

	// Steady state: live heap of a day's head, then one retention tick (the
	// truncate copies every series' kept samples, a transient second copy).
	runtime.GC()
	runtime.ReadMemStats(&ms)
	live := ms.HeapAlloc
	peak = live
	done2 := make(chan struct{})
	go func() {
		tick := time.NewTicker(20 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-done2:
				return
			case <-tick.C:
				var m runtime.MemStats
				runtime.ReadMemStats(&m)
				if m.HeapAlloc > peak {
					peak = m.HeapAlloc
				}
			}
		}
	}()
	db.Truncate(time.Now().Add(-24*time.Hour + time.Minute).UnixMilli())
	close(done2)
	runtime.ReadMemStats(&ms)
	t.Logf("live heap (after GC) %.2f GiB; peak heap during one retention truncate %.2f GiB; sys %.2f GiB",
		float64(live)/(1<<30), float64(peak)/(1<<30), float64(ms.Sys)/(1<<30))
}
