package cores

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func imageModelRows() json.RawMessage {
	return json.RawMessage(`[
		{"model_id":"gpt-4o","enabled":true,"kind":"chat","billing":{"input_usd_per_mtok":1,"cached_input_usd_per_mtok":null,"output_usd_per_mtok":2}},
		{"model_id":"gpt-image-1","enabled":true,"kind":"image","billing":{"input_usd_per_mtok":null,"cached_input_usd_per_mtok":null,"output_usd_per_mtok":null}}
	]`)
}

// The image flag is the one snapshot capability that is not implied by content,
// so the probe reads features.images itself.
func TestSnapshotFeaturesRequiresImages(t *testing.T) {
	for _, tc := range []struct {
		name string
		body []byte
		want bool
	}{
		{"disabled requires nothing", []byte(`{"features":{"images":false}}`), false},
		{"absent requires nothing", []byte(`{"features":{}}`), false},
		{"enabled requires the capability", []byte(`{"features":{"images":true}}`), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			required, err := SnapshotFeatures(tc.body)
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, f := range required {
				found = found || f == FeatureImages
			}
			if found != tc.want {
				t.Fatalf("required = %v, want images=%v", required, tc.want)
			}
		})
	}

	// A core that never declared the capability is refused the moment the body
	// activates it, which is what keeps it out of image traffic.
	declaring := append(append([]string{}, coreFeaturesOnly...), FeatureImages)
	on := []byte(`{"features":{"images":true}}`)
	if err := RequireSnapshotFeatures(coreFeaturesOnly, on); !errors.Is(err, ErrFeature) || !strings.Contains(err.Error(), FeatureImages) {
		t.Fatalf("non-declaring core accepted image traffic: %v", err)
	}
	if err := RequireSnapshotFeatures(declaring, on); err != nil {
		t.Fatalf("declaring core refused: %v", err)
	}
	// Snapshots built before the capability existed carry no flag and stay valid.
	if err := RequireSnapshotFeatures(coreFeaturesOnly, []byte(`{"features":{"chat_completions":true}}`)); err != nil {
		t.Fatalf("existing snapshot rejected: %v", err)
	}
	if err := ValidateSnapshot([]byte(`{"config_schema_version":2,"features":{"chat_completions":true}}`)); err != nil {
		t.Fatalf("existing snapshot failed validation: %v", err)
	}
}

// The deployment switch alone must not activate images: the target core has to
// declare the capability, and a non-declaring core keeps a publishable body.
func TestSnapshotImageFeatureGate(t *testing.T) {
	declaring := append(append([]string{}, coreFeaturesOnly...), FeatureImages)
	for _, tc := range []struct {
		name     string
		enabled  bool
		declared []string
		want     bool
	}{
		{"deployment disabled", false, declaring, false},
		{"enabled and declared", true, declaring, true},
		{"enabled but not declared", true, coreFeaturesOnly, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := routingSnapshotDB(nil, nil, tc.declared, true)
			if tc.enabled {
				db.featureValue = []byte(`true`)
				db.modelRows = imageModelRows()
			}
			s := Snapshots{DB: db, Master: make([]byte, 32),
				Token: "token", BaseURL: "http://api:8080"}
			snapshot, err := s.Build(context.Background(), uuid.NewString(), false)
			if err != nil {
				t.Fatal(err)
			}
			var body struct {
				Features map[string]bool `json:"features"`
				Models   []struct {
					ID   string `json:"model_id"`
					Kind string `json:"kind"`
				} `json:"models"`
				Limits struct {
					MaxRequestBodyBytes      int64 `json:"max_request_body_bytes"`
					ImageMaxRequestBodyBytes int64 `json:"image_max_request_body_bytes"`
					ImageFirstByteTimeoutMS  int64 `json:"image_first_byte_timeout_ms"`
					ImageIdleTimeoutMS       int64 `json:"image_idle_timeout_ms"`
					ImageNonstreamInspect    int64 `json:"image_nonstream_inspect_bytes"`
					ImageSSEEventBytes       int64 `json:"image_sse_event_bytes"`
				} `json:"limits"`
			}
			if err = json.Unmarshal(snapshot.Body, &body); err != nil {
				t.Fatal(err)
			}
			if got, ok := body.Features[FeatureImages]; !ok || got != tc.want {
				t.Fatalf("features.images = %v (present %v), want %v", got, ok, tc.want)
			}
			if snapshot.ImagesEnabled != tc.enabled {
				t.Fatalf("snapshot.ImagesEnabled = %v, want %v", snapshot.ImagesEnabled, tc.enabled)
			}
			foundChat := false
			for _, model := range body.Models {
				foundChat = foundChat || (model.ID == "gpt-4o" && model.Kind == "chat")
			}
			if !foundChat {
				t.Fatalf("models = %+v, want the generated kind", body.Models)
			}
			// The text limits are unchanged and the image limits are independent.
			if body.Limits.MaxRequestBodyBytes != 33554432 || body.Limits.ImageMaxRequestBodyBytes != 134217728 ||
				body.Limits.ImageFirstByteTimeoutMS != 300000 || body.Limits.ImageIdleTimeoutMS != 300000 ||
				body.Limits.ImageNonstreamInspect != 67108864 || body.Limits.ImageSSEEventBytes != 67108864 {
				t.Fatalf("limits = %+v", body.Limits)
			}
			if err = ValidateSnapshot(snapshot.Body); err != nil {
				t.Fatalf("publisher rejected its own body: %v", err)
			}
			validateSnapshotSchema(t, snapshot.Body)
		})
	}
}

// A deployment that offers image generation must not keep a core unable to
// serve it in the pool, and the reason is persisted like the egress denial.
func TestAdmitDeniesWeightForCoreWithoutImages(t *testing.T) {
	status := validStatus()
	status.Features = append([]string{}, coreFeaturesOnly...)
	now := time.Now()
	instance := instanceRow{ID: status.Instance, Version: status.Version, ContainerID: ptr("container"),
		State: "running", Weight: 100, Heartbeat: &now, Address: "core:8080"}
	db := &fakeDB{}
	r := Runtime{Pool: db, Peer: &fakePeer{status: status},
		Config: fixedSnapshot{Snapshot{Revision: 1, Hash: status.Config.Hash, Schema: status.Config.Schema, ImagesEnabled: true}}}
	pool, err := r.Admit(context.Background(), []instanceRow{instance})
	if len(pool) != 0 {
		t.Fatalf("non-declaring core admitted: %+v", pool)
	}
	if !errors.Is(err, ErrFeature) {
		t.Fatalf("admission error = %v, want ErrFeature", err)
	}
	if writes := strings.Join(db.writes, "\n"); !strings.Contains(writes, "lifecycle_error='image generation requires the images capability'") {
		t.Fatalf("denial reason not recorded: %v", db.writes)
	}

	// A declaring core is admitted under the same snapshot shape.
	status.Features = append(append([]string{}, coreFeaturesOnly...), FeatureImages)
	r.Peer = &fakePeer{status: status}
	if pool, err = r.Admit(context.Background(), []instanceRow{instance}); err != nil || len(pool) != 1 {
		t.Fatalf("declaring core denied: %v %v", pool, err)
	}

	// A deployment that does not offer images keeps the same core's weight.
	status.Features = append([]string{}, coreFeaturesOnly...)
	r.Peer = &fakePeer{status: status}
	r.Config = fixedSnapshot{Snapshot{Revision: 1, Hash: status.Config.Hash, Schema: status.Config.Schema}}
	if pool, err = r.Admit(context.Background(), []instanceRow{instance}); err != nil || len(pool) != 1 {
		t.Fatalf("disabled deployment denied: %v %v", pool, err)
	}
}

func TestSnapshotDeletedImageFeatureIsUnconditional(t *testing.T) {
	for _, tc := range []struct {
		name     string
		declared []string
		want     bool
	}{
		{"declaring core", append(append([]string{}, coreFeaturesOnly...), FeatureImages), true},
		{"non-declaring core", coreFeaturesOnly, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := routingSnapshotDB(nil, nil, tc.declared, true)
			db.modelRows = imageModelRows()
			s := Snapshots{DB: db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080",
				imageFeatureRegistered: func() bool { return false }}
			snapshot, err := s.Build(context.Background(), uuid.NewString(), false)
			if err != nil {
				t.Fatal(err)
			}
			var body struct {
				Features map[string]bool `json:"features"`
			}
			if err = json.Unmarshal(snapshot.Body, &body); err != nil {
				t.Fatal(err)
			}
			if body.Features[FeatureImages] != tc.want {
				t.Fatalf("features.images = %v, want %v", body.Features[FeatureImages], tc.want)
			}
			if !snapshot.ImagesEnabled {
				t.Fatal("deleted image feature must keep the admission gate active")
			}
		})
	}
}

// Deleting the feature must not zero every core in a chat-only deployment.
func TestSnapshotDeletedImageFeatureWithoutImageModelsIsInactive(t *testing.T) {
	db := routingSnapshotDB(nil, nil, coreFeaturesOnly, true)
	s := Snapshots{DB: db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080",
		imageFeatureRegistered: func() bool { return false }}
	snapshot, err := s.Build(context.Background(), uuid.NewString(), false)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.ImagesEnabled {
		t.Fatal("chat-only deployment must not activate the image admission gate")
	}
	var body struct {
		Features map[string]bool `json:"features"`
	}
	if err = json.Unmarshal(snapshot.Body, &body); err != nil {
		t.Fatal(err)
	}
	if body.Features[FeatureImages] {
		t.Fatal("chat-only deployment exposed features.images")
	}
}

// A pre-kind core ignores features.images filtering, so the disabled control
// plane must withhold enabled image models from its snapshot entirely.
func TestSnapshotDisabledImagesHidesModelsFromNonDeclaringCore(t *testing.T) {
	db := routingSnapshotDB(nil, nil, coreFeaturesOnly, true)
	db.featureValue = []byte(`false`)
	db.modelRows = json.RawMessage(`[
		{"model_id":"gpt-4o","enabled":true,"kind":"chat","billing":{"input_usd_per_mtok":1,"cached_input_usd_per_mtok":null,"output_usd_per_mtok":2}},
		{"model_id":"gpt-image-1","enabled":true,"kind":"image","billing":{"input_usd_per_mtok":null,"cached_input_usd_per_mtok":null,"output_usd_per_mtok":null}}
	]`)
	s := Snapshots{DB: db, Master: make([]byte, 32), Token: "token", BaseURL: "http://api:8080"}
	snapshot, err := s.Build(context.Background(), uuid.NewString(), false)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.ImagesEnabled {
		t.Fatal("disabled image feature activated the admission gate")
	}
	var body struct {
		Features map[string]bool `json:"features"`
		Models   []struct {
			ID string `json:"model_id"`
		} `json:"models"`
	}
	if err = json.Unmarshal(snapshot.Body, &body); err != nil {
		t.Fatal(err)
	}
	for _, model := range body.Models {
		if model.ID == "gpt-image-1" {
			t.Fatalf("disabled feature leaked image model: %+v", body.Models)
		}
	}
	if body.Features[FeatureImages] {
		t.Fatal("disabled feature exposed features.images")
	}
}
