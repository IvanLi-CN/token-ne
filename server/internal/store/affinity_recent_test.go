package store

import (
	"reflect"
	"testing"
)

func TestPrependRecentMovesToFrontAndBounds(t *testing.T) {
	got := prependRecent([]string{"b", "c", "d"}, "a")
	want := []string{"a", "b", "c", "d"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("prepend = %v, want %v", got, want)
	}
	got = prependRecent([]string{"a", "b", "c", "d"}, "a")
	if !reflect.DeepEqual(got, []string{"a", "b", "c", "d"}) {
		t.Fatalf("dedupe = %v", got)
	}
	got = prependRecent([]string{"a", "b", "c", "d"}, "e")
	if !reflect.DeepEqual(got, []string{"e", "a", "b", "c"}) {
		t.Fatalf("bound = %v", got)
	}
}
