package store

import (
	"bytes"
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
)

func affinityIntegrationStore(t *testing.T) (*Store, string, string, string) {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	s, e := Open(ctx, dsn)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(s.Close)
	suffix := uuid.NewString()[:8]
	upstreamA, upstreamB := uuid.NewString(), uuid.NewString()
	modelID := "affinity-" + suffix
	keyID := uuid.NewString()
	for _, u := range []struct {
		id   string
		name string
		url  string
	}{
		{upstreamA, "aff-a-" + suffix, "https://a.example"},
		{upstreamB, "aff-b-" + suffix, "https://b.example"},
	} {
		_, e = s.SaveUpstream(ctx, Upstream{
			ID: u.id, Name: u.name, Kind: "api_key", BaseURL: u.url, AuthStyle: "bearer",
			Hint: "test", Enabled: true, Connect: 10000, FirstByte: 90000, Idle: 300000,
			Ciphertext: []byte("ciphertext"), Nonce: make([]byte, 12),
		}, true, Audit{Actor: "test", Action: "upstream.create", Payload: []byte(`{}`)}, true)
		if e != nil {
			t.Fatal(e)
		}
	}
	_, e = s.SaveModel(ctx, Model{ID: modelID, Enabled: true, Billing: Billing{}}, true, Audit{Actor: "test", Action: "model.create", Payload: []byte(`{}`)})
	if e != nil {
		t.Fatal(e)
	}
	_, e = s.SaveKey(ctx, Key{ID: keyID, Name: "aff-key-" + suffix, Prefix: "aff", Enabled: true, Allowed: []string{"*"}, MaxInflight: 64, Hash: bytes.Repeat([]byte{0xa5}, 32)}, true, Audit{Actor: "test", Action: "key.create", Payload: []byte(`{}`)})
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cleanupCancel()
		for _, step := range []struct {
			statement string
			arg       any
		}{
			{"delete from conversation_affinity_epochs where downstream_key_id=$1", keyID},
			{"delete from upstreams where id=any($1::uuid[])", []string{upstreamA, upstreamB}},
			{"delete from downstream_api_keys where id=$1", keyID},
			{"delete from models where model_id=$1", modelID},
		} {
			_, _ = s.Pool.Exec(cleanupCtx, step.statement, step.arg)
		}
	})
	return s, keyID, modelID, upstreamA
}

func TestConversationAffinityIntegration(t *testing.T) {
	s, keyID, modelID, upstreamA := affinityIntegrationStore(t)
	// A second upstream is inserted by the helper; resolve it from the fixed name.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var upstreamB string
	if e := s.Pool.QueryRow(ctx, `select id::text from upstreams where name like 'aff-b-%' order by created_at desc limit 1`).Scan(&upstreamB); e != nil {
		t.Fatal(e)
	}
	instance, request := uuid.NewString(), uuid.NewString()
	instances := []string{instance}
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from conversation_affinity_observations where instance_id=any($1::uuid[])`, instances)
	})
	observation := AffinityObservation{
		InstanceID: instance, RequestID: request, DownstreamKeyID: keyID,
		PromptCacheKey: "conv", ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamA, ObservedEpoch: 0, AffinitySource: "fresh", CompleteSuccess: true,
	}
	created, e := s.ObserveAffinity(ctx, observation)
	if e != nil || !created.Applied || created.Reason != "created" || created.Fallback != nil ||
		created.Exact == nil || created.Exact.UpstreamID != upstreamA || created.Exact.Source != "automatic" {
		t.Fatalf("first observation: %+v %v", created, e)
	}
	// Duplicate request ID returns the first result instead of touching the row.
	duplicate, e := s.ObserveAffinity(ctx, observation)
	if e != nil || duplicate.Reason != "created" || duplicate.Exact.Generation != created.Exact.Generation {
		t.Fatalf("idempotent observation: %+v %v", duplicate, e)
	}
	resolved, e := s.ResolveAffinity(ctx, keyID, "conv", modelID)
	if e != nil || resolved.Epoch != 0 || resolved.Exact == nil || resolved.Exact.UpstreamID != upstreamA || resolved.Fallback != nil {
		t.Fatalf("resolve: %+v %v", resolved, e)
	}
	replaceInstance, replaceRequest := uuid.NewString(), uuid.NewString()
	instances = append(instances, replaceInstance)
	replaced, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: replaceInstance, RequestID: replaceRequest, DownstreamKeyID: keyID,
		PromptCacheKey: "conv", ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamB, ObservedEpoch: 0, ObservedGeneration: &created.Exact.Generation,
		AffinitySource: "fault_failover", CompleteSuccess: true,
	})
	if e != nil || !replaced.Applied || replaced.Reason != "replaced" || replaced.Exact == nil ||
		replaced.Exact.UpstreamID != upstreamB || replaced.Exact.Generation != created.Exact.Generation+1 {
		t.Fatalf("automatic replacement: %+v %v", replaced, e)
	}
	if len(replaced.Exact.RecentUpstreams) != 2 || replaced.Exact.RecentUpstreams[0] != upstreamB || replaced.Exact.RecentUpstreams[1] != upstreamA {
		t.Fatalf("replacement recent upstreams: %+v", replaced.Exact.RecentUpstreams)
	}
	bound, e := s.BindAffinityFallback(ctx, keyID, "conv", upstreamB, Audit{Actor: "admin", Action: "affinity.bind", Payload: []byte(`{}`)})
	if e != nil || bound.Epoch != 1 || bound.Fallback == nil || bound.Fallback.UpstreamID != upstreamB ||
		len(bound.Bindings) != 1 || bound.Bindings[0].Source != "manual_seed" || bound.Bindings[0].UpstreamID != upstreamB {
		t.Fatalf("manual bind: %+v %v", bound, e)
	}
	manualID, request2 := uuid.NewString(), uuid.NewString()
	instances = append(instances, manualID)
	conflict, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: manualID, RequestID: request2, DownstreamKeyID: keyID,
		PromptCacheKey: "conv", ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamA, ObservedEpoch: 1, ObservedGeneration: &bound.Bindings[0].Generation,
		AffinitySource: "fault_failover", CompleteSuccess: true,
	})
	if e != nil || conflict.Applied || conflict.Reason != "generation_conflict" {
		t.Fatalf("manual fault failover: %+v %v", conflict, e)
	}
	staleInstance := uuid.NewString()
	instances = append(instances, staleInstance)
	stale, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: staleInstance, RequestID: "trace-1", DownstreamKeyID: keyID,
		PromptCacheKey: "conv", ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamA, ObservedEpoch: 0, AffinitySource: "fresh", CompleteSuccess: true,
	})
	if e != nil || stale.Reason != "stale_epoch" {
		t.Fatalf("stale epoch: %+v %v", stale, e)
	}
	cleared, e := s.ClearAffinityFallback(ctx, keyID, "conv", Audit{Actor: "admin", Action: "affinity.clear_fallback", Payload: []byte(`{}`)})
	if e != nil || cleared.Epoch != 2 || cleared.Fallback != nil || len(cleared.Bindings) != 1 ||
		cleared.Bindings[0].Source != "automatic" || cleared.Bindings[0].UpstreamID != upstreamB {
		t.Fatalf("clear fallback: %+v %v", cleared, e)
	}
	page, e := s.AffinitySnapshot(ctx, "", 1000)
	if e != nil {
		t.Fatal(e)
	}
	found := false
	for _, key := range page.Keys {
		if key.DownstreamKeyID == keyID {
			found = len(key.Exacts) == 1 && key.Exacts[0].UpstreamID == upstreamB
		}
	}
	if !found {
		t.Fatalf("snapshot did not include the binding: %+v", page)
	}
	pageInstance, pageRequest := uuid.NewString(), uuid.NewString()
	instances = append(instances, pageInstance)
	if _, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: pageInstance, RequestID: pageRequest, DownstreamKeyID: keyID,
		PromptCacheKey: "conv-2", ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamA, ObservedEpoch: 0, AffinitySource: "fresh", CompleteSuccess: true,
	}); e != nil {
		t.Fatal(e)
	}
	first, e := s.AffinitySnapshot(ctx, "", 1)
	if e != nil || len(first.Keys) != 1 || first.NextCursor == "" {
		t.Fatalf("first snapshot page: %+v %v", first, e)
	}
	second, e := s.AffinitySnapshot(ctx, first.NextCursor, 1)
	if e != nil || len(second.Keys) != 1 || second.Keys[0].AffinityKey == first.Keys[0].AffinityKey {
		t.Fatalf("second snapshot page: %+v %v", second, e)
	}
	reset, e := s.ResetAffinity(ctx, keyID, "conv", Audit{Actor: "admin", Action: "affinity.reset", Payload: []byte(`{}`)})
	if e != nil {
		t.Fatal(e)
	}
	if reset.Epoch != cleared.Epoch+1 || reset.Fallback != nil || len(reset.Bindings) != 0 {
		t.Fatalf("reset did not clear bindings and advance epoch: %+v", reset)
	}
	detail, e := s.AffinityDetail(ctx, keyID, "conv")
	if e != nil || detail.Epoch != cleared.Epoch+1 || detail.Fallback != nil || len(detail.Bindings) != 0 {
		t.Fatalf("reset detail: %+v %v", detail, e)
	}
	// A conversation that has never been observed still resolves: the affinity
	// key addresses it, so the deep link reads epoch 0 with no bindings instead
	// of a 404.
	unseen, e := s.AffinityDetail(ctx, keyID, "conv-never-observed")
	if e != nil || unseen.Epoch != 0 || unseen.Fallback != nil || len(unseen.Bindings) != 0 {
		t.Fatalf("unobserved detail: %+v %v", unseen, e)
	}
	if _, e := s.AffinityDetail(ctx, uuid.NewString(), "conv"); !errors.Is(e, ErrNotFound) {
		t.Fatalf("unknown key id = %v, want ErrNotFound", e)
	}
	if _, e := s.Pool.Exec(ctx, `insert into conversation_affinity_epochs(downstream_key_id,prompt_cache_key) values($1,'conv-fresh')`, keyID); e != nil {
		t.Fatal(e)
	}
	if _, e := s.Pool.Exec(ctx, `update conversation_affinity_bindings set last_used_at=now()-interval '31 days' where downstream_key_id=$1 and prompt_cache_key='conv-2'`, keyID); e != nil {
		t.Fatal(e)
	}
	if _, e := s.Pool.Exec(ctx, `update conversation_affinity_epochs set updated_at=now()-interval '38 days' where downstream_key_id=$1 and prompt_cache_key='conv'`, keyID); e != nil {
		t.Fatal(e)
	}
	if n, e := s.PruneAffinity(ctx, time.Now(), 1000); e != nil || n == 0 {
		t.Fatalf("prune epoch row: %d %v", n, e)
	}
	var epochs int
	if e := s.Pool.QueryRow(ctx, `select count(*) from conversation_affinity_epochs where downstream_key_id=$1 and prompt_cache_key='conv'`, keyID).Scan(&epochs); e != nil || epochs != 0 {
		t.Fatalf("epoch row survived prune: %d %v", epochs, e)
	}
	if e := s.Pool.QueryRow(ctx, `select count(*) from conversation_affinity_epochs where downstream_key_id=$1 and prompt_cache_key='conv-fresh'`, keyID).Scan(&epochs); e != nil || epochs != 1 {
		t.Fatalf("fresh epoch pruned: %d %v", epochs, e)
	}
	if e := s.Pool.QueryRow(ctx, `select count(*) from conversation_affinity_bindings where downstream_key_id=$1 and prompt_cache_key='conv-2'`, keyID).Scan(&epochs); e != nil || epochs != 0 {
		t.Fatalf("old automatic binding survived prune: %d %v", epochs, e)
	}
	manualInstance, manualRequest := uuid.NewString(), uuid.NewString()
	instances = append(instances, manualInstance)
	if _, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: manualInstance, RequestID: manualRequest, DownstreamKeyID: keyID,
		PromptCacheKey: "conv-2", ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamA, ObservedEpoch: 0, AffinitySource: "fresh", CompleteSuccess: true,
	}); e != nil {
		t.Fatal(e)
	}
	if _, e := s.BindAffinityFallback(ctx, keyID, "conv-2", upstreamB, Audit{Actor: "admin", Action: "affinity.bind", Payload: []byte(`{}`)}); e != nil {
		t.Fatal(e)
	}
	if _, e := s.Pool.Exec(ctx, `update conversation_affinity_bindings set last_used_at=now()-interval '31 days' where downstream_key_id=$1 and prompt_cache_key='conv-2'`, keyID); e != nil {
		t.Fatal(e)
	}
	if _, e := s.Pool.Exec(ctx, `update conversation_affinity_epochs set updated_at=now()-interval '38 days' where downstream_key_id=$1 and prompt_cache_key='conv-2'`, keyID); e != nil {
		t.Fatal(e)
	}
	if _, e := s.PruneAffinity(ctx, time.Now(), 1000); e != nil {
		t.Fatal(e)
	}
	if e := s.Pool.QueryRow(ctx, `select count(*) from conversation_affinity_bindings where downstream_key_id=$1 and prompt_cache_key='conv-2' and source='manual_seed'`, keyID).Scan(&epochs); e != nil || epochs != 1 {
		t.Fatalf("manual_seed binding pruned: %d %v", epochs, e)
	}
	if e := s.Pool.QueryRow(ctx, `select count(*) from conversation_affinity_epochs where downstream_key_id=$1 and prompt_cache_key='conv-2'`, keyID).Scan(&epochs); e != nil || epochs != 1 {
		t.Fatalf("manual epoch pruned: %d %v", epochs, e)
	}
}

// TestArchivedUpstreamAffinityIntegration proves a stale core cannot observe
// success for an archived upstream or receive its archived fallback/exact row.
func TestArchivedUpstreamAffinityIntegration(t *testing.T) {
	s, keyID, modelID, upstreamA := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var upstreamB string
	if e := s.Pool.QueryRow(ctx, `select id::text from upstreams where name like 'aff-b-%' order by created_at desc limit 1`).Scan(&upstreamB); e != nil {
		t.Fatal(e)
	}
	prompt := "conv-archived"
	fallbackPrompt := "conv-archived-fallback"
	stalePrompt := "conv-archived-target"
	instances := []string{uuid.NewString(), uuid.NewString(), uuid.NewString()}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from conversation_affinity_observations where instance_id=any($1::uuid[])`, instances)
		_, _ = s.Pool.Exec(cleanupCtx, `delete from audit_events where target_id=$1`, upstreamA)
	})
	// Seed one exact binding and two fallbacks before the upstream is archived.
	if _, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: instances[0], RequestID: uuid.NewString(), DownstreamKeyID: keyID,
		PromptCacheKey: prompt, ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamA, ObservedEpoch: 0, AffinitySource: "fresh", CompleteSuccess: true,
	}); e != nil {
		t.Fatal(e)
	}
	for _, p := range []string{prompt, fallbackPrompt} {
		if _, e := s.BindAffinityFallback(ctx, keyID, p, upstreamA, Audit{Actor: "admin", Action: "affinity.bind", Payload: []byte(`{}`)}); e != nil {
			t.Fatal(e)
		}
	}
	epochBefore, e := s.AffinityManualEpoch(ctx)
	if e != nil {
		t.Fatal(e)
	}
	if _, e := s.ArchiveUpstream(ctx, upstreamA, new("test"), Audit{
		Actor: "tester", Action: "upstream.archive", TargetType: "upstream", TargetID: &upstreamA,
	}); e != nil {
		t.Fatal(e)
	}
	epochAfter, e := s.AffinityManualEpoch(ctx)
	if e != nil || epochAfter <= epochBefore {
		t.Fatalf("archive did not invalidate affinity epoch: %d -> %d, %v", epochBefore, epochAfter, e)
	}
	page, e := s.AffinitySnapshot(ctx, "", 100)
	if e != nil {
		t.Fatal(e)
	}
	for _, key := range page.Keys {
		if key.Fallback != nil && key.Fallback.UpstreamID == upstreamA {
			t.Fatalf("prewarm exposed archived fallback: %+v", key)
		}
		for _, binding := range key.Exacts {
			if binding.UpstreamID == upstreamA {
				t.Fatalf("prewarm exposed archived exact binding: %+v", binding)
			}
		}
	}

	tx, e := s.Pool.Begin(ctx)
	if e != nil {
		t.Fatal(e)
	}
	state, e := readAffinityState(ctx, tx, AffinityKey{DownstreamKeyID: keyID, PromptCacheKey: prompt}, modelID)
	tx.Rollback(ctx)
	if e != nil || state.Fallback != nil || state.Binding != nil {
		t.Fatalf("readAffinityState exposed archived affinity: %+v %v", state, e)
	}
	resolved, e := s.ResolveAffinity(ctx, keyID, prompt, modelID)
	if e != nil || resolved.Fallback != nil || resolved.Exact != nil {
		t.Fatalf("archived affinity resolved: %+v %v", resolved, e)
	}

	// A fresh core must be able to replace the archived exact binding instead
	// of repeatedly reporting a generation conflict for the stale row.
	recovered, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: instances[1], RequestID: uuid.NewString(), DownstreamKeyID: keyID,
		PromptCacheKey: prompt, ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamB, ObservedEpoch: resolved.Epoch, AffinitySource: "fresh", CompleteSuccess: true,
	})
	if e != nil || !recovered.Applied || recovered.Reason != "created" || recovered.Exact == nil ||
		recovered.Exact.UpstreamID != upstreamB || recovered.Exact.Source != "automatic" {
		t.Fatalf("fresh observe replaced archived exact: %+v %v", recovered, e)
	}

	// A success on the live upstream must not echo the archived fallback back
	// to the core, which is the ObserveAffinity fallback query path.
	fallbackResolved, e := s.ResolveAffinity(ctx, keyID, fallbackPrompt, modelID)
	if e != nil || fallbackResolved.Fallback != nil || fallbackResolved.Exact != nil {
		t.Fatalf("archived fallback resolved: %+v %v", fallbackResolved, e)
	}
	created, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: instances[1], RequestID: uuid.NewString(), DownstreamKeyID: keyID,
		PromptCacheKey: fallbackPrompt, ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamB, ObservedEpoch: fallbackResolved.Epoch, AffinitySource: "fresh", CompleteSuccess: true,
	})
	if e != nil || !created.Applied || created.Reason != "created" || created.Fallback != nil ||
		created.Exact == nil || created.Exact.UpstreamID != upstreamB {
		t.Fatalf("live observe after archive: %+v %v", created, e)
	}

	// A stale core reporting the archived target must fail closed and must not
	// create an automatic binding back to it. A fresh prompt proves the target
	// guard rather than an existing exact-binding conflict.
	stale, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: instances[2], RequestID: uuid.NewString(), DownstreamKeyID: keyID,
		PromptCacheKey: stalePrompt, ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamA, ObservedEpoch: 0, AffinitySource: "fresh", CompleteSuccess: true,
	})
	if e != nil || stale.Applied || stale.Reason != "unknown_binding" {
		t.Fatalf("archived observe: %+v %v", stale, e)
	}
	var automatic int
	if e := s.Pool.QueryRow(ctx, `select count(*) from conversation_affinity_bindings
 where downstream_key_id=$1 and prompt_cache_key=$2 and upstream_id=$3 and source='automatic'`, keyID, stalePrompt, upstreamA).Scan(&automatic); e != nil {
		t.Fatal(e)
	}
	if automatic != 0 {
		t.Fatalf("automatic binding to archived upstream = %d", automatic)
	}

}

// AffinityStatesFor is the live hub's once-per-tick batch read. It must answer
// for every requested pair even when no row exists, and it must keep archived
// targets visible with an empty name instead of dropping the row.
func TestAffinityStatesForIntegration(t *testing.T) {
	s, keyID, modelID, upstreamA := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var upstreamB string
	if e := s.Pool.QueryRow(ctx, `select id::text from upstreams where name like 'aff-b-%' order by created_at desc limit 1`).Scan(&upstreamB); e != nil {
		t.Fatal(e)
	}
	if states, e := s.AffinityStatesFor(ctx, nil); e != nil || len(states) != 0 {
		t.Fatalf("empty input: %+v %v", states, e)
	}
	// Duplicate pairs collapse and an empty side is dropped, but every
	// surviving pair reads epoch 0 with no fallback when it has no row.
	unseen := AffinityKey{DownstreamKeyID: keyID, PromptCacheKey: "states-unseen"}
	states, e := s.AffinityStatesFor(ctx, []AffinityKey{unseen, unseen, {DownstreamKeyID: "", PromptCacheKey: "x"}})
	if e != nil {
		t.Fatal(e)
	}
	if entry, ok := states[unseen]; !ok || entry.Epoch != 0 || entry.Fallback != nil || len(entry.Exacts) != 0 {
		t.Fatalf("unseen key: %+v", states)
	}
	if len(states) != 1 {
		t.Fatalf("dedupe/drop: %+v", states)
	}
	liveFallback := AffinityKey{DownstreamKeyID: keyID, PromptCacheKey: "states-live-fallback"}
	archivedFallback := AffinityKey{DownstreamKeyID: keyID, PromptCacheKey: "states-archived-fallback"}
	for _, pair := range []struct {
		key        AffinityKey
		upstreamID string
	}{{liveFallback, upstreamB}, {archivedFallback, upstreamA}} {
		if _, e := s.BindAffinityFallback(ctx, pair.key.DownstreamKeyID, pair.key.PromptCacheKey, pair.upstreamID, Audit{Actor: "test", Action: "affinity.bind", Payload: []byte(`{}`)}); e != nil {
			t.Fatal(e)
		}
	}
	exactKey := AffinityKey{DownstreamKeyID: keyID, PromptCacheKey: "states-archived-exact"}
	instance := uuid.NewString()
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from conversation_affinity_observations where instance_id=$1`, instance)
		_, _ = s.Pool.Exec(cleanupCtx, `delete from audit_events where target_id=$1`, upstreamA)
	})
	if _, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: instance, RequestID: uuid.NewString(), DownstreamKeyID: exactKey.DownstreamKeyID,
		PromptCacheKey: exactKey.PromptCacheKey, ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamA, ObservedEpoch: 0, AffinitySource: "fresh", CompleteSuccess: true,
	}); e != nil {
		t.Fatal(e)
	}
	if _, e := s.ArchiveUpstream(ctx, upstreamA, new("test"), Audit{
		Actor: "tester", Action: "upstream.archive", TargetType: "upstream", TargetID: &upstreamA,
	}); e != nil {
		t.Fatal(e)
	}
	states, e = s.AffinityStatesFor(ctx, []AffinityKey{liveFallback, archivedFallback, exactKey})
	if e != nil {
		t.Fatal(e)
	}
	if f := states[liveFallback].Fallback; f == nil || f.UpstreamID != upstreamB || f.UpstreamName == "" {
		t.Fatalf("live fallback: %+v", states[liveFallback])
	}
	if f := states[archivedFallback].Fallback; f == nil || f.UpstreamID != upstreamA || f.UpstreamName != "" {
		t.Fatalf("archived fallback: %+v", states[archivedFallback])
	}
	exacts := states[exactKey].Exacts
	if len(exacts) != 1 || exacts[0].ResolvedModelID != modelID || exacts[0].UpstreamID != upstreamA || exacts[0].UpstreamName != "" {
		t.Fatalf("archived exact: %+v", states[exactKey])
	}
}

func TestConversationAffinityTierPreferenceInputTokens(t *testing.T) {
	s, keyID, modelID, upstreamA := affinityIntegrationStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var upstreamB string
	if e := s.Pool.QueryRow(ctx, `select id::text from upstreams where name like 'aff-b-%' order by created_at desc limit 1`).Scan(&upstreamB); e != nil {
		t.Fatal(e)
	}
	instance := uuid.NewString()
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanupCancel()
		_, _ = s.Pool.Exec(cleanupCtx, `delete from conversation_affinity_observations where instance_id=$1`, instance)
	})
	first, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: instance, RequestID: uuid.NewString(), DownstreamKeyID: keyID,
		PromptCacheKey: "tier-conv", ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamA, AffinitySource: "fresh", CompleteSuccess: true,
		InputTokens: ptr(int64(12_000)),
	})
	if e != nil || !first.Applied || first.Exact == nil || first.Exact.LastInputTokens == nil || *first.Exact.LastInputTokens != 12_000 {
		t.Fatalf("first observation: %+v %v", first, e)
	}
	second, e := s.ObserveAffinity(ctx, AffinityObservation{
		InstanceID: instance, RequestID: uuid.NewString(), DownstreamKeyID: keyID,
		PromptCacheKey: "tier-conv", ResolvedModelID: modelID, RequestedModel: modelID,
		UpstreamID: upstreamB, ObservedEpoch: 0, ObservedGeneration: &first.Exact.Generation,
		AffinitySource: "tier_preference", CompleteSuccess: true,
		InputTokens: ptr(int64(60_000)),
	})
	if e != nil || !second.Applied || second.Reason != "replaced" || second.Exact == nil ||
		second.Exact.UpstreamID != upstreamB || second.Exact.LastInputTokens == nil || *second.Exact.LastInputTokens != 60_000 {
		t.Fatalf("tier preference replacement: %+v %v", second, e)
	}
	resolved, e := s.ResolveAffinity(ctx, keyID, "tier-conv", modelID)
	if e != nil || resolved.Exact == nil || resolved.Exact.UpstreamID != upstreamB ||
		resolved.Exact.LastInputTokens == nil || *resolved.Exact.LastInputTokens != 60_000 {
		t.Fatalf("resolve observed tokens: %+v %v", resolved, e)
	}
}
