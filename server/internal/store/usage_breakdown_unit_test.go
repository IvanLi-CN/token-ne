package store

import (
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/cost"
)

// A row whose price facts cannot reproduce a total must not return a split. The
// endpoint would otherwise render every component as free while the stored
// total stays unknown, and the drawer's money bar would be empty but present.
func TestBreakdownPartsIsNilWhenTheTotalIsUnknown(t *testing.T) {
	rate := "1"
	zero := int64(0)
	write := int64(500)
	row := RequestDetail{
		InputTokens:      &zero,
		OutputTokens:     &zero,
		TextInputTokens:  &zero,
		TextOutputTokens: &zero,
		// A billed component the revision has no rate for, which is what a
		// dangling price revision and a partially priced profile both produce.
		CacheWriteTokens: &write,
	}
	if parts := breakdownParts(cost.Prices{Input: &rate, Output: &rate}, nil, row); parts != nil {
		t.Fatalf("unpriceable breakdown returned a split: %+v", parts)
	}
}

// The priceable path still returns the split, so the guard above cannot pass by
// returning nil for everything.
func TestBreakdownPartsReturnsTheSplitWhenTheTotalIsKnown(t *testing.T) {
	rate := "1"
	zero := int64(0)
	row := RequestDetail{
		InputTokens:      &zero,
		OutputTokens:     &zero,
		TextInputTokens:  &zero,
		TextOutputTokens: &zero,
	}
	parts := breakdownParts(cost.Prices{Input: &rate, Output: &rate}, nil, row)
	if parts == nil {
		t.Fatal("priceable breakdown returned nil")
	}
}
