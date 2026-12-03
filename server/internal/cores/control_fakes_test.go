package cores

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type fakeRow struct {
	values []any
	err    error
}

func (r fakeRow) Scan(dst ...any) error {
	if r.err != nil {
		return r.err
	}
	if len(dst) != len(r.values) {
		return errors.New("scan field count mismatch")
	}
	for n, v := range r.values {
		d := reflect.ValueOf(dst[n]).Elem()
		if v == nil {
			d.SetZero()
			continue
		}
		x := reflect.ValueOf(v)
		if x.Type().AssignableTo(d.Type()) {
			d.Set(x)
			continue
		}
		raw, e := json.Marshal(v)
		if e != nil {
			return e
		}
		if e = json.Unmarshal(raw, dst[n]); e != nil {
			return e
		}
	}
	return nil
}

type fakeRows struct {
	pgx.Rows
	data  [][]any
	index int
}

func (r *fakeRows) Next() bool            { r.index++; return r.index <= len(r.data) }
func (r *fakeRows) Scan(dst ...any) error { return (fakeRow{values: r.data[r.index-1]}).Scan(dst...) }
func (r *fakeRows) Close()                {}
func (r *fakeRows) Err() error            { return nil }

type fakeDB struct {
	row    func(string, []any) fakeRow
	rows   func(string, []any) [][]any
	exec   func(string, []any) error
	writes []string
	reads  []string
	// featureValue is the raw stored value for feature_states; nil reads as absent.
	featureValue []byte
	// modelRows overrides the model list returned by the combined snapshot query.
	modelRows json.RawMessage
	// args collects every Exec argument tuple so tests can assert on the values
	// a statement persisted, not only on its SQL text.
	args []any
}

func (d *fakeDB) Begin(context.Context) (pgx.Tx, error) { return &fakeTx{db: d}, nil }
func (d *fakeDB) QueryRow(_ context.Context, q string, args ...any) pgx.Row {
	if d.row != nil {
		return d.row(q, args)
	}
	if strings.Contains(q, "select weight,state,deployment_id::text") {
		return fakeRow{values: []any{0, "running", nil}}
	}
	return fakeRow{err: pgx.ErrNoRows}
}
func (d *fakeDB) Query(_ context.Context, q string, args ...any) (pgx.Rows, error) {
	d.reads = append(d.reads, q)
	var data [][]any
	if d.rows != nil {
		data = d.rows(q, args)
	}
	return &fakeRows{data: data}, nil
}
func (d *fakeDB) Exec(_ context.Context, q string, args ...any) (pgconn.CommandTag, error) {
	d.writes = append(d.writes, q)
	d.args = append(d.args, args...)
	if d.exec != nil {
		if e := d.exec(q, args); e != nil {
			return pgconn.CommandTag{}, e
		}
	}
	return pgconn.NewCommandTag("UPDATE 1"), nil
}

type fakeTx struct {
	pgx.Tx
	db *fakeDB
}

func (t *fakeTx) Commit(context.Context) error   { return nil }
func (t *fakeTx) Rollback(context.Context) error { return nil }
func (t *fakeTx) Exec(c context.Context, q string, a ...any) (pgconn.CommandTag, error) {
	return t.db.Exec(c, q, a...)
}
func (t *fakeTx) Query(c context.Context, q string, a ...any) (pgx.Rows, error) {
	return t.db.Query(c, q, a...)
}
func (t *fakeTx) QueryRow(c context.Context, q string, a ...any) pgx.Row {
	return t.db.QueryRow(c, q, a...)
}

type fakeDocker struct {
	starts, stops, removes, pulls, inspects int
	onStart                                 func(string)
	ensureErr, inspectErr, pullErr          error
	inspectFailures                         int
	image                                   Image
	created                                 []ContainerSpec
	containers                              []Container
	ensures                                 int
	dirExists                               bool
	dirErr, removeDirErr, removeErr         error
	removedDirs                             []string
}

func (d *fakeDocker) EnsureStateDir(context.Context, string, string) error {
	d.ensures++
	return d.ensureErr
}
func (d *fakeDocker) RemoveStateDir(_ context.Context, _ string, instance string) error {
	if d.removeDirErr != nil {
		return d.removeDirErr
	}
	d.removedDirs = append(d.removedDirs, instance)
	return nil
}
func (d *fakeDocker) StateDirExists(context.Context, string, string) (bool, error) {
	return d.dirExists, d.dirErr
}
func (d *fakeDocker) Create(_ context.Context, s ContainerSpec) (Container, error) {
	d.created = append(d.created, s)
	return Container{ID: "created"}, nil
}
func (d *fakeDocker) Start(_ context.Context, id string) error {
	d.starts++
	if d.onStart != nil {
		d.onStart(id)
	}
	return nil
}
func (d *fakeDocker) Stop(context.Context, string, time.Duration) error { d.stops++; return nil }
func (d *fakeDocker) Remove(context.Context, string, bool) error        { d.removes++; return d.removeErr }
func (d *fakeDocker) List(context.Context) ([]Container, error)         { return d.containers, nil }
func (d *fakeDocker) Inspect(_ context.Context, id string) (Container, error) {
	d.inspects++
	if d.inspectErr != nil {
		return Container{}, d.inspectErr
	}
	return Container{ID: id, State: "running"}, nil
}
func (d *fakeDocker) InspectImage(context.Context, string) (Image, error) {
	d.inspects++
	if d.inspectErr != nil {
		return Image{}, d.inspectErr
	}
	if d.inspectFailures > 0 {
		d.inspectFailures--
		return Image{}, errors.New("No such image")
	}
	return d.image, nil
}
func (d *fakeDocker) PullImage(context.Context, string) (Image, error) {
	d.pulls++
	if d.pullErr != nil {
		return Image{}, d.pullErr
	}
	return d.image, nil
}

type fakePeer struct {
	status   Status
	pushes   int
	pushErr  error
	meta     map[string]string // core address → version
	statuses map[string]Status // instance ID → status
}

func (p *fakePeer) Meta(_ context.Context, address string) (Meta, error) {
	m := BrokerMeta()
	if version, ok := p.meta[address]; ok {
		m.Version = version
	} else {
		m.Version = p.status.Version
	}
	return m, nil
}
func (p *fakePeer) Live(context.Context, string) bool  { return true }
func (p *fakePeer) Ready(context.Context, string) bool { return true }
func (p *fakePeer) Status(_ context.Context, _ string, id string) (Status, error) {
	s, ok := p.statuses[id]
	if !ok {
		s = p.status
	}
	s.Instance = id
	return s, nil
}
func (p *fakePeer) Push(context.Context, string, string, Snapshot) error {
	p.pushes++
	return p.pushErr
}
func ptr[T any](v T) *T { return &v }
func validStatus() Status {
	now := time.Now().UTC()
	return Status{Instance: uuid.NewString(), Version: "0.1.0", Config: &ConfigStatus{Revision: 1, Hash: Hash([]byte("one")), Schema: 2, Source: "control_plane", Signature: "off", Override: ptr(false)}, ControlledAt: &now, Inflight: ptr(int64(0)), Spool: Spool{Bytes: ptr(int64(0)), Unacked: ptr(int64(0)), AckSeq: ptr(int64(0)), Dropped: ptr(int64(0))}, Draining: ptr(false), StartedAt: now.Add(-time.Hour), Features: append([]string{}, features...)}
}
func instanceValues(i instanceRow) []any {
	return []any{i.ID, i.Version, i.VersionID, i.ContainerID, i.Name, i.Address, i.Weight, i.State, i.Inflight, i.Desired, i.Applied, i.DesiredHash, i.Controlled, i.Heartbeat, i.Status, i.Observed, i.Spool, i.Ack, i.Deployment, i.ZeroSamples, i.DrainStarted, i.SpoolZeroAt, i.CleanupBlockedAt, i.LifecycleError}
}
