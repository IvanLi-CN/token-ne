package store

import "testing"

func TestAffinityPairCanonicalizesDownstreamUUID(t *testing.T) {
	const downstream = "0193F0C2-7B1A-7C3E-9F00-0000000000A1"
	key, err := affinityPair(downstream, "prompt")
	if err != nil {
		t.Fatalf("affinityPair error = %v", err)
	}
	if key.DownstreamKeyID != "0193f0c2-7b1a-7c3e-9f00-0000000000a1" || key.PromptCacheKey != "prompt" {
		t.Fatalf("affinityPair = %+v", key)
	}
}

func TestAffinityPairNormalizesPromptKey(t *testing.T) {
	key, err := affinityPair("0193f0c2-7b1a-7c3e-9f00-0000000000a1", "  prompt  ")
	if err != nil {
		t.Fatalf("affinityPair error = %v", err)
	}
	if key.PromptCacheKey != "prompt" {
		t.Fatalf("prompt key = %q, want %q", key.PromptCacheKey, "prompt")
	}
}
