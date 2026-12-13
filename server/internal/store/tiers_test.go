package store

import "testing"

func TestNormalizeTierKeepsEnabledCompatibility(t *testing.T) {
	for _, tc := range []struct {
		tier    string
		enabled bool
		want    string
		flag    bool
	}{
		{"", true, TierStandard, true},
		{"", false, TierDisabled, false},
		{TierPrimary, false, TierPrimary, true},
		{TierBlocked, false, TierBlocked, true},
		{TierDisabled, true, TierDisabled, false},
	} {
		got, flag := NormalizeTier(tc.tier, tc.enabled)
		if got != tc.want || flag != tc.flag {
			t.Fatalf("NormalizeTier(%q,%v) = %q,%v; want %q,%v", tc.tier, tc.enabled, got, flag, tc.want, tc.flag)
		}
	}
}

func TestTierRoutability(t *testing.T) {
	if !TierRoutable(TierPrimary) || !TierRoutable(TierStandard) || !TierRoutable(TierLastResort) {
		t.Fatal("routable tiers must be candidates")
	}
	if TierRoutable(TierBlocked) || TierRoutable(TierDisabled) {
		t.Fatal("blocked and disabled must not be candidates")
	}
}

func TestBindingTier(t *testing.T) {
	if got := BindingTier(TierPrimary, nil); got != TierPrimary {
		t.Fatalf("inherited tier = %q, want %q", got, TierPrimary)
	}
	if got := BindingTier(TierPrimary, new(TierDisabled)); got != TierDisabled {
		t.Fatalf("explicit disabled = %q, want %q", got, TierDisabled)
	}
	if got := BindingTier(TierPrimary, new(TierLastResort)); got != TierLastResort {
		t.Fatalf("explicit last_resort = %q, want %q", got, TierLastResort)
	}
}
