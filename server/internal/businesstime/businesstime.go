// Package businesstime resolves the deployment-wide business timezone. It is
// the zone that cuts KPI days and anchors cron wall-clock times; it is distinct
// from the process timezone, which only affects logs and third-party code.
package businesstime

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// Key is the system_state row that stores the administrator's choice.
const Key = "business_timezone"

// Origin names the layer that supplied the effective value.
const (
	OriginDatabase    = "database"
	OriginEnvironment = "environment"
	OriginDefault     = "default"
)

// ErrInvalidStored marks a persisted value that this build cannot load, for
// example a zone removed from tzdata or a manual database edit.
var ErrInvalidStored = errors.New("stored business timezone is invalid")

// Projection is one resolved view of the business timezone.
type Projection struct {
	Name     string
	Origin   string
	Location *time.Location
}

// Stored reads the persisted override. found is false when no row exists, so
// the caller applies the environment value instead.
type Stored interface {
	BusinessTimezone(context.Context) (name string, found bool, err error)
}

// Normalize accepts an IANA zone name and returns it trimmed. An empty name is
// UTC. File-backed and process-local forms are rejected: a business zone must
// be a portable region identifier.
func Normalize(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "UTC", nil
	}
	if strings.HasPrefix(name, ":") || name == "Local" {
		return "", errors.New("timezone must be an IANA region name")
	}
	if _, err := time.LoadLocation(name); err != nil {
		return "", fmt.Errorf("unknown timezone %q", name)
	}
	return name, nil
}

// Resolve applies the documented precedence: database, then the TZ
// environment value, then UTC.
func Resolve(ctx context.Context, stored Stored, envName string, envSet bool) (Projection, error) {
	name, origin := "UTC", OriginDefault
	if envSet {
		name, origin = envName, OriginEnvironment
	}
	value, found, err := stored.BusinessTimezone(ctx)
	if err != nil {
		return Projection{}, err
	}
	if found {
		name, origin = value, OriginDatabase
		normalized, normalizeErr := Normalize(name)
		if normalizeErr != nil {
			return Projection{}, fmt.Errorf("%w: %v", ErrInvalidStored, normalizeErr)
		}
		name = normalized
	} else {
		name, err = Normalize(name)
		if err != nil {
			return Projection{}, err
		}
	}
	location, err := time.LoadLocation(name)
	if err != nil {
		return Projection{}, err
	}
	return Projection{Name: name, Origin: origin, Location: location}, nil
}
