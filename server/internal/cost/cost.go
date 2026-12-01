package cost

import "math/big"

// Prices are PostgreSQL numeric(14,6) values in USD per million tokens. AudioIn
// and AudioOut price audio tokens; CacheWrite prices cache creation. ImageIn,
// CachedImageIn and ImageOut price image tokens and never fall back to the text
// or audio rates.
type Prices struct {
	Input, Cached, CacheWrite, AudioIn, AudioOut, Reasoning, Output *string
	ImageIn, CachedImageIn, ImageOut                                *string
}

// Tier is a whole price set that replaces the base rates once the prompt
// exceeds ThresholdTokens, matching providers that charge a long-context rate.
// The JSON tags match the stored tier array so a decoded profile needs no
// conversion.
type Tier struct {
	ThresholdTokens int64   `json:"threshold_tokens"`
	Input           *string `json:"input_usd_per_mtok"`
	Cached          *string `json:"cached_input_usd_per_mtok"`
	CacheWrite      *string `json:"cache_write_usd_per_mtok"`
	AudioIn         *string `json:"audio_input_usd_per_mtok"`
	AudioOut        *string `json:"audio_output_usd_per_mtok"`
	Reasoning       *string `json:"reasoning_usd_per_mtok"`
	Output          *string `json:"output_usd_per_mtok"`
	ImageIn         *string `json:"image_input_usd_per_mtok"`
	CachedImageIn   *string `json:"cached_image_input_usd_per_mtok"`
	ImageOut        *string `json:"image_output_usd_per_mtok"`
}

// Usage is the token accounting of one request. Input includes cached and cache
// write tokens; Output includes audio and reasoning tokens, mirroring the
// OpenAI-compatible usage object. TextInput and TextOutput are the tokens that
// bill at the text rates, and the caller must report them: providers disagree
// on whether the detail counters are subsets of the totals, so deriving the
// text dimensions by subtraction goes negative for the separate-counter shape.
type Usage struct {
	TextInput, TextOutput                                           *int64
	Input, Cached, CacheWrite, AudioIn, AudioOut, Reasoning, Output *int64
	// Image dimensions are stored independently of the text dimensions: the
	// caller reports image input tokens exclusive of cached image input tokens
	// and never folds image tokens into TextInput or TextOutput.
	ImageIn, CachedImageIn, ImageOut *int64
}

// Calculate returns decimal USD rounded to the nearest microdollar.
// Missing prices matter only for token categories with nonzero usage.
// Missing input or output counts leave the cost unknown but are not an error.
// Missing text dimensions leave the usage unpriceable: no safe subtraction
// exists for the separate-counter shape, so refusing beats guessing.
// The applicable tier is the highest threshold at or below the prompt size.
// The boolean reports whether the usage was priceable. With both totals and
// both text dimensions present it only turns false for a negative counter or a
// cost beyond the numeric(14,6) range.
func Calculate(base Prices, tiers []Tier, u Usage) (*string, bool) {
	if u.Input == nil || u.Output == nil {
		return nil, true
	}
	if u.TextInput == nil || u.TextOutput == nil {
		return nil, false
	}
	input, textInput, textOutput, output := *u.Input, *u.TextInput, *u.TextOutput, *u.Output
	cached, write, audioIn, audioOut, reasoning := int64(0), int64(0), int64(0), int64(0), int64(0)
	imageIn, cachedImageIn, imageOut := int64(0), int64(0), int64(0)
	if u.Cached != nil {
		cached = *u.Cached
	}
	if u.CacheWrite != nil {
		write = *u.CacheWrite
	}
	if u.AudioIn != nil {
		audioIn = *u.AudioIn
	}
	if u.AudioOut != nil {
		audioOut = *u.AudioOut
	}
	if u.Reasoning != nil {
		reasoning = *u.Reasoning
	}
	if u.ImageIn != nil {
		imageIn = *u.ImageIn
	}
	if u.CachedImageIn != nil {
		cachedImageIn = *u.CachedImageIn
	}
	if u.ImageOut != nil {
		imageOut = *u.ImageOut
	}
	if textInput < 0 || textOutput < 0 || cached < 0 || write < 0 || audioIn < 0 || audioOut < 0 || reasoning < 0 || output < 0 ||
		imageIn < 0 || cachedImageIn < 0 || imageOut < 0 {
		return nil, false
	}

	// Apply only the highest threshold at or below the prompt size. Stored
	// tiers are normally ascending, but the manual write path does not
	// guarantee it, and applying several tiers in array order would charge a
	// lower threshold last.
	prices := base
	applied := int64(-1)
	for _, tier := range tiers {
		if input < tier.ThresholdTokens || tier.ThresholdTokens <= applied {
			continue
		}
		applied = tier.ThresholdTokens
		prices = overlay(base, Prices{
			Input: tier.Input, Cached: tier.Cached, CacheWrite: tier.CacheWrite,
			AudioIn: tier.AudioIn, AudioOut: tier.AudioOut,
			Reasoning: tier.Reasoning, Output: tier.Output,
			ImageIn: tier.ImageIn, CachedImageIn: tier.CachedImageIn, ImageOut: tier.ImageOut,
		})
	}

	// Providers without a separate reasoning rate bill reasoning as output.
	reasoningPrice := prices.Reasoning
	if reasoningPrice == nil {
		reasoningPrice = prices.Output
	}
	var sum big.Rat
	// cached_input_tokens is the inclusive cached total; cached image input is
	// its image partition. Bill only the non-image cached remainder at the text
	// cached rate, otherwise the same tokens are charged twice (and an
	// image-only price profile would report unknown cost). If tool usage reports
	// more cached image tokens than the base total, charge none of the base
	// cached input as text rather than double-billing that image partition.
	cachedText := cached
	if cachedImageIn > 0 {
		cachedText = cached - cachedImageIn
		if cachedText < 0 {
			cachedText = 0
		}
	}
	for _, part := range []struct {
		tokens int64
		price  *string
	}{
		{textInput, prices.Input},
		{cachedText, prices.Cached},
		{write, prices.CacheWrite},
		{audioIn, prices.AudioIn},
		{textOutput, prices.Output},
		{audioOut, prices.AudioOut},
		{reasoning, reasoningPrice},
		// Image tokens only ever bill at image rates. A nonzero image dimension
		// without its own rate leaves the cost unknown instead of falling back to
		// a text rate or charging zero.
		{imageIn, prices.ImageIn},
		{cachedImageIn, prices.CachedImageIn},
		{imageOut, prices.ImageOut},
	} {
		if part.tokens == 0 {
			continue
		}
		if part.price == nil {
			return nil, true
		}
		rate, ok := new(big.Rat).SetString(*part.price)
		if !ok {
			return nil, true
		}
		// Dollar/token = dollar/million tokens / one million.
		rate.Mul(rate, big.NewRat(part.tokens, 1_000_000))
		sum.Add(&sum, rate)
	}
	scaled := new(big.Rat).Mul(&sum, big.NewRat(1_000_000, 1))
	half := new(big.Int).Quo(scaled.Denom(), big.NewInt(2))
	rounded := new(big.Int).Quo(new(big.Int).Add(scaled.Num(), half), scaled.Denom())
	if rounded.Cmp(big.NewInt(99_999_999_999_999)) > 0 {
		return nil, false
	}
	value := new(big.Rat).SetFrac(rounded, big.NewInt(1_000_000)).FloatString(6)
	return &value, true
}

// overlay fills each unset tier rate from the base profile, so a tier that only
// states the context rate keeps charging base rates for the other dimensions.
func overlay(base, tier Prices) Prices {
	pick := func(primary, fallback *string) *string {
		if primary != nil {
			return primary
		}
		return fallback
	}
	return Prices{
		Input:         pick(tier.Input, base.Input),
		Cached:        pick(tier.Cached, base.Cached),
		CacheWrite:    pick(tier.CacheWrite, base.CacheWrite),
		AudioIn:       pick(tier.AudioIn, base.AudioIn),
		AudioOut:      pick(tier.AudioOut, base.AudioOut),
		Reasoning:     pick(tier.Reasoning, base.Reasoning),
		Output:        pick(tier.Output, base.Output),
		ImageIn:       pick(tier.ImageIn, base.ImageIn),
		CachedImageIn: pick(tier.CachedImageIn, base.CachedImageIn),
		ImageOut:      pick(tier.ImageOut, base.ImageOut),
	}
}
