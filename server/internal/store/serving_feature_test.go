package store

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

type servingFeatureDB struct {
	DB
	row   pgx.Row
	query string
	args  []any
}

func (d *servingFeatureDB) QueryRow(_ context.Context, q string, args ...any) pgx.Row {
	d.query, d.args = q, args
	return d.row
}

// The management gate asks whether the whole serving fleet declares a
// capability; a zero-row fleet is trivially covered, a single legacy core is
// not. Only running cores with positive weight count as serving.
func TestServingCoresDeclare(t *testing.T) {
	for _, tc := range []struct {
		name string
		row  pgx.Row
		want bool
	}{
		{"empty fleet", usageRow{values: []any{true}}, true},
		{"legacy core", usageRow{values: []any{false}}, false},
	} {
		db := &servingFeatureDB{row: tc.row}
		got, err := (&Store{Pool: db}).ServingCoresDeclare(context.Background(), FeatureProtocolConversion)
		if err != nil || got != tc.want {
			t.Fatalf("%s: got=%v err=%v", tc.name, got, err)
		}
		if !strings.Contains(db.query, "state='running'") || !strings.Contains(db.query, "weight>0") {
			t.Fatalf("%s: non-serving cores were included: %s", tc.name, db.query)
		}
		if len(db.args) != 1 || db.args[0] != FeatureProtocolConversion {
			t.Fatalf("%s: feature argument = %v", tc.name, db.args)
		}
	}
}
