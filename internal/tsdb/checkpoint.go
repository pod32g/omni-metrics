package tsdb

// Deleting old WAL segments.
//
// A segment can go once every sample in it is older than the retention window,
// but not on its own: the series record that defines a long-lived series sits
// in the segment where the series first appeared, often months back, and replay
// drops samples whose ref it has not seen defined. So before deleting anything,
// cleanup writes a checkpoint: an ordinary segment numbered 0 (00000000.wal)
// holding a series record for every series in the head. It sorts first, so
// replay reads it before any segment. Being plain series records in the usual
// framing, it is also read correctly by builds that predate it.
//
// Order, so that a kill at any point leaves a directory that replays the same
// window:
//
//  1. Note the active segment, then snapshot the head's series and lastRef. A
//     series created after the snapshot is defined in the active segment or a
//     later one, and those are never deleted.
//  2. Pick the doomed segments: every segment before the active one whose
//     newest sample is older than the cut-off. Not only a run from the oldest:
//     one future-dated pushed sample would otherwise pin every later segment.
//     If any segment was not read in full by this process, delete nothing.
//  3. Write the checkpoint to 00000000.wal.tmp and fsync it. A kill here
//     leaves a stray temporary file, which openWAL removes; nothing else
//     changed.
//  4. Rename it over 00000000.wal and fsync the directory. If that fsync
//     fails, stop: the deletions below must never reach the disk before the
//     rename does.
//  5. Unlink the doomed segments, oldest first, and fsync the directory. A
//     kill part way leaves some of them, which is harmless: their series
//     records are idempotent and all their samples are older than the window.

import (
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"os"
	"path/filepath"

	"github.com/pod32g/omni-metrics/internal/model"
)

const (
	checkpointSeq     = 0
	checkpointName    = "00000000.wal"
	checkpointTmpName = "00000000.wal.tmp"
)

// lastRefLabels marks the checkpoint record that carries head.lastRef when the
// series that last raised it is gone from the head and from every segment that
// stays. Replay only raises lastRef from it. An older build adds it as an empty
// series, which Open's truncate removes again. Scraped and pushed series always
// carry job and instance, so no real series has exactly this label set.
var lastRefLabels = model.FromStrings(model.MetricName, "omni_wal_checkpoint_last_ref")

// ErrWALCleanupOff is returned by CleanWAL when this run will not delete
// segments; the error text says why.
var ErrWALCleanupOff = errors.New("wal cleanup is off for this run")

// CleanupResult reports what one cleanup did.
type CleanupResult struct {
	Removed      int   // segments deleted
	RemovedBytes int64 // their size
	Series       int   // series records in the new checkpoint
	Kept         int   // segments left, not counting the checkpoint
}

// cleanupHook lets tests stop a cleanup at a named step: a non-nil error ends
// it there, leaving the files as a crash at that point would.
var cleanupHook func(step string) error

func cleanupStep(step string) error {
	if cleanupHook == nil {
		return nil
	}
	return cleanupHook(step)
}

// CleanWAL deletes the WAL segments whose samples are all older than minT,
// after writing a checkpoint that keeps every series in the head defined. Pass
// the cut-off given to Truncate; it is capped at now minus the retention, so
// nothing inside the window is ever removed. It does nothing for an in-memory
// DB or one without a retention, and returns ErrWALCleanupOff when start-up
// left it unsafe (a replay problem, or a segment it did not read in full).
func (db *DB) CleanWAL(minT int64) (CleanupResult, error) {
	if db.wal == nil || db.retMs <= 0 {
		return CleanupResult{}, nil
	}
	if db.cleanupOff != "" {
		return CleanupResult{}, fmt.Errorf("%w: %s", ErrWALCleanupOff, db.cleanupOff)
	}
	if limit := db.now().UnixMilli() - db.retMs; minT > limit {
		minT = limit
	}
	return db.wal.cleanup(db.head, minT)
}

// unknownSegment returns the first segment on disk that has no stats (not read
// in full by this process), or "".
func (w *WAL) unknownSegment() (string, error) {
	segs, err := segmentFiles(w.dir)
	if err != nil {
		return "", err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, seg := range segs {
		seq := segSeq(seg)
		if seq == checkpointSeq {
			continue
		}
		if _, known := w.stats[seq]; !known {
			return filepath.Base(seg), nil
		}
	}
	return "", nil
}

func (w *WAL) cleanup(h *head, minT int64) (CleanupResult, error) {
	w.cleanMu.Lock()
	defer w.cleanMu.Unlock()
	var res CleanupResult

	// 1. Active segment first, then the head.
	w.mu.Lock()
	activeAtSnapshot := w.seq
	w.mu.Unlock()
	series, lastRef := h.snapshotSeries()

	// 2. The doomed segments, and the highest ref defined in what stays.
	segs, err := segmentFiles(w.dir)
	if err != nil {
		return res, err
	}
	var doomed []string
	var keptMaxRef uint64
	w.mu.Lock()
	for _, seg := range segs {
		seq := segSeq(seg)
		if seq == checkpointSeq {
			continue
		}
		st, known := w.stats[seq]
		if !known {
			w.mu.Unlock()
			return res, fmt.Errorf("%w: %s was not read in full", ErrWALCleanupOff, filepath.Base(seg))
		}
		if seq < activeAtSnapshot && st.maxT < minT {
			doomed = append(doomed, seg)
			continue
		}
		res.Kept++
		if st.maxRef > keptMaxRef {
			keptMaxRef = st.maxRef
		}
	}
	w.mu.Unlock()
	if len(doomed) == 0 {
		return res, nil
	}

	// 3. The checkpoint, under a temporary name.
	var buf []byte
	inSnapshot := false
	for _, s := range series {
		buf = frameRecord(buf, recSeries, encodeSeries(s.ref, s.l))
		if s.ref == lastRef {
			inSnapshot = true
		}
	}
	res.Series = len(series)
	if lastRef > 0 && !inSnapshot && keptMaxRef < lastRef {
		// No record left on disk would bring lastRef back up: carry it.
		buf = frameRecord(buf, recSeries, encodeSeries(lastRef, lastRefLabels))
	}
	tmp := filepath.Join(w.dir, checkpointTmpName)
	if err := writeFileSync(tmp, buf); err != nil {
		_ = os.Remove(tmp)
		return res, fmt.Errorf("writing wal checkpoint: %w", err)
	}
	if err := cleanupStep("checkpoint-synced"); err != nil {
		return res, err
	}

	// 4. Into place, durably, before anything is deleted.
	if err := os.Rename(tmp, filepath.Join(w.dir, checkpointName)); err != nil {
		_ = os.Remove(tmp)
		return res, fmt.Errorf("installing wal checkpoint: %w", err)
	}
	if err := cleanupStep("renamed"); err != nil {
		return res, err
	}
	if err := cleanupSyncDir(w.dir); err != nil {
		return res, fmt.Errorf("syncing wal dir after checkpoint, nothing deleted: %w", err)
	}
	if err := cleanupStep("dir-synced"); err != nil {
		return res, err
	}

	// 5. The doomed segments, oldest first.
	for i, seg := range doomed {
		info, statErr := os.Stat(seg)
		if err := os.Remove(seg); err != nil {
			return res, fmt.Errorf("deleting wal segment: %w", err)
		}
		if statErr == nil {
			res.RemovedBytes += info.Size()
		}
		res.Removed++
		w.mu.Lock()
		delete(w.stats, segSeq(seg))
		w.mu.Unlock()
		if err := cleanupStep(fmt.Sprintf("removed-%d", i+1)); err != nil {
			return res, err
		}
	}
	if err := cleanupSyncDir(w.dir); err != nil {
		return res, fmt.Errorf("syncing wal dir after deleting segments: %w", err)
	}
	return res, nil
}

// frameRecord appends one record in the WAL framing: type, length, payload,
// CRC32 of the payload.
func frameRecord(buf []byte, typ byte, payload []byte) []byte {
	var hdr [5]byte
	hdr[0] = typ
	binary.BigEndian.PutUint32(hdr[1:], uint32(len(payload)))
	buf = append(buf, hdr[:]...)
	buf = append(buf, payload...)
	var crc [4]byte
	binary.BigEndian.PutUint32(crc[:], crc32.ChecksumIEEE(payload))
	return append(buf, crc[:]...)
}

// writeFileSync writes data to path (replacing it) and fsyncs it.
func writeFileSync(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// cleanupSyncDir is syncDirStrict; tests replace it to make it fail.
var cleanupSyncDir = syncDirStrict

// syncDirStrict fsyncs a directory and, unlike syncDir, reports failure:
// cleanup must not delete segments unless the checkpoint's rename is durable.
func syncDirStrict(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
