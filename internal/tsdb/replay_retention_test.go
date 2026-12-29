package tsdb_test

import (
	"reflect"
	"testing"
	"time"

	"github.com/pod32g/omni-metrics/internal/model"
	"github.com/pod32g/omni-metrics/internal/tsdb"
)

// clockAt returns a fixed clock for Options.Now.
func clockAt(ms int64) func() time.Time {
	return func() time.Time { return time.UnixMilli(ms) }
}

func mustOpen(t *testing.T, opts tsdb.Options) *tsdb.DB {
	t.Helper()
	db, err := tsdb.Open(opts)
	if err != nil {
		t.Fatal(err)
	}
	return db
}

func appendCommit(t *testing.T, db *tsdb.DB, l model.Labels, ts ...int64) uint64 {
	t.Helper()
	app := db.Appender()
	var ref uint64
	for _, x := range ts {
		r, err := app.Append(l, x, float64(x))
		if err != nil {
			t.Fatal(err)
		}
		ref = r
	}
	if err := app.Commit(); err != nil {
		t.Fatal(err)
	}
	return ref
}

func selectAll(t *testing.T, db *tsdb.DB) map[string][]model.Sample {
	t.Helper()
	return collect(t, db.Querier().Select(0, 1<<40, mustMatcher(t, model.MatchRegexp, model.MetricName, ".+")))
}

// writeHistory leaves a WAL in dir with a long-lived series, a series whose
// samples are all old, and a series that churned out (truncated away while the
// server ran) and came back under a new ref.
func writeHistory(t *testing.T, dir string) {
	t.Helper()
	db := mustOpen(t, tsdb.Options{Dir: dir})
	appendCommit(t, db, model.FromStrings(model.MetricName, "live"), 1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000)
	appendCommit(t, db, model.FromStrings(model.MetricName, "old_only"), 1000, 2000)
	churn := model.FromStrings(model.MetricName, "churn")
	appendCommit(t, db, churn, 1000, 1500)
	db.Truncate(3000) // drops churn's old ref (and old_only) from the head
	appendCommit(t, db, churn, 8000, 9000)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestReplaySkipsSamplesOlderThanRetention(t *testing.T) {
	dir := t.TempDir()
	writeHistory(t, dir)

	// now=10000, retention 5s -> cut-off 5000.
	db := mustOpen(t, tsdb.Options{Dir: dir, Retention: 5 * time.Second, Now: clockAt(10000)})
	defer db.Close()

	got := selectAll(t, db)
	if s := got[`live{}`]; len(s) != 6 || s[0].T != 5000 || s[5].T != 10000 {
		t.Errorf("live = %v, want 5000..10000", s)
	}
	if s, ok := got[`old_only{}`]; ok {
		t.Errorf("old_only should be gone after the cut-off, got %v", s)
	}
	if s := got[`churn{}`]; len(s) != 2 || s[0].T != 8000 {
		t.Errorf("churn = %v, want its new samples 8000, 9000", s)
	}
	if n := db.HeadSeries(); n != 2 {
		t.Errorf("HeadSeries = %d, want 2 (empty series reclaimed in Open)", n)
	}
}

// Replaying with the cut-off must leave the same head as replaying everything
// and then running the retention truncation, which is what happened before.
func TestReplayCutoffMatchesReplayThenTruncate(t *testing.T) {
	dir := t.TempDir()
	writeHistory(t, dir)

	full := mustOpen(t, tsdb.Options{Dir: dir})
	full.Truncate(5000)
	want, wantSeries := selectAll(t, full), full.HeadSeries()
	if err := full.Close(); err != nil {
		t.Fatal(err)
	}

	cut := mustOpen(t, tsdb.Options{Dir: dir, Retention: 5 * time.Second, Now: clockAt(10000)})
	defer cut.Close()
	if got := selectAll(t, cut); !reflect.DeepEqual(got, want) {
		t.Errorf("cut-off replay = %v\nwant (replay + truncate) %v", got, want)
	}
	if n := cut.HeadSeries(); n != wantSeries {
		t.Errorf("HeadSeries = %d, want %d", n, wantSeries)
	}
}

// After a cut-off replay, new samples for a churned series must land on its
// live ref (one series in queries), and brand-new series must get a ref above
// every ref already in the WAL, so the next replay can't mix them up.
func TestReplayCutoffThenAppend(t *testing.T) {
	dir := t.TempDir()
	db := mustOpen(t, tsdb.Options{Dir: dir})
	churn := model.FromStrings(model.MetricName, "churn")
	oldRef := appendCommit(t, db, churn, 1000)
	db.Truncate(3000)
	newRef := appendCommit(t, db, churn, 8000)
	if newRef == oldRef {
		t.Fatalf("churned series should have a new ref, both are %d", oldRef)
	}
	db.Close()

	db = mustOpen(t, tsdb.Options{Dir: dir, Retention: 5 * time.Second, Now: clockAt(10000)})
	if r := appendCommit(t, db, churn, 10000); r != newRef {
		t.Errorf("append to churn went to ref %d, want the live ref %d", r, newRef)
	}
	if r := appendCommit(t, db, model.FromStrings(model.MetricName, "fresh"), 10000); r <= newRef {
		t.Errorf("new series got ref %d, want > %d (no reuse)", r, newRef)
	}
	if s := selectAll(t, db)[`churn{}`]; len(s) != 2 {
		t.Errorf("churn = %v, want 8000 and 10000 on one series", s)
	}
	db.Close()

	// And the next replay (all samples in the window) agrees.
	db = mustOpen(t, tsdb.Options{Dir: dir, Retention: 5 * time.Second, Now: clockAt(10000)})
	defer db.Close()
	got := selectAll(t, db)
	if len(got) != 2 || len(got[`churn{}`]) != 2 || len(got[`fresh{}`]) != 1 {
		t.Errorf("after second replay = %v, want churn x2 and fresh x1", got)
	}
}

// Without a retention window nothing is skipped (the old behaviour).
func TestReplayWithoutRetentionKeepsEverything(t *testing.T) {
	dir := t.TempDir()
	writeHistory(t, dir)
	db := mustOpen(t, tsdb.Options{Dir: dir, Now: clockAt(1 << 40)})
	defer db.Close()
	got := selectAll(t, db)
	if len(got[`live{}`]) != 10 || len(got[`old_only{}`]) != 2 {
		t.Errorf("no-retention replay = %v, want every sample", got)
	}
}
