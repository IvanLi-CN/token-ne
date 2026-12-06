package httpapi

import (
	"reflect"
	"testing"

	"github.com/IvanLi-CN/token-ne/server/internal/store"
)

// The handler uses filterCatalogRows for the catalog list; filtering must not
// reorder the embedded dataset rows.
func TestFilterCatalogRowsPreservesDatasetOrder(t *testing.T) {
	rows := []store.SourceModel{
		{SourceModelID: "zeta/model", ModelID: "zeta/model", Vendor: "Zeta"},
		{SourceModelID: "acme/model-b", ModelID: "acme/model-b", Vendor: "Acme"},
		{SourceModelID: "acme/model-a", ModelID: "acme/model-a", Vendor: "Acme"},
	}
	ids := func(rows []store.SourceModel) []string {
		out := make([]string, 0, len(rows))
		for _, row := range rows {
			out = append(out, row.SourceModelID)
		}
		return out
	}

	if got, want := ids(filterCatalogRows(rows, "", "")), []string{"zeta/model", "acme/model-b", "acme/model-a"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("unfiltered order = %v, want %v", got, want)
	}
	if got, want := ids(filterCatalogRows(rows, "model-a", "")), []string{"acme/model-a"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("search result = %v, want %v", got, want)
	}
	if got, want := ids(filterCatalogRows(rows, "", "Acme")), []string{"acme/model-b", "acme/model-a"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("vendor result = %v, want %v", got, want)
	}
	if got := filterCatalogRows(rows, "no-match", ""); len(got) != 0 {
		t.Fatalf("no-match result = %v, want empty", ids(got))
	}
}
