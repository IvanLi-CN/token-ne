package live

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"time"
)

type ringFrame struct {
	seq     uint64
	typ     string
	payload json.RawMessage
	code    string
	message string
	at      time.Time
}

type topicState struct {
	key   string
	spec  spec
	seq   uint64
	built bool

	lastBuilt time.Time
	payload   json.RawMessage
	errCode   string
	errMsg    string

	ring      []ringFrame
	ringBytes int
	subs      int
	skipped   uint64
}

func (t *topicState) append(f ringFrame, now time.Time, o Options) {
	t.ring = append(t.ring, f)
	t.ringBytes += len(f.payload) + len(f.code) + len(f.message) + 64
	oldest := now.Add(-o.RingAge)
	for len(t.ring) > 1 && (len(t.ring) > o.RingFrames || t.ringBytes > o.RingBytes || t.ring[0].at.Before(oldest)) {
		freed := len(t.ring[0].payload) + len(t.ring[0].code) + len(t.ring[0].message) + 64
		t.ringBytes -= freed
		if t.ringBytes < 0 {
			t.ringBytes = 0
		}
		t.ring = t.ring[1:]
	}
}

// covers reports whether the ring can replay everything after resume. A cursor
// outside the ring — expired, ahead of the server after a restart, or trimmed
// by the byte budget — falls back to a full snapshot.
func (t *topicState) covers(resume uint64, now time.Time, age time.Duration) bool {
	if resume == t.seq {
		return true
	}
	if resume > t.seq || len(t.ring) == 0 {
		return false
	}
	if t.ring[0].seq > resume+1 || t.ring[len(t.ring)-1].seq < resume+1 {
		return false
	}
	for _, f := range t.ring {
		if f.seq > resume {
			// Retention is a wall-clock window, not just an append-time trim:
			// a ring that received nothing recently has still expired.
			return !f.at.Before(now.Add(-age))
		}
	}
	return false
}

type cursorValue struct {
	Key string `json:"k"`
	Seq uint64 `json:"s"`
}

func encodeCursor(key string, seq uint64) string {
	b, _ := json.Marshal(cursorValue{Key: key, Seq: seq})
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeCursor(s string) (*cursorValue, error) {
	if s == "" {
		return nil, nil
	}
	if len(s) > 512 {
		return nil, errors.New("cursor too long")
	}
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, err
	}
	var c cursorValue
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, err
	}
	if c.Key == "" {
		return nil, errors.New("cursor has no topic")
	}
	return &c, nil
}
