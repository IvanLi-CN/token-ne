package store

// Upstream tier values. The order is the automatic candidate order.
const (
	TierPrimary    = "primary"
	TierStandard   = "standard"
	TierLastResort = "last_resort"
	TierBlocked    = "blocked"
	TierDisabled   = "disabled"
)

// NormalizeTier keeps the management API compatible with the old `enabled`
// boolean. A missing tier derives from enabled; the returned bool is the
// management/catalog flag (blocked keeps syncing, disabled stops).
func NormalizeTier(tier string, enabled bool) (string, bool) {
	if tier == "" {
		if enabled {
			return TierStandard, true
		}
		return TierDisabled, false
	}
	return tier, tier != TierDisabled
}

func ValidTier(tier string) bool {
	switch tier {
	case TierPrimary, TierStandard, TierLastResort, TierBlocked, TierDisabled:
		return true
	default:
		return false
	}
}

// BindingTier resolves a binding's effective tier: an explicit override wins,
// otherwise the upstream's default applies.
func BindingTier(upstreamTier string, override *string) string {
	if override != nil {
		return *override
	}
	return upstreamTier
}

// TierRoutable reports whether the tier can produce a core candidate. This is
// the snapshot's `enabled` value, which differs from the management flag for
// blocked upstreams.
func TierRoutable(tier string) bool {
	switch tier {
	case TierPrimary, TierStandard, TierLastResort:
		return true
	default:
		return false
	}
}
