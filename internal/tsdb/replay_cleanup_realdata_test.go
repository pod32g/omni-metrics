package tsdb_test

// Measurement harness, not a regular test: opens a COPY of a real data
// directory (OMNI_CLEAN_DIR) with a 24 h retention and the clock pinned to
// OMNI_REPLAY_NOW (RFC 3339), runs one WAL cleanup, and reports what it
// removed and how long it took. Check the result with TestReplayFingerprint.

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/pod32g/omni-metrics/internal/tsdb"
)

func walSize(t *testing.T, dir string) (files int, bytes int64) {
	t.Helper()
	segs, err := filepath.Glob(filepath.Join(dir, "*.wal"))
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range segs {
		info, err := os.Stat(s)
		if err != nil {
			t.Fatal(err)
		}
		bytes += info.Size()
	}
	return len(segs), bytes
}

func TestCleanupRealData(t *testing.T) {
	dir := os.Getenv("OMNI_CLEAN_DIR")
	nowStr := os.Getenv("OMNI_REPLAY_NOW")
	if dir == "" || nowStr == "" {
		t.Skip("set OMNI_CLEAN_DIR (a copy of a data directory) and OMNI_REPLAY_NOW")
	}
	now, err := time.Parse(time.RFC3339, nowStr)
	if err != nil {
		t.Fatal(err)
	}
	const ret = 24 * time.Hour
	files, bytes := walSize(t, dir)
	t.Logf("before: %d .wal files, %.2f GiB", files, float64(bytes)/(1<<30))

	start := time.Now()
	db, err := tsdb.Open(tsdb.Options{Dir: dir, Retention: ret, MaxSeries: 1_000_000, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	opened := time.Since(start)
	start = time.Now()
	res, err := db.CleanWAL(now.Add(-ret).UnixMilli())
	cleaned := time.Since(start)
	if err != nil {
		t.Fatalf("cleanup: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	files, bytes = walSize(t, dir)
	t.Logf("open %s, cleanup %s: removed %d segments (%.2f GiB), checkpoint holds %d series, %d segments kept",
		opened.Round(10*time.Millisecond), cleaned.Round(time.Millisecond), res.Removed, float64(res.RemovedBytes)/(1<<30), res.Series, res.Kept)
	t.Logf("after: %d .wal files (checkpoint included), %.1f MiB", files, float64(bytes)/(1<<20))
}
