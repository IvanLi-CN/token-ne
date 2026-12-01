package cores

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

// The drain observation writes integer and bigint columns in one statement.
// PostgreSQL infers an uncast $3 from both the spool_unacked bigint column and
// the integer literal in `$3>0`, then rejects the statement with 42P08 before
// any row is touched. Running the real constant against the schema catches a
// regression in the explicit casts.
func TestDrainObservationUpdateIntegration(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	repo, err := store.Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer repo.Close()

	// The random id and non-draining condition make this a zero-row update; the
	// statement still has to be parsed with every parameter type resolved.
	if _, err := repo.Pool.Exec(ctx, drainObservationSQL, uuid.NewString(), 0, int64(0), 0, []byte(`{}`), (*time.Time)(nil)); err != nil {
		t.Fatalf("drain observation statement: %v", err)
	}
}
