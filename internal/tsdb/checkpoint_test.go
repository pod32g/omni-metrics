package tsdb

import (
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/pod32g/omni-metrics/internal/model"
)

const hourMs = int64(time.Hour / time.Millisecond)

// ckT0 is the start of every synthetic history; ckRet its retention.
var ckT0 = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

const ckRet = 10 * time.Hour

type fakeClock struct{ ms atomic.Int64 }

func (c *fakeClock) set(ms int64)   { c.ms.Store(ms) }
func (c *fakeClock) now() time.Time { return time.UnixMilli(c.ms.Load()) }

func at(hour int64) int64 { return ckT0 + hour*hourMs }

func clockAtHour(hour int64) func() time.Time {
	return func() time.Time { return time.UnixMilli(at(hour)) }
}

func metric(name string) model.Labels { return model.FromStrings(model.MetricName, name) }

// key is how dump names a series.
func key(name string) string { return metric(name).String() }

func put(t *testing.T, db *DB, name string, ts int64) {
	t.Helper()
	app := db.Appender()
	if _, err := app.Append(metric(name), ts, float64(ts)); err != nil {
		t.Fatal(err)
	}
	if err := app.Commit(); err != nil {
		t.Fatal(err)
	}
}

// dump returns every sample the DB serves, by label set.
func dump(t *testing.T, db *DB) map[string][]model.Sample {
	t.Helper()
	m, err := model.NewMatcher(model.MatchRegexp, model.MetricName, ".+")
	if err != nil {
		t.Fatal(err)
	}
	out := map[string][]model.Sample{}
	ss := db.Querier().Select(math.MinInt64, math.MaxInt64, *m)
	for ss.Next() {
		out[ss.At().Labels().String()] = ss.At().Samples()
	}
	return out
}

func openAt(t *testing.T, dir string, hour int64, ret time.Duration) *DB {
	t.Helper()
	db, err := Open(Options{Dir: dir, Retention: ret, Now: clockAtHour(hour)})
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	return db
}

// dumpAt opens dir at the given hour, dumps it and closes it.
func dumpAt(t *testing.T, dir string, hour int64) map[string][]model.Sample {
	t.Helper()
	db := openAt(t, dir, hour, ckRet)
	defer db.Close()
	return dump(t, db)
}

func copyDir(t *testing.T, src string) string {
	t.Helper()
	dst := t.TempDir()
	ents, err := os.ReadDir(src)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range ents {
		b, err := os.ReadFile(filepath.Join(src, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dst, e.Name()), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dst
}

func fileNames(t *testing.T, dir string) []string {
	t.Helper()
	ents, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range ents {
		out = append(out, e.Name())
	}
	sort.Strings(out)
	return out
}

// segmentMaxT reads one segment file and returns its newest sample (or
// math.MinInt64) without going through a head.
func segmentMaxT(t *testing.T, path string) int64 {
	t.Helper()
	st := newSegStat()
	if _, err := replaySegment(path, newHead(0, 0), math.MinInt64, &st, false); err != nil {
		t.Fatal(err)
	}
	return st.maxT
}

// history runs hours [from, to] of a small server: every hour it appends the
// series alive at that hour, then truncates the head as the retention loop
// does and, with clean, runs CleanWAL. Segments are tiny so they roll often.
//
//	long:  every hour (defined in the very first segment)
//	dead:  hours 0..4
//	churn: hours 0..2, then again from hour 20 under a new ref
//	late:  from hour 25
func history(t *testing.T, db *DB, clk *fakeClock, from, to int64, clean bool) (cleanups int) {
	t.Helper()
	db.wal.maxSegSize = 128
	for h := from; h <= to; h++ {
		clk.set(at(h))
		put(t, db, "long", at(h))
		if h <= 4 {
			put(t, db, "dead", at(h))
		}
		if h <= 2 || h >= 20 {
			put(t, db, "churn", at(h))
		}
		if h >= 25 {
			put(t, db, "late", at(h))
		}
		minT := at(h) - ckRet.Milliseconds()
		db.Truncate(minT)
		if clean {
			res, err := db.CleanWAL(minT)
			if err != nil {
				t.Fatalf("hour %d: cleanup: %v", h, err)
			}
			if res.Removed > 0 {
				cleanups++
			}
		}
	}
	return cleanups
}

// baseDir writes hours 0..30 without cleanup and returns the directory.
func baseDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	clk := &fakeClock{}
	clk.set(at(0))
	db, err := Open(Options{Dir: dir, Retention: ckRet, Now: clk.now})
	if err != nil {
		t.Fatal(err)
	}
	history(t, db, clk, 0, 30, false)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	return dir
}

func cleanAt(t *testing.T, dir string, hour int64) CleanupResult {
	t.Helper()
	db := openAt(t, dir, hour, ckRet)
	defer db.Close()
	res, err := db.CleanWAL(at(hour) - ckRet.Milliseconds())
	if err != nil {
		t.Fatalf("cleanup: %v", err)
	}
	return res
}

func TestCleanupRestoresSameWindow(t *testing.T) {
	base := baseDir(t)
	want := dumpAt(t, base, 30)
	if len(want[key("long")]) != 11 || len(want[key("churn")]) != 11 || len(want[key("late")]) != 6 {
		t.Fatalf("history is not what the test expects: %v", want)
	}
	if _, ok := want[key("dead")]; ok {
		t.Fatal("dead series should be outside the window")
	}

	dir := copyDir(t, base)
	res := cleanAt(t, dir, 30)
	if res.Removed == 0 || res.Series == 0 || res.Kept == 0 {
		t.Fatalf("cleanup did nothing useful: %+v", res)
	}
	if _, err := os.Stat(filepath.Join(dir, checkpointName)); err != nil {
		t.Fatalf("no checkpoint: %v", err)
	}
	if got := dumpAt(t, dir, 30); !reflect.DeepEqual(got, want) {
		t.Fatalf("window changed by cleanup:\n got %v\nwant %v", got, want)
	}

	// Every removed segment was old, and every kept one but the active holds
	// a sample inside the window.
	cutoff := at(30) - ckRet.Milliseconds()
	left := map[string]bool{}
	for _, n := range fileNames(t, dir) {
		left[n] = true
	}
	segs, _ := segmentFiles(base)
	removed := 0
	for _, seg := range segs {
		name := filepath.Base(seg)
		maxT := segmentMaxT(t, seg)
		if !left[name] {
			removed++
			if maxT >= cutoff {
				t.Errorf("%s was removed but holds a sample inside the window", name)
			}
		}
	}
	if removed != res.Removed {
		t.Errorf("removed %d files, result says %d", removed, res.Removed)
	}
	for _, seg := range segs[:len(segs)-1] {
		if left[filepath.Base(seg)] && segmentMaxT(t, seg) < cutoff {
			t.Errorf("%s was kept but holds only old samples", filepath.Base(seg))
		}
	}
}

// Running cleanup every hour while the server writes (several checkpoint
// generations) must restore exactly what a twin without cleanup restores,
// hand out the same next ref, and never attach a sample to the wrong series
// even when the retention is later raised.
func TestCleanupOnlineMatchesTwinWithoutCleanup(t *testing.T) {
	run := func(clean bool) (string, int) {
		dir := t.TempDir()
		clk := &fakeClock{}
		clk.set(at(0))
		db, err := Open(Options{Dir: dir, Retention: ckRet, Now: clk.now})
		if err != nil {
			t.Fatal(err)
		}
		n := history(t, db, clk, 0, 30, clean)
		// Restart in the middle of the run, as a deploy would.
		db.Close()
		db, err = Open(Options{Dir: dir, Retention: ckRet, Now: clk.now})
		if err != nil {
			t.Fatal(err)
		}
		n += history(t, db, clk, 31, 45, clean)
		db.Close()
		return dir, n
	}
	a, cleanups := run(true)
	b, _ := run(false)
	if cleanups < 2 {
		t.Fatalf("want several checkpoint generations, got %d cleanups", cleanups)
	}
	if na, nb := len(fileNames(t, a)), len(fileNames(t, b)); na >= nb {
		t.Fatalf("cleanup kept %d files, twin has %d", na, nb)
	}

	dbA, dbB := openAt(t, a, 45, ckRet), openAt(t, b, 45, ckRet)
	if got, want := dump(t, dbA), dump(t, dbB); !reflect.DeepEqual(got, want) {
		t.Fatalf("restored window differs:\n got %v\nwant %v", got, want)
	}
	if dbA.head.lastRef != dbB.head.lastRef {
		t.Fatalf("lastRef %d after cleanup, %d without", dbA.head.lastRef, dbB.head.lastRef)
	}
	put(t, dbA, "after", at(45))
	put(t, dbB, "after", at(45))
	dbA.Close()
	dbB.Close()

	// Raise the retention far past the deleted data: A may now serve less than
	// B, but every sample it serves must be one B serves under the same labels.
	gotA := func() map[string][]model.Sample {
		db := openAt(t, a, 45, 1000*time.Hour)
		defer db.Close()
		return dump(t, db)
	}()
	gotB := func() map[string][]model.Sample {
		db := openAt(t, b, 45, 1000*time.Hour)
		defer db.Close()
		return dump(t, db)
	}()
	for name, samples := range gotA {
		have := map[model.Sample]bool{}
		for _, s := range gotB[name] {
			have[s] = true
		}
		for _, s := range samples {
			if !have[s] {
				t.Errorf("%s serves %v, which the twin does not", name, s)
			}
		}
	}
}

// The series that last raised lastRef dies and the segment defining it is
// deleted: refs must still never be handed out twice.
func TestCleanupKeepsLastRef(t *testing.T) {
	dir := t.TempDir()
	clk := &fakeClock{}
	clk.set(at(0))
	db, err := Open(Options{Dir: dir, Retention: ckRet, Now: clk.now})
	if err != nil {
		t.Fatal(err)
	}
	db.wal.maxSegSize = 128
	var lastRef uint64
	for h := int64(0); h <= 30; h++ {
		clk.set(at(h))
		put(t, db, "keep", at(h))
		if h == 1 {
			put(t, db, "brief", at(h))
			lastRef = db.head.lastRef
		}
		db.Truncate(at(h) - ckRet.Milliseconds())
		if _, err := db.CleanWAL(at(h) - ckRet.Milliseconds()); err != nil {
			t.Fatal(err)
		}
	}
	db.Close()

	db = openAt(t, dir, 30, ckRet)
	if db.head.lastRef != lastRef {
		t.Fatalf("lastRef %d after cleanup, want %d", db.head.lastRef, lastRef)
	}
	if _, ok := dump(t, db)[lastRefLabels.String()]; ok {
		t.Fatal("the lastRef marker is served as a series")
	}
	put(t, db, "next", at(30))
	db.Close()
	db = openAt(t, dir, 30, ckRet)
	defer db.Close()
	ref, _, _ := db.head.acquire(metric("next"))
	if ref <= lastRef {
		t.Fatalf("new series got ref %d, at or below the old lastRef %d", ref, lastRef)
	}
}

var errCrash = errors.New("simulated crash")

// Stop a cleanup at every step and check that the directory, reopened, serves
// the same window, and that a later cleanup finishes the job. The second pass
// does the same with a checkpoint already in place.
func TestCleanupCrashAtEachStep(t *testing.T) {
	base := baseDir(t)
	full := copyDir(t, base)
	n := cleanAt(t, full, 30).Removed
	if n < 3 {
		t.Fatalf("want at least 3 doomed segments, got %d", n)
	}

	// A base that already has a checkpoint, plus fifteen more hours.
	base2 := copyDir(t, full)
	{
		clk := &fakeClock{}
		clk.set(at(31))
		db, err := Open(Options{Dir: base2, Retention: ckRet, Now: clk.now})
		if err != nil {
			t.Fatal(err)
		}
		history(t, db, clk, 31, 45, false)
		db.Close()
	}
	full2 := copyDir(t, base2)
	n2 := cleanAt(t, full2, 45).Removed

	for _, tc := range []struct {
		name string
		base string
		hour int64
		n    int
	}{{"first", base, 30, n}, {"second", base2, 45, n2}} {
		want := dumpAt(t, tc.base, tc.hour)
		steps := []string{"checkpoint-synced", "renamed", "dir-synced", "removed-1", "removed-2"}
		if tc.n > 2 {
			steps = append(steps, "removed-"+strconv.Itoa(tc.n-1), "removed-"+strconv.Itoa(tc.n))
		}
		for _, step := range steps {
			t.Run(tc.name+"/"+step, func(t *testing.T) {
				dir := copyDir(t, tc.base)
				db := openAt(t, dir, tc.hour, ckRet)
				cleanupHook = func(s string) error {
					if s == step {
						return errCrash
					}
					return nil
				}
				_, err := db.CleanWAL(at(tc.hour) - ckRet.Milliseconds())
				cleanupHook = nil
				if !errors.Is(err, errCrash) {
					t.Fatalf("cleanup did not reach %s: %v", step, err)
				}
				db.Close()

				if got := dumpAt(t, dir, tc.hour); !reflect.DeepEqual(got, want) {
					t.Fatalf("after a crash at %s:\n got %v\nwant %v", step, got, want)
				}
				for _, name := range fileNames(t, dir) {
					if name == checkpointTmpName {
						t.Fatal("reopen left the temporary checkpoint behind")
					}
				}
				cleanAt(t, dir, tc.hour)
				if got := dumpAt(t, dir, tc.hour); !reflect.DeepEqual(got, want) {
					t.Fatalf("after finishing the cleanup:\n got %v\nwant %v", got, want)
				}
			})
		}
	}
}

// States a crash can leave that the step hooks do not produce on their own.
func TestCleanupStrayTemporaryCheckpoint(t *testing.T) {
	base := baseDir(t)
	want := dumpAt(t, base, 30)
	full := copyDir(t, base)
	cleanAt(t, full, 30)
	ck, err := os.ReadFile(filepath.Join(full, checkpointName))
	if err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string][]byte{
		"garbage":   []byte("not a checkpoint at all"),
		"truncated": ck[:len(ck)/2],
		"empty":     {},
	} {
		t.Run(name, func(t *testing.T) {
			dir := copyDir(t, base)
			if err := os.WriteFile(filepath.Join(dir, checkpointTmpName), content, 0o644); err != nil {
				t.Fatal(err)
			}
			if got := dumpAt(t, dir, 30); !reflect.DeepEqual(got, want) {
				t.Fatalf("got %v\nwant %v", got, want)
			}
			if _, err := os.Stat(filepath.Join(dir, checkpointTmpName)); !os.IsNotExist(err) {
				t.Fatal("temporary checkpoint not removed on open")
			}
		})
	}
}

func TestCleanupNeverDeletesActiveSegment(t *testing.T) {
	dir := baseDir(t)
	segs, _ := segmentFiles(dir)
	last := filepath.Base(segs[len(segs)-1])
	// Server down for days: everything on disk is older than the window.
	res := cleanAt(t, dir, 100)
	if res.Kept != 1 || res.Removed != len(segs)-1 {
		t.Fatalf("want all but the active segment removed, got %+v of %d", res, len(segs))
	}
	if names := fileNames(t, dir); !reflect.DeepEqual(names, []string{checkpointName, last}) {
		t.Fatalf("files left: %v", names)
	}
	db := openAt(t, dir, 100, ckRet)
	put(t, db, "long", at(100))
	db.Close()
	if got := dumpAt(t, dir, 100); len(got) != 1 || len(got[key("long")]) != 1 {
		t.Fatalf("got %v", got)
	}
}

func TestCleanupLeavesOtherFiles(t *testing.T) {
	dir := baseDir(t)
	others := []string{"alerts.db", "alerts.db-shm", "alerts.db-wal", "notes.txt", "00000000.wal.bak"}
	for _, n := range others {
		if err := os.WriteFile(filepath.Join(dir, n), []byte(n), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	cleanAt(t, dir, 30)
	for _, n := range others {
		if b, err := os.ReadFile(filepath.Join(dir, n)); err != nil || string(b) != n {
			t.Errorf("%s was touched: %v", n, err)
		}
	}
}

func TestCleanupNothingWithoutRetentionOrDir(t *testing.T) {
	dir := baseDir(t)
	before := fileNames(t, dir)
	db, err := Open(Options{Dir: dir, Now: clockAtHour(100)})
	if err != nil {
		t.Fatal(err)
	}
	if res, err := db.CleanWAL(at(100)); err != nil || res.Removed != 0 {
		t.Fatalf("no retention: %+v %v", res, err)
	}
	db.Close()
	if after := fileNames(t, dir); !reflect.DeepEqual(after, before) {
		t.Fatalf("files changed: %v -> %v", before, after)
	}
	mem, _ := Open(Options{Retention: ckRet})
	if res, err := mem.CleanWAL(math.MaxInt64); err != nil || res.Removed != 0 {
		t.Fatalf("in-memory: %+v %v", res, err)
	}
}

// A cut-off later than now minus the retention is capped, so a wrong caller
// cannot delete data inside the window.
func TestCleanupCapsCutoff(t *testing.T) {
	base := baseDir(t)
	want := dumpAt(t, base, 30)
	dir := copyDir(t, base)
	db := openAt(t, dir, 30, ckRet)
	if _, err := db.CleanWAL(math.MaxInt64); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if got := dumpAt(t, dir, 30); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v\nwant %v", got, want)
	}
}

func corruptSegment(t *testing.T, path string) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	b[len(b)-1] ^= 0xFF // the last record's CRC
	if err := os.WriteFile(path, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestCleanupOffAfterReplayDamage(t *testing.T) {
	dir := baseDir(t)
	segs, _ := segmentFiles(dir)
	corruptSegment(t, segs[len(segs)/2])
	db, err := Open(Options{Dir: dir, Retention: ckRet, Now: clockAtHour(30)})
	if err == nil {
		t.Fatal("want a replay error")
	}
	before := fileNames(t, dir)
	if _, err := db.CleanWAL(at(20)); !errors.Is(err, ErrWALCleanupOff) {
		t.Fatalf("want ErrWALCleanupOff, got %v", err)
	}
	db.Close()
	if after := fileNames(t, dir); !reflect.DeepEqual(after, before) {
		t.Fatalf("files changed: %v -> %v", before, after)
	}
}

// Replay stops at a torn tail; a torn tail in a middle segment leaves the later
// segments unread, so this run must not delete anything.
func TestCleanupOffWhenReplayStoppedEarly(t *testing.T) {
	dir := baseDir(t)
	segs, _ := segmentFiles(dir)
	mid := segs[len(segs)/2]
	b, _ := os.ReadFile(mid)
	if err := os.WriteFile(mid, b[:len(b)-3], 0o644); err != nil {
		t.Fatal(err)
	}
	db, err := Open(Options{Dir: dir, Retention: ckRet, Now: clockAtHour(30)})
	if err != nil {
		t.Fatalf("a torn tail is not an error: %v", err)
	}
	defer db.Close()
	if _, err := db.CleanWAL(at(20)); !errors.Is(err, ErrWALCleanupOff) {
		t.Fatalf("want ErrWALCleanupOff, got %v", err)
	}
}

// A damaged checkpoint is reported, deletes nothing, and turns cleanup off.
func TestDamagedCheckpointKeepsEverySegment(t *testing.T) {
	dir := baseDir(t)
	cleanAt(t, dir, 30)
	ckPath := filepath.Join(dir, checkpointName)
	corruptSegment(t, ckPath)
	damaged, _ := os.ReadFile(ckPath)
	before := fileNames(t, dir)

	db, err := Open(Options{Dir: dir, Retention: ckRet, Now: clockAtHour(30)})
	if err == nil || !strings.Contains(err.Error(), "checkpoint") {
		t.Fatalf("want a checkpoint error, got %v", err)
	}
	// Series defined after the checkpoint are still there.
	if got := dump(t, db); len(got[key("late")]) != 6 {
		t.Fatalf("late series lost: %v", got)
	}
	if _, err := db.CleanWAL(at(20)); !errors.Is(err, ErrWALCleanupOff) {
		t.Fatalf("want ErrWALCleanupOff, got %v", err)
	}
	db.Close()
	if after := fileNames(t, dir); !reflect.DeepEqual(after, before) {
		t.Fatalf("files changed: %v -> %v", before, after)
	}
	if now, _ := os.ReadFile(ckPath); string(now) != string(damaged) {
		t.Fatal("damaged checkpoint was rewritten or truncated")
	}
}

// Appends from several goroutines while another runs Truncate and CleanWAL in
// a loop, with the clock moving: a restart must restore every committed sample
// inside the window. Run with -race.
func TestCleanupConcurrentWithAppends(t *testing.T) {
	dir := t.TempDir()
	clk := &fakeClock{}
	clk.set(at(0))
	db, err := Open(Options{Dir: dir, Retention: ckRet, Now: clk.now})
	if err != nil {
		t.Fatal(err)
	}
	db.wal.maxSegSize = 512

	type commit struct {
		name string
		t    int64
	}
	var mu sync.Mutex
	committed := map[commit]bool{}
	done := make(chan struct{})
	var cleanups atomic.Int64
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-done:
				return
			default:
			}
			minT := clk.now().UnixMilli() - ckRet.Milliseconds()
			db.Truncate(minT)
			res, err := db.CleanWAL(minT)
			if err != nil {
				t.Errorf("cleanup: %v", err)
				return
			}
			if res.Removed > 0 {
				cleanups.Add(1)
			}
		}
	}()
	const hours = 60
	for h := int64(0); h <= hours; h++ {
		clk.set(at(h))
		var hw sync.WaitGroup
		for w := 0; w < 4; w++ {
			hw.Add(1)
			go func(w int) {
				defer hw.Done()
				for s := 0; s < 5; s++ {
					// Series w/s lives for a stretch that depends on s, so
					// some churn out and come back.
					if (h/int64(s+3))%2 == 1 {
						continue
					}
					name := "s" + strconv.Itoa(w) + "_" + strconv.Itoa(s)
					app := db.Appender()
					if _, err := app.Append(metric(name), at(h), float64(h)); err != nil {
						t.Error(err)
						return
					}
					if err := app.Commit(); err != nil {
						t.Error(err)
						return
					}
					mu.Lock()
					committed[commit{name, at(h)}] = true
					mu.Unlock()
				}
			}(w)
		}
		hw.Wait()
	}
	close(done)
	wg.Wait()
	db.Close()
	if cleanups.Load() == 0 {
		t.Fatal("no cleanup ran")
	}

	got := dumpAt(t, dir, hours)
	cutoff := at(hours) - ckRet.Milliseconds()
	want := map[string][]model.Sample{}
	for k := range committed {
		if k.t >= cutoff {
			want[key(k.name)] = append(want[key(k.name)], model.Sample{T: k.t, V: float64((k.t - ckT0) / hourMs)})
		}
	}
	for _, s := range want {
		sort.Slice(s, func(i, j int) bool { return s[i].T < s[j].T })
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("after %d cleanups:\n got %v\nwant %v", cleanups.Load(), got, want)
	}
}

// Every old segment before the active one goes, not only a run from the
// oldest: a late push of an old sample is deleted with its segment even when
// it sits after a kept one, and a future-dated sample pins only its own
// segment.
func TestCleanupDeletesEveryOldSegment(t *testing.T) {
	dir := t.TempDir()
	clk := &fakeClock{}
	clk.set(at(21))
	db, err := Open(Options{Dir: dir, Retention: ckRet, Now: clk.now})
	if err != nil {
		t.Fatal(err)
	}
	db.wal.maxSegSize = 1    // every record in its own segment
	put(t, db, "a", at(20))  // 1: series a, 2: a@20 (inside the window)
	put(t, db, "b", at(1))   // 3: series b, 4: b@1 (old, pushed late)
	put(t, db, "f", at(900)) // 5: series f, 6: f@900 (future-dated)
	put(t, db, "c", at(1))   // 7: series c, 8: c@1 (old, after the future one)
	put(t, db, "d", at(21))  // 9: series d, 10: d@21 (active)
	db.Close()
	want := dumpAt(t, dir, 25)

	res := cleanAt(t, dir, 25) // cut-off hour 15
	wantLeft := []string{checkpointName, "00000002.wal", "00000006.wal", "00000010.wal"}
	if got := fileNames(t, dir); !reflect.DeepEqual(got, wantLeft) {
		t.Fatalf("files left: %v (%+v)", got, res)
	}
	if got := dumpAt(t, dir, 25); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v\nwant %v", got, want)
	}
}

// If the directory fsync after the rename fails, nothing may be deleted: the
// unlinks could otherwise reach the disk before the checkpoint does.
func TestCleanupDeletesNothingWhenDirSyncFails(t *testing.T) {
	base := baseDir(t)
	dir := copyDir(t, base)
	before := fileNames(t, dir)
	cleanupSyncDir = func(string) error { return errors.New("injected fsync failure") }
	defer func() { cleanupSyncDir = syncDirStrict }()
	db := openAt(t, dir, 30, ckRet)
	res, err := db.CleanWAL(at(20))
	db.Close()
	if err == nil || !strings.Contains(err.Error(), "nothing deleted") || res.Removed != 0 {
		t.Fatalf("want a sync error and no deletion, got %+v, %v", res, err)
	}
	after := fileNames(t, dir)
	for _, name := range before {
		if !slices.Contains(after, name) {
			t.Errorf("%s was deleted", name)
		}
	}
	if got, want := dumpAt(t, dir, 30), dumpAt(t, base, 30); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v\nwant %v", got, want)
	}
}

// TestCleanupKillHelper is not a test. TestCleanupSurvivesSIGKILL (and the
// real-data kill runs) start the test binary on it to get a process that
// replays OMNI_KILL_DIR, runs a cleanup and SIGKILLs itself at step
// OMNI_KILL_AT: no deferred code, no Close, no flush.
func TestCleanupKillHelper(t *testing.T) {
	dir := os.Getenv("OMNI_KILL_DIR")
	if dir == "" {
		t.Skip("helper process for the SIGKILL tests")
	}
	step := os.Getenv("OMNI_KILL_AT")
	nowMs, err := strconv.ParseInt(os.Getenv("OMNI_KILL_NOW_MS"), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	ret, err := time.ParseDuration(os.Getenv("OMNI_KILL_RETENTION"))
	if err != nil {
		t.Fatal(err)
	}
	db, err := Open(Options{Dir: dir, Retention: ret, MaxSeries: 1 << 22, Now: func() time.Time { return time.UnixMilli(nowMs) }})
	if err != nil {
		t.Fatal(err)
	}
	cleanupHook = func(s string) error {
		if s == step {
			_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
			time.Sleep(time.Minute)
		}
		return nil
	}
	_, err = db.CleanWAL(nowMs - ret.Milliseconds())
	fmt.Fprintf(os.Stderr, "cleanup ended without reaching %s: %v\n", step, err)
	os.Exit(3)
}

// runKillHelper runs the helper on dir and checks that it died of SIGKILL.
func runKillHelper(t *testing.T, dir, step string, nowMs int64, ret time.Duration) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestCleanupKillHelper$", "-test.count=1")
	cmd.Env = append(os.Environ(),
		"OMNI_KILL_DIR="+dir,
		"OMNI_KILL_AT="+step,
		"OMNI_KILL_NOW_MS="+strconv.FormatInt(nowMs, 10),
		"OMNI_KILL_RETENTION="+ret.String(),
	)
	out, err := cmd.CombinedOutput()
	var ee *exec.ExitError
	if !errors.As(err, &ee) {
		t.Fatalf("helper was not killed (err %v): %s", err, out)
	}
	ws, ok := ee.Sys().(syscall.WaitStatus)
	if !ok || !ws.Signaled() || ws.Signal() != syscall.SIGKILL {
		t.Fatalf("helper did not die of SIGKILL (%v): %s", err, out)
	}
}

// A real kill -9 of a separate process at each step. SIGKILL keeps what was
// written to the page cache, so this proves the on-disk states are safe; power
// loss additionally relies on the fsync order (checkpoint file, then rename
// plus directory fsync, then unlinks).
func TestCleanupSurvivesSIGKILL(t *testing.T) {
	if testing.Short() {
		t.Skip("starts subprocesses")
	}
	base := baseDir(t)
	want := dumpAt(t, base, 30)
	n := cleanAt(t, copyDir(t, base), 30).Removed
	for _, step := range []string{"checkpoint-synced", "renamed", "dir-synced", "removed-1", "removed-" + strconv.Itoa(n/2), "removed-" + strconv.Itoa(n)} {
		t.Run(step, func(t *testing.T) {
			dir := copyDir(t, base)
			runKillHelper(t, dir, step, at(30), ckRet)
			if got := dumpAt(t, dir, 30); !reflect.DeepEqual(got, want) {
				t.Fatalf("after SIGKILL at %s:\n got %v\nwant %v", step, got, want)
			}
			cleanAt(t, dir, 30)
			if got := dumpAt(t, dir, 30); !reflect.DeepEqual(got, want) {
				t.Fatalf("after finishing the cleanup:\n got %v\nwant %v", got, want)
			}
		})
	}
}
