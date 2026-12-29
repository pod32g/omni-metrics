package tsdb

// Verification harness, not a regular test: opens a COPY of a real data
// directory with a 24 h retention, then re-reads the raw WAL files on its own
// and checks that every series the head holds matches the log for the window
// (count, first/last timestamp, XOR of every (t, v) pair), and that a few series
// match sample by sample. Runs only when OMNI_REPLAY_DIR is set.

import (
	"encoding/binary"
	"hash/crc32"
	"math"
	"os"
	"sort"
	"testing"
	"time"
)

type refStats struct {
	n, dupes, ooo int
	minT, maxT    int64
	lastT         int64
	xor           uint64
}

func mix(t int64, v float64) uint64 {
	x := uint64(t)*0x9E3779B97F4A7C15 ^ math.Float64bits(v)
	x ^= x >> 31
	x *= 0xBF58476D1CE4E5B9
	return x ^ x>>29
}

// scanWAL walks every segment's records in order, calling onSeries and
// onSample. It parses the framing itself and stops a segment at a torn tail.
func scanWAL(t *testing.T, dir string, onSeries func(ref uint64), onSample func(s refSample)) {
	t.Helper()
	segs, err := segmentFiles(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, seg := range segs {
		data, err := os.ReadFile(seg)
		if err != nil {
			t.Fatal(err)
		}
		for off := 0; off+5 <= len(data); {
			typ := data[off]
			n := int(binary.BigEndian.Uint32(data[off+1 : off+5]))
			end := off + 5 + n + 4
			if end > len(data) {
				break
			}
			payload := data[off+5 : off+5+n]
			if crc32.ChecksumIEEE(payload) != binary.BigEndian.Uint32(data[off+5+n:end]) {
				t.Fatalf("%s: crc mismatch at %d", seg, off)
			}
			switch typ {
			case recSeries:
				ref, _, err := decodeSeries(payload)
				if err != nil {
					t.Fatal(err)
				}
				onSeries(ref)
			case recSamples:
				ss, err := decodeSamples(payload)
				if err != nil {
					t.Fatal(err)
				}
				for _, s := range ss {
					onSample(s)
				}
			}
			off = end
		}
	}
}

func TestReplayMatchesRawWAL(t *testing.T) {
	dir := os.Getenv("OMNI_REPLAY_DIR")
	if dir == "" {
		t.Skip("set OMNI_REPLAY_DIR to a copy of a data directory")
	}
	now := time.Now()
	const ret = 24 * time.Hour
	cutoff := now.Add(-ret).UnixMilli()

	db, err := Open(Options{Dir: dir, Retention: ret, MaxSeries: 1_000_000, Now: func() time.Time { return now }})
	if db == nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err != nil {
		t.Logf("open reported (partial recovery): %v", err)
	}

	// Pass 1: stats per ref from the raw log, same rules as replay (a sample
	// counts only if its series record came earlier, and t >= cutoff).
	known := map[uint64]bool{}
	stats := map[uint64]*refStats{}
	var seen, skippedOld, unknown int
	scanWAL(t, dir, func(ref uint64) { known[ref] = true }, func(s refSample) {
		seen++
		if !known[s.ref] {
			unknown++
			return
		}
		if s.t < cutoff {
			skippedOld++
			return
		}
		st := stats[s.ref]
		if st == nil {
			st = &refStats{minT: s.t, maxT: s.t, lastT: math.MinInt64}
			stats[s.ref] = st
		}
		switch {
		case s.t == st.lastT:
			st.dupes++
			return
		case s.t < st.lastT:
			st.ooo++
		default:
			st.lastT = s.t
		}
		st.n++
		st.xor ^= mix(s.t, s.v)
		st.minT = min(st.minT, s.t)
		st.maxT = max(st.maxT, s.t)
	})

	// Compare with the head.
	var mismatches, dupes, ooo, total int
	for ref, st := range stats {
		dupes += st.dupes
		ooo += st.ooo
		total += st.n
		ms := db.head.series[ref]
		if ms == nil {
			mismatches++
			if mismatches <= 5 {
				t.Errorf("ref %d: %d samples in the log window, missing from the head", ref, st.n)
			}
			continue
		}
		var x uint64
		for _, s := range ms.samples {
			x ^= mix(s.T, s.V)
		}
		if len(ms.samples) != st.n || x != st.xor || ms.samples[0].T != st.minT || ms.samples[len(ms.samples)-1].T != st.maxT {
			mismatches++
			if mismatches <= 5 {
				t.Errorf("ref %d (%s): head n=%d log n=%d, xor equal=%v", ref, ms.labels, len(ms.samples), st.n, x == st.xor)
			}
		}
	}
	extra := 0
	for ref := range db.head.series {
		if stats[ref] == nil {
			extra++
		}
	}
	t.Logf("log: %d samples read, %d older than the cut-off, %d for unknown refs; window: %d refs, %d samples (%d duplicate ts, %d out of order)",
		seen, skippedOld, unknown, len(stats), total, dupes, ooo)
	t.Logf("head: %d series; %d refs mismatched or missing; %d head series not in the log window", len(db.head.series), mismatches, extra)
	if extra > 0 {
		t.Errorf("%d head series have no samples in the log window", extra)
	}

	// Pass 2: a few series sample by sample — the three busiest and two from
	// the middle of the pack.
	refs := make([]uint64, 0, len(stats))
	for ref := range stats {
		refs = append(refs, ref)
	}
	sort.Slice(refs, func(i, j int) bool { return stats[refs[i]].n > stats[refs[j]].n || (stats[refs[i]].n == stats[refs[j]].n && refs[i] < refs[j]) })
	pick := map[uint64][]refSample{}
	for _, i := range []int{0, 1, 2, len(refs) / 2, len(refs)/2 + 1} {
		if i < len(refs) {
			pick[refs[i]] = nil
		}
	}
	scanWAL(t, dir, func(uint64) {}, func(s refSample) {
		if l, ok := pick[s.ref]; ok && s.t >= cutoff {
			if len(l) > 0 && s.t <= l[len(l)-1].t {
				return // duplicate (no out-of-order samples in these, checked below)
			}
			pick[s.ref] = append(l, s)
		}
	})
	for ref, want := range pick {
		ms := db.head.series[ref]
		ok := ms != nil && len(ms.samples) == len(want)
		for i := 0; ok && i < len(want); i++ {
			ok = ms.samples[i].T == want[i].t && math.Float64bits(ms.samples[i].V) == math.Float64bits(want[i].v)
		}
		name := ""
		if ms != nil {
			name = ms.labels.Get("__name__")
		}
		t.Logf("sample-by-sample %-40s n=%-6d %s .. %s equal=%v", name, len(want),
			time.UnixMilli(want[0].t).UTC().Format("01-02 15:04"), time.UnixMilli(want[len(want)-1].t).UTC().Format("01-02 15:04"), ok)
		if !ok {
			t.Errorf("ref %d differs from the log", ref)
		}
	}
}
