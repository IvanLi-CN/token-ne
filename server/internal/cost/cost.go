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

// Part is one billed token component and its share of the request cost.
type Part struct {
	Tokens int64 `json:"tokens"`
	// USD is the component cost in decimal dollars, or nil when the component
	// has no rate or the whole usage is unpriceable.
	USD *string `json:"usd"`

	// exact is the unrounded component cost, nil when the component is not
	// priceable. Every total is summed from these, never from the rounded USD
	// strings: rounding each component and adding the results drifts from the
	// single rounding the stored total was written with.
	exact *big.Rat
}

// Parts is the same accounting Calculate performs, kept split by token
// component so a reader can see where the money went. Input is the sum of the
// input side (text, cached, cache write, audio, image) and Output the sum of
// the output side, so the two still add up to Calculate's total.
type Parts struct {
	InputText, CachedInput, CacheWrite, AudioInput  Part
	ImageInput, CachedImageInput                    Part
	OutputText, Reasoning, AudioOutput, ImageOutput Part
}

// TotalUSD adds every part and rounds the sum once, matching Calculate. It
// stays nil when any priced component is missing, or when the sum is out of
// the storage range.
func (p Parts) TotalUSD() *string {
	sum, ok := p.exactTotal()
	if !ok {
		return nil
	}
	return microUSD(sum)
}

// exactTotal adds the unrounded component costs. It reports false when a
// component with nonzero tokens has no rate: a partial sum must never be
// presented as the whole.
func (p Parts) exactTotal() (*big.Rat, bool) {
	sum := new(big.Rat)
	for _, part := range p.list() {
		if part.exact == nil {
			if part.Tokens == 0 {
				continue
			}
			return nil, false
		}
		sum.Add(sum, part.exact)
	}
	return sum, true
}

func (p Parts) list() []Part {
	return []Part{p.InputText, p.CachedInput, p.CacheWrite, p.AudioInput, p.ImageInput,
		p.CachedImageInput, p.OutputText, p.Reasoning, p.AudioOutput, p.ImageOutput}
}

// microUSD rounds a dollar amount to the microdollar the storage column holds,
// or nil when the value does not fit it.
func microUSD(sum *big.Rat) *string {
	value, ok := roundMicroUSD(sum)
	if !ok {
		return nil
	}
	return value
}

// roundMicroUSD rounds to the nearest microdollar and reports whether the result
// fits the numeric(14,6) storage column. The division truncates toward zero, so
// a tie rounds away from zero for a positive sum and toward zero for a negative
// one; a negative rate is accepted upstream, so the asymmetry is reachable.
func roundMicroUSD(sum *big.Rat) (*string, bool) {
	scaled := new(big.Rat).Mul(sum, big.NewRat(1_000_000, 1))
	half := new(big.Int).Quo(scaled.Denom(), big.NewInt(2))
	rounded := new(big.Int).Quo(new(big.Int).Add(scaled.Num(), half), scaled.Denom())
	if rounded.Cmp(big.NewInt(99_999_999_999_999)) > 0 {
		return nil, false
	}
	value := new(big.Rat).SetFrac(rounded, big.NewInt(1_000_000)).FloatString(6)
	return &value, true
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
	parts, ok := Breakdown(base, tiers, u)
	if !ok {
		return nil, false
	}
	sum, priceable := parts.exactTotal()
	if !priceable {
		// A billed component without a rate leaves the total unknown.
		return nil, true
	}
	// Round the exact sum once. The stored total must not move when the split is
	// added, so it never passes through the rounded parts.
	value, ok := roundMicroUSD(sum)
	if !ok {
		return nil, false
	}
	return value, true
}

// Breakdown mirrors Calculate component by component. A component with tokens
// but no applicable rate reports a nil USD, which TotalUSD turns into an
// unknown total, so a caller never sees a partial sum presented as the whole.
func Breakdown(base Prices, tiers []Tier, u Usage) (Parts, bool) {
	if u.Input == nil || u.Output == nil || u.TextInput == nil || u.TextOutput == nil {
		return Parts{}, false
	}
	input, textInput, textOutput, output := *u.Input, *u.TextInput, *u.TextOutput, *u.Output
	count := func(v *int64) int64 {
		if v == nil {
			return 0
		}
		return *v
	}
	cached, write := count(u.Cached), count(u.CacheWrite)
	audioIn, audioOut, reasoning := count(u.AudioIn), count(u.AudioOut), count(u.Reasoning)
	imageIn, cachedImageIn, imageOut := count(u.ImageIn), count(u.CachedImageIn), count(u.ImageOut)
	if textInput < 0 || textOutput < 0 || cached < 0 || write < 0 || audioIn < 0 ||
		audioOut < 0 || reasoning < 0 || output < 0 || imageIn < 0 || cachedImageIn < 0 || imageOut < 0 {
		return Parts{}, false
	}
	prices := tieredPrices(base, tiers, input)
	reasoningPrice := prices.Reasoning
	if reasoningPrice == nil {
		reasoningPrice = prices.Output
	}
	// The cached total is inclusive and cached image input is its image
	// partition; bill only the non-image remainder at the text rate.
	cachedText := cached
	if cachedImageIn > 0 {
		cachedText = max(cached-cachedImageIn, 0)
	}
	return Parts{
		InputText:        partUSD(textInput, prices.Input),
		CachedInput:      partUSD(cachedText, prices.Cached),
		CacheWrite:       partUSD(write, prices.CacheWrite),
		AudioInput:       partUSD(audioIn, prices.AudioIn),
		ImageInput:       partUSD(imageIn, prices.ImageIn),
		CachedImageInput: partUSD(cachedImageIn, prices.CachedImageIn),
		OutputText:       partUSD(textOutput, prices.Output),
		Reasoning:        partUSD(reasoning, reasoningPrice),
		AudioOutput:      partUSD(audioOut, prices.AudioOut),
		ImageOutput:      partUSD(imageOut, prices.ImageOut),
	}, true
}

// partUSD prices one component; a zero-token component is free rather than
// unknown, which is why the caller checks tokens before trusting a nil USD.
// USD is rounded for display; exact keeps the unrounded value the totals use.
func partUSD(tokens int64, price *string) Part {
	if tokens == 0 {
		zero := "0.000000"
		return Part{USD: &zero, exact: new(big.Rat)}
	}
	if price == nil {
		return Part{Tokens: tokens}
	}
	rate, ok := new(big.Rat).SetString(*price)
	if !ok {
		return Part{Tokens: tokens}
	}
	rate.Mul(rate, big.NewRat(tokens, 1_000_000))
	return Part{Tokens: tokens, USD: microUSD(rate), exact: rate}
}

// tieredPrices applies only the highest threshold at or below the prompt size.
func tieredPrices(base Prices, tiers []Tier, input int64) Prices {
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
	return prices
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
