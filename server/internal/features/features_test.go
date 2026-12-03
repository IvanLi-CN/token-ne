package features

import (
	"encoding/json"
	"testing"
	"time"
)

func TestValidateTypedControls(t *testing.T) {
	toggle, _ := Lookup(PriceSync)
	if _, err := Validate(toggle, json.RawMessage(`true`)); err != nil {
		t.Fatalf("toggle rejected: %v", err)
	}
	if _, err := Validate(toggle, json.RawMessage(`"yes"`)); err == nil {
		t.Fatal("toggle accepted a string")
	}
	if _, err := Validate(toggle, json.RawMessage(`null`)); err == nil {
		t.Fatal("toggle accepted null")
	}

	min, max := 1.0, 10.0
	selectDef := Definition{Control: Control{Type: Select, Options: []string{"a", "b"}}}
	if _, err := Validate(selectDef, json.RawMessage(`"b"`)); err != nil {
		t.Fatalf("select rejected: %v", err)
	}
	if _, err := Validate(selectDef, json.RawMessage(`"c"`)); err == nil {
		t.Fatal("select accepted an unknown option")
	}

	numberDef := Definition{Control: Control{Type: Number, Min: &min, Max: &max}}
	if _, err := Validate(numberDef, json.RawMessage(`5`)); err != nil {
		t.Fatalf("number rejected: %v", err)
	}
	if _, err := Validate(numberDef, json.RawMessage(`11`)); err == nil {
		t.Fatal("number accepted an out-of-range value")
	}
}

func TestExpiredExperimentalFeature(t *testing.T) {
	definition := Definition{Lifecycle: Experimental, RemoveAfter: "2027-06-30"}
	if Expired(definition, time.Date(2027, 6, 30, 23, 59, 0, 0, time.UTC)) {
		t.Fatal("feature expired on its deadline")
	}
	if !Expired(definition, time.Date(2027, 7, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatal("feature did not expire after its deadline")
	}
	definition.Lifecycle = Standard
	if Expired(definition, time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatal("standard feature expired")
	}
}

func TestExperimentalFeaturesAreNotExpired(t *testing.T) {
	now := time.Now()
	for _, definition := range All() {
		if definition.Lifecycle != Experimental {
			continue
		}
		if definition.Owner == "" || definition.ExitCriteria == "" || definition.RemoveAfter == "" {
			t.Errorf("%s is experimental without an owner, exit criteria, or removal deadline", definition.Key)
			continue
		}
		if Expired(definition, now) {
			t.Errorf("%s is past its removal deadline %s", definition.Key, definition.RemoveAfter)
		}
	}
}
