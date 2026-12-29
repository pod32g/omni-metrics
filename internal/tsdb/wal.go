package tsdb

import (
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"math"
	"os"
	"path/filepath"
	"sort"
	"sync"

	"github.com/pod32g/omni-metrics/internal/model"
)

// Record types in the WAL.
const (
	recSeries  byte = 1 // a new series: ref + labels
	recSamples byte = 2 // a batch of samples: ref + t + v, repeated
)

const defaultMaxSegSize = 64 << 20 // 64 MiB per segment before rolling

// refSample is a sample tagged with its series ref, as stored in the WAL and
// staged by an appender.
type refSample struct {
	ref uint64
	t   int64
	v   float64
}

// segStat is what cleanup needs to know about one segment's contents.
type segStat struct {
	maxT   int64  // newest sample timestamp in the segment; math.MinInt64 if it has none
	maxRef uint64 // highest ref among its series records; 0 if it has none
}

func newSegStat() segStat { return segStat{maxT: math.MinInt64} }

func (s *segStat) addSample(t int64) {
	if t > s.maxT {
		s.maxT = t
	}
}

func (s *segStat) addSeries(ref uint64) {
	if ref > s.maxRef {
		s.maxRef = ref
	}
}

// WAL is a segmented, append-only, CRC-checked write-ahead log. Records are
// length-prefixed; a torn trailing record from a crash is tolerated on replay.
type WAL struct {
	mu         sync.Mutex
	dir        string
	cur        *os.File
	curSize    int64
	seq        int
	maxSegSize int64
	// stats holds, per segment number, the newest sample and highest series
	// ref it contains. Only segments whose whole contents are known (replayed
	// in full this run, or written by this process) have an entry; cleanup
	// never deletes a segment without one.
	stats map[int]segStat

	cleanMu sync.Mutex // serialises cleanups (see checkpoint.go)
}

// openWAL opens (or creates) the log directory and the active segment for
// appending. It assumes any torn tail of the last segment has already been
// truncated by a preceding replayWAL. stats is what that replay learned about
// each segment (nil when there was no replay).
func openWAL(dir string, stats map[int]segStat) (*WAL, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("creating wal dir: %w", err)
	}
	// A checkpoint that was being written when the process died is unfinished
	// by definition: the previous checkpoint (or the segments) still hold its
	// contents.
	_ = os.Remove(filepath.Join(dir, checkpointTmpName))
	segs, err := segmentFiles(dir)
	if err != nil {
		return nil, err
	}
	if stats == nil {
		stats = map[int]segStat{}
	}
	w := &WAL{dir: dir, maxSegSize: defaultMaxSegSize, stats: stats}
	if len(segs) > 0 {
		w.seq = segSeq(segs[len(segs)-1])
	}
	if w.seq == checkpointSeq {
		// Only a checkpoint is left (or nothing): never append to it.
		w.seq = checkpointSeq + 1
	}
	if err := w.openSegment(); err != nil {
		return nil, err
	}
	if _, known := w.stats[w.seq]; !known && w.curSize == 0 {
		w.stats[w.seq] = newSegStat() // a new, empty segment is fully known
	}
	return w, nil
}

// openSegment opens the current segment for appending, creating the first
// segment if none exist.
func (w *WAL) openSegment() error {
	if w.seq == 0 {
		w.seq = 1
	}
	path := filepath.Join(w.dir, fmt.Sprintf("%08d.wal", w.seq))
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return fmt.Errorf("opening segment: %w", err)
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	w.cur = f
	w.curSize = info.Size()
	// fsync the directory so the new segment's directory entry is durable — an
	// fsync of the file's contents alone does not guarantee the name is on disk.
	return syncDir(w.dir)
}

// syncDir fsyncs a directory so newly created entries within it survive a crash.
func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	if err := d.Sync(); err != nil {
		// Some platforms/filesystems do not support directory fsync; ignore that
		// specific case rather than failing segment creation.
		return nil
	}
	return nil
}

func (w *WAL) logSeries(ref uint64, l model.Labels) error {
	st := newSegStat()
	st.addSeries(ref)
	return w.writeRecord(recSeries, encodeSeries(ref, l), st)
}

func (w *WAL) logSamples(samples []refSample) error {
	st := newSegStat()
	for _, s := range samples {
		st.addSample(s.t)
	}
	return w.writeRecord(recSamples, encodeSamples(samples), st)
}

// writeRecord appends one record to the active segment. rec describes the
// record's contents and is folded into that segment's stats.
func (w *WAL) writeRecord(typ byte, payload []byte, rec segStat) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.curSize >= w.maxSegSize {
		if err := w.rollLocked(); err != nil {
			return err
		}
	}
	// Credit the segment the record lands in, before writing: a write that
	// fails half way may still have put the record on disk, and a stat that is
	// too new only delays a deletion.
	if st, known := w.stats[w.seq]; known {
		st.addSample(rec.maxT)
		st.addSeries(rec.maxRef)
		w.stats[w.seq] = st
	}
	var hdr [5]byte
	hdr[0] = typ
	binary.BigEndian.PutUint32(hdr[1:], uint32(len(payload)))
	crc := crc32.ChecksumIEEE(payload)
	var crcb [4]byte
	binary.BigEndian.PutUint32(crcb[:], crc)

	if _, err := w.cur.Write(hdr[:]); err != nil {
		return err
	}
	if _, err := w.cur.Write(payload); err != nil {
		return err
	}
	if _, err := w.cur.Write(crcb[:]); err != nil {
		return err
	}
	w.curSize += int64(len(hdr) + len(payload) + len(crcb))
	return nil
}

func (w *WAL) rollLocked() error {
	if err := w.cur.Sync(); err != nil {
		return err
	}
	if err := w.cur.Close(); err != nil {
		return err
	}
	w.seq++
	if err := w.openSegment(); err != nil {
		return err
	}
	if w.curSize == 0 {
		w.stats[w.seq] = newSegStat()
	}
	return nil
}

// sync flushes the active segment to disk. Called by Appender.Commit so a
// committed batch survives a power loss.
func (w *WAL) sync() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.cur.Sync()
}

func (w *WAL) close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.cur == nil {
		return nil
	}
	err := w.cur.Sync()
	if cerr := w.cur.Close(); err == nil {
		err = cerr
	}
	w.cur = nil
	return err
}

// replayWAL reads every segment in order and applies its records to h. Samples
// with a timestamp below minT are skipped (pass math.MinInt64 to keep all);
// series records are always applied. It truncates any torn trailing record
// (clean crash) without error, and stops with an error on a CRC mismatch (real
// corruption) after recovering the records that preceded it.
//
// It returns, for every segment it read to the end, the newest sample and the
// highest series ref in it (counting samples older than minT too). A segment
// after the point replay stopped has no entry.
//
// The checkpoint (00000000.wal, see checkpoint.go) sorts first. It holds only
// series records, so a damaged one loses definitions but no samples: replay
// reports it and goes on with every segment, deleting nothing.
func replayWAL(dir string, h *head, minT int64) (map[int]segStat, error) {
	stats := map[int]segStat{}
	segs, err := segmentFiles(dir)
	if err != nil {
		return stats, err
	}
	var checkpointErr error
	for i, seg := range segs {
		seq := segSeq(seg)
		st := newSegStat()
		isCheckpoint := seq == checkpointSeq
		stopped, err := replaySegment(seg, h, minT, &st, !isCheckpoint)
		if isCheckpoint && (err != nil || stopped) {
			// Written whole and renamed into place, so a short checkpoint is
			// damage too. Leave the file as it is for inspection.
			if err == nil {
				err = fmt.Errorf("wal %s: torn record", filepath.Base(seg))
			}
			checkpointErr = fmt.Errorf("wal checkpoint damaged, series it defined are lost: %w", err)
			continue
		}
		if err != nil {
			// Corruption: quarantine every later segment so a subsequent reopen
			// cannot resurrect data past the point recovery stopped at, keeping
			// recovery deterministic across restarts.
			for _, later := range segs[i+1:] {
				_ = os.Remove(later)
			}
			if checkpointErr != nil {
				err = fmt.Errorf("%v; %w", checkpointErr, err)
			}
			return stats, err
		}
		stats[seq] = st
		if stopped {
			break
		}
	}
	return stats, checkpointErr
}

// replaySegment applies one segment's records and folds them into st. It
// returns stopped=true when it hit a torn tail; err!=nil signals corruption.
// With repair set it truncates the file at the first bad record, so the next
// start finds a clean tail.
func replaySegment(path string, h *head, minT int64, st *segStat, repair bool) (stopped bool, err error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return false, err
	}
	truncate := func(n int) {
		if repair {
			_ = os.Truncate(path, int64(n))
		}
	}
	off := 0
	valid := 0
	for {
		if off == len(data) {
			break // clean end of segment
		}
		if off+5 > len(data) {
			stopped = true // torn header
			break
		}
		typ := data[off]
		n := int(binary.BigEndian.Uint32(data[off+1 : off+5]))
		recEnd := off + 5 + n + 4
		if recEnd > len(data) {
			stopped = true // torn payload/crc
			break
		}
		payload := data[off+5 : off+5+n]
		gotCRC := binary.BigEndian.Uint32(data[off+5+n : recEnd])
		if crc32.ChecksumIEEE(payload) != gotCRC {
			// Real corruption: truncate here and report it.
			truncate(valid)
			return true, fmt.Errorf("wal %s: crc mismatch at offset %d", filepath.Base(path), off)
		}
		if aerr := applyRecord(typ, payload, h, minT, st); aerr != nil {
			truncate(valid)
			return true, fmt.Errorf("wal %s: %w", filepath.Base(path), aerr)
		}
		off = recEnd
		valid = recEnd
	}
	if stopped && valid != len(data) {
		truncate(valid)
	}
	return stopped, nil
}

func applyRecord(typ byte, payload []byte, h *head, minT int64, st *segStat) error {
	switch typ {
	case recSeries:
		ref, l, err := decodeSeries(payload)
		if err != nil {
			return err
		}
		st.addSeries(ref)
		if l.Equal(lastRefLabels) {
			// Written by a checkpoint to carry lastRef past the deletion of
			// the segment that defined it: raise lastRef, add no series.
			h.raiseLastRef(ref)
			return nil
		}
		h.addSeriesWithRef(ref, l)
	case recSamples:
		samples, err := decodeSamples(payload)
		if err != nil {
			return err
		}
		for _, s := range samples {
			st.addSample(s.t) // before the cut-off: cleanup needs the true newest sample
			if s.t < minT {
				continue // older than the retention window
			}
			h.appendSample(s.ref, s.t, s.v)
		}
	default:
		return fmt.Errorf("unknown record type %d", typ)
	}
	return nil
}

// --- segment helpers ---

func segmentFiles(dir string) ([]string, error) {
	segs, err := filepath.Glob(filepath.Join(dir, "*.wal"))
	if err != nil {
		return nil, err
	}
	sort.Slice(segs, func(i, j int) bool { return segSeq(segs[i]) < segSeq(segs[j]) })
	return segs, nil
}

func segSeq(path string) int {
	var n int
	fmt.Sscanf(filepath.Base(path), "%08d.wal", &n)
	return n
}

// --- record encoding ---

func encodeSeries(ref uint64, l model.Labels) []byte {
	buf := make([]byte, 0, 16+len(l)*16)
	buf = appendUvarint(buf, ref)
	buf = appendUvarint(buf, uint64(len(l)))
	for _, lbl := range l {
		buf = appendString(buf, lbl.Name)
		buf = appendString(buf, lbl.Value)
	}
	return buf
}

func decodeSeries(b []byte) (uint64, model.Labels, error) {
	d := decoder{b: b}
	ref := d.uvarint()
	n := int(d.uvarint())
	if d.err != nil || n < 0 || n > len(b) {
		return 0, nil, fmt.Errorf("corrupt series record")
	}
	pairs := make([]string, 0, n*2)
	for i := 0; i < n; i++ {
		name := d.str()
		val := d.str()
		pairs = append(pairs, name, val)
	}
	if d.err != nil {
		return 0, nil, d.err
	}
	return ref, model.FromStrings(pairs...), nil
}

func encodeSamples(samples []refSample) []byte {
	buf := make([]byte, 0, 8+len(samples)*18)
	buf = appendUvarint(buf, uint64(len(samples)))
	for _, s := range samples {
		buf = appendUvarint(buf, s.ref)
		buf = appendVarint(buf, s.t)
		var vb [8]byte
		binary.LittleEndian.PutUint64(vb[:], math.Float64bits(s.v))
		buf = append(buf, vb[:]...)
	}
	return buf
}

func decodeSamples(b []byte) ([]refSample, error) {
	d := decoder{b: b}
	n := int(d.uvarint())
	if d.err != nil || n < 0 {
		return nil, fmt.Errorf("corrupt samples record")
	}
	out := make([]refSample, 0, n)
	for i := 0; i < n; i++ {
		ref := d.uvarint()
		t := d.varint()
		bits := d.fixed64()
		if d.err != nil {
			return nil, d.err
		}
		out = append(out, refSample{ref: ref, t: t, v: math.Float64frombits(bits)})
	}
	return out, nil
}

func appendUvarint(b []byte, v uint64) []byte {
	var tmp [binary.MaxVarintLen64]byte
	n := binary.PutUvarint(tmp[:], v)
	return append(b, tmp[:n]...)
}

func appendVarint(b []byte, v int64) []byte {
	var tmp [binary.MaxVarintLen64]byte
	n := binary.PutVarint(tmp[:], v)
	return append(b, tmp[:n]...)
}

func appendString(b []byte, s string) []byte {
	b = appendUvarint(b, uint64(len(s)))
	return append(b, s...)
}

// decoder is a cursor over a record payload that records the first error.
type decoder struct {
	b   []byte
	i   int
	err error
}

func (d *decoder) uvarint() uint64 {
	if d.err != nil {
		return 0
	}
	v, n := binary.Uvarint(d.b[d.i:])
	if n <= 0 {
		d.err = fmt.Errorf("bad uvarint")
		return 0
	}
	d.i += n
	return v
}

func (d *decoder) varint() int64 {
	if d.err != nil {
		return 0
	}
	v, n := binary.Varint(d.b[d.i:])
	if n <= 0 {
		d.err = fmt.Errorf("bad varint")
		return 0
	}
	d.i += n
	return v
}

func (d *decoder) fixed64() uint64 {
	if d.err != nil {
		return 0
	}
	if d.i+8 > len(d.b) {
		d.err = fmt.Errorf("short fixed64")
		return 0
	}
	v := binary.LittleEndian.Uint64(d.b[d.i : d.i+8])
	d.i += 8
	return v
}

func (d *decoder) str() string {
	n := int(d.uvarint())
	if d.err != nil {
		return ""
	}
	if n < 0 || d.i+n > len(d.b) {
		d.err = fmt.Errorf("short string")
		return ""
	}
	s := string(d.b[d.i : d.i+n])
	d.i += n
	return s
}
