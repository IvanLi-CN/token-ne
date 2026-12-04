package businesstime

import (
	"context"
	"errors"
	"testing"
)

type stored struct {
	name  string
	found bool
	err   error
}

func (s stored) BusinessTimezone(context.Context) (string, bool, error) {
	return s.name, s.found, s.err
}

func TestResolvePrecedence(t *testing.T) {
	ctx := context.Background()
	projection, err := Resolve(ctx, stored{}, "Europe/Berlin", true)
	if err != nil || projection.Name != "Europe/Berlin" || projection.Origin != OriginEnvironment {
		t.Fatalf("environment: %+v %v", projection, err)
	}
	projection, err = Resolve(ctx, stored{name: "Asia/Shanghai", found: true}, "Europe/Berlin", true)
	if err != nil || projection.Name != "Asia/Shanghai" || projection.Origin != OriginDatabase {
		t.Fatalf("database: %+v %v", projection, err)
	}
	projection, err = Resolve(ctx, stored{}, "", false)
	if err != nil || projection.Name != "UTC" || projection.Origin != OriginDefault {
		t.Fatalf("default: %+v %v", projection, err)
	}
}

func TestResolveInvalidStoredZone(t *testing.T) {
	_, err := Resolve(context.Background(), stored{name: "Mars/Olympus", found: true}, "UTC", true)
	if !errors.Is(err, ErrInvalidStored) {
		t.Fatalf("err = %v, want ErrInvalidStored", err)
	}
}
