package cost

import "testing"

func TestCalculateUnknownAndFree(t *testing.T) {
	one := int64(1)
	cost, ok := Calculate(Prices{}, nil, Usage{TextInput: &one, TextOutput: &one, Input: &one, Output: &one})
	if !ok || cost != nil {
		t.Fatalf("unknown pricing: %v %v", cost, ok)
	}
	zero := "0"
	cost, ok = Calculate(Prices{Input: &zero, Cached: &zero, Output: &zero}, nil,
		Usage{TextInput: &one, TextOutput: &one, Input: &one, Output: &one})
	if !ok || cost == nil || *cost != "0.000000" {
		t.Fatalf("free model: %v %v", cost, ok)
	}
	input, cached, output := int64(10), int64(5), int64(10)
	textInput := int64(5)
	a, b, c := "1", "0.5", "2"
	cost, ok = Calculate(Prices{Input: &a, Cached: &b, Output: &c}, nil,
		Usage{TextInput: &textInput, TextOutput: &output, Input: &input, Cached: &cached, Output: &output})
	if !ok || cost == nil || *cost != "0.000028" {
		t.Fatalf("priced usage: %v %v", cost, ok)
	}
	cost, ok = Calculate(Prices{Input: &a, Cached: &b, Output: &c}, nil,
		Usage{TextInput: &textInput, TextOutput: &output, Output: &output})
	if !ok || cost != nil {
		t.Fatalf("missing input tokens: %v %v", cost, ok)
	}
	cost, ok = Calculate(Prices{Input: &a, Cached: &b, Output: &c}, nil,
		Usage{TextInput: &textInput, TextOutput: &output, Input: &input})
	if !ok || cost != nil {
		t.Fatalf("missing output tokens: %v %v", cost, ok)
	}
}

// TestCalculateRequiresExplicitTextDimensions pins the deliberate break from
// deriving the text dimensions by subtraction: a usage without them is
// unpriceable even when the detail counters would make a subtraction possible.
func TestCalculateRequiresExplicitTextDimensions(t *testing.T) {
	input, cached, output := int64(10), int64(5), int64(10)
	a, b, c := "1", "0.5", "2"
	prices := Prices{Input: &a, Cached: &b, Output: &c}

	if cost, ok := Calculate(prices, nil, Usage{Input: &input, Cached: &cached, Output: &output}); ok || cost != nil {
		t.Fatalf("usage without text dimensions must be unpriceable: %v %v", cost, ok)
	}

	// A fully cached prompt reports zero text tokens next to the cache reads;
	// only the cached rate may bill.
	zero, hundred := int64(0), int64(100)
	cost, ok := Calculate(prices, nil,
		Usage{TextInput: &zero, TextOutput: &zero, Input: &hundred, Cached: &hundred, Output: &zero})
	if !ok || cost == nil || *cost != "0.000050" {
		t.Fatalf("fully cached prompt: %v %v", cost, ok)
	}

	// A negative dimension is a caller bug, not a priceable usage.
	negative := int64(-1)
	if cost, ok = Calculate(prices, nil,
		Usage{TextInput: &negative, TextOutput: &output, Input: &input, Cached: &cached, Output: &output}); ok || cost != nil {
		t.Fatalf("negative text input must be unpriceable: %v %v", cost, ok)
	}
}

// TestCalculateDimensionsAndTiers covers the dimensions providers actually
// bill: cache writes, audio tokens and long-context tiers.
func TestCalculateDimensionsAndTiers(t *testing.T) {
	inputPrice, cachedPrice, writePrice := "3", "0.3", "3.75"
	audioIn, audioOut, outputPrice := "6", "12", "15"

	// Cache writes bill at their own rate.
	input, write, output := int64(1000), int64(200), int64(100)
	textIn, textOut := int64(800), int64(100)
	profile := Prices{Input: &inputPrice, Cached: &cachedPrice, CacheWrite: &writePrice, Output: &outputPrice}
	got, ok := Calculate(profile, nil,
		Usage{TextInput: &textIn, TextOutput: &textOut, Input: &input, CacheWrite: &write, Output: &output})
	if !ok || got == nil {
		t.Fatalf("cache write cost: %v %v", got, ok)
	}
	// 800*3 + 200*3.75 + 100*15 = 2400 + 750 + 1500 = 4650 microdollars
	if *got != "0.004650" {
		t.Fatalf("cache write cost = %s", *got)
	}

	// Audio tokens bill at audio rates; the text dimensions use text rates.
	audioInTokens, audioOutTokens := int64(400), int64(40)
	audioProfile := Prices{Input: &inputPrice, AudioIn: &audioIn, AudioOut: &audioOut, Output: &outputPrice}
	audioTextIn, audioTextOut := int64(600), int64(60)
	got, ok = Calculate(audioProfile, nil, Usage{
		TextInput: &audioTextIn, TextOutput: &audioTextOut,
		Input: &textIn, AudioIn: &audioInTokens, Output: &textOut, AudioOut: &audioOutTokens,
	})
	if !ok || got == nil {
		t.Fatalf("audio cost: %v %v", got, ok)
	}
	// 600*3 + 400*6 + 60*15 + 40*12 = 1800+2400+900+480 = 5580
	if *got != "0.005580" {
		t.Fatalf("audio cost = %s", *got)
	}

	// A context tier replaces the base rates above its threshold.
	bigInput, bigOutput := int64(250_000), int64(1_000)
	tierInput, tierOutput := "4", "18"
	got, ok = Calculate(Prices{Input: &inputPrice, Output: &outputPrice},
		[]Tier{{ThresholdTokens: 200_000, Input: &tierInput, Output: &tierOutput}},
		Usage{TextInput: &bigInput, TextOutput: &bigOutput, Input: &bigInput, Output: &bigOutput})
	if !ok || got == nil {
		t.Fatalf("tier cost: %v %v", got, ok)
	}
	// 250000*4 + 1000*18 = 1,018,000 microdollars
	if *got != "1.018000" {
		t.Fatalf("tier cost = %s", *got)
	}

	// Below the threshold the base rates apply.
	small := int64(1000)
	got, ok = Calculate(Prices{Input: &inputPrice, Output: &outputPrice},
		[]Tier{{ThresholdTokens: 200_000, Input: &tierInput, Output: &tierOutput}},
		Usage{TextInput: &small, TextOutput: &small, Input: &small, Output: &small})
	if !ok || got == nil || *got != "0.018000" {
		t.Fatalf("base cost = %v %v", got, ok)
	}
}

// TestCalculateReasoningRate covers providers that price reasoning tokens
// separately from completion tokens.
func TestCalculateReasoningRate(t *testing.T) {
	input := int64(1000)
	output := int64(1000)
	textOutput := int64(600)
	reasoning := int64(400)
	in, out, reason := "1", "1.2", "4"
	got, ok := Calculate(Prices{Input: &in, Output: &out, Reasoning: &reason}, nil,
		Usage{TextInput: &input, TextOutput: &textOutput, Input: &input, Output: &output, Reasoning: &reasoning})
	if !ok || got == nil {
		t.Fatalf("reasoning cost: %v %v", got, ok)
	}
	// 1000*1 + 600*1.2 + 400*4 = 1000+720+1600 = 3320 microdollars
	if *got != "0.003320" {
		t.Fatalf("reasoning cost = %s", *got)
	}

	// Without a separate reasoning rate the output rate applies.
	got, ok = Calculate(Prices{Input: &in, Output: &out}, nil,
		Usage{TextInput: &input, TextOutput: &textOutput, Input: &input, Output: &output, Reasoning: &reasoning})
	if !ok || got == nil || *got != "0.002200" {
		t.Fatalf("reasoning-as-output cost = %v %v", got, ok)
	}
}

// TestCalculateImageDimensions pins the image rates as independent dimensions:
// they never fall back to a text rate, and a nonzero image dimension without
// its own rate leaves the cost unknown instead of zero.
func TestCalculateImageDimensions(t *testing.T) {
	textIn, textOut := int64(100), int64(50)
	imageIn, cachedImageIn, imageOut := int64(1000), int64(200), int64(300)
	input, output := int64(1300), int64(350)
	in, out := "1", "2"
	imageRate, cachedImageRate, imageOutRate := "10", "2", "40"
	prices := Prices{Input: &in, Output: &out, ImageIn: &imageRate, CachedImageIn: &cachedImageRate, ImageOut: &imageOutRate}
	usage := Usage{
		TextInput: &textIn, TextOutput: &textOut, Input: &input, Output: &output,
		ImageIn: &imageIn, CachedImageIn: &cachedImageIn, ImageOut: &imageOut,
	}
	// 100*1 + 50*2 + 1000*10 + 200*2 + 300*40 = 22600 microdollars.
	got, ok := Calculate(prices, nil, usage)
	if !ok || got == nil || *got != "0.022600" {
		t.Fatalf("image cost = %v %v", got, ok)
	}

	for _, tc := range []struct {
		name   string
		prices Prices
	}{
		{"missing image input rate", Prices{Input: &in, Output: &out, CachedImageIn: &cachedImageRate, ImageOut: &imageOutRate}},
		{"missing cached image rate", Prices{Input: &in, Output: &out, ImageIn: &imageRate, ImageOut: &imageOutRate}},
		{"missing image output rate", Prices{Input: &in, Output: &out, ImageIn: &imageRate, CachedImageIn: &cachedImageRate}},
		{"no image rates at all", Prices{Input: &in, Output: &out}},
	} {
		cost, ok := Calculate(tc.prices, nil, usage)
		if !ok || cost != nil {
			t.Fatalf("%s: cost = %v %v, want unknown cost and priceable usage", tc.name, cost, ok)
		}
	}

	// Zero image usage never needs an image rate.
	zero := int64(0)
	cost, ok := Calculate(Prices{Input: &in, Output: &out}, nil,
		Usage{TextInput: &textIn, TextOutput: &textOut, Input: &input, Output: &output,
			ImageIn: &zero, CachedImageIn: &zero, ImageOut: &zero})
	if !ok || cost == nil || *cost != "0.000200" {
		t.Fatalf("zero image usage: %v %v", cost, ok)
	}

	// A negative image counter is a caller bug, not a priceable usage.
	negative := int64(-1)
	if cost, ok := Calculate(prices, nil,
		Usage{TextInput: &textIn, TextOutput: &textOut, Input: &input, Output: &output, ImageIn: &negative}); ok || cost != nil {
		t.Fatalf("negative image input must be unpriceable: %v %v", cost, ok)
	}
}

// Cached image tokens are a partition of the inclusive cached input. They must
// bill once at the cached image rate, not again at the text cached rate.
func TestCalculateCachedImageIsNotChargedTwice(t *testing.T) {
	textIn, textOut := int64(30), int64(0)
	input, output := int64(100), int64(0)
	cached, cachedImage, imageIn := int64(20), int64(10), int64(50)
	in, cachedRate, cachedImageRate := "1", "3", "2"
	imageRate := "10"
	out := "2"
	got, ok := Calculate(Prices{
		Input: &in, Cached: &cachedRate, Output: &out,
		ImageIn: &imageRate, CachedImageIn: &cachedImageRate,
	}, nil, Usage{
		TextInput: &textIn, TextOutput: &textOut, Input: &input, Output: &output,
		Cached: &cached, CachedImageIn: &cachedImage, ImageIn: &imageIn,
	})
	// 30*1 + 10*3 + 50*10 + 10*2 = 580 microdollars.
	if !ok || got == nil || *got != "0.000580" {
		t.Fatalf("cached image cost = %v %v", got, ok)
	}
}

func TestCalculateCachedImageBeyondCachedTotalStaysImageOnly(t *testing.T) {
	textIn, textOut := int64(30), int64(0)
	input, output := int64(100), int64(0)
	cached, cachedImage, imageIn := int64(20), int64(26), int64(50)
	in, cachedRate, cachedImageRate := "1", "3", "2"
	imageRate := "10"
	out := "2"
	got, ok := Calculate(Prices{
		Input: &in, Cached: &cachedRate, Output: &out,
		ImageIn: &imageRate, CachedImageIn: &cachedImageRate,
	}, nil, Usage{
		TextInput: &textIn, TextOutput: &textOut, Input: &input, Output: &output,
		Cached: &cached, CachedImageIn: &cachedImage, ImageIn: &imageIn,
	})
	// 30*1 + 50*10 + 26*2 = 582 microdollars; no base cached input is billed as text.
	if !ok || got == nil || *got != "0.000582" {
		t.Fatalf("overflowing cached image cost = %v %v", got, ok)
	}
}

// TestCalculateImageTierOverlay covers tiers that only override some image
// rates: the unset dimensions keep the base image rates.
func TestCalculateImageTierOverlay(t *testing.T) {
	textIn, textOut := int64(0), int64(0)
	imageIn, cachedImageIn, imageOut := int64(1000), int64(100), int64(200)
	input, output := int64(1100), int64(200)
	base, out := "1", "2"
	imageRate, cachedImageRate, imageOutRate := "10", "2", "40"
	tierImageRate := "20"
	got, ok := Calculate(Prices{
		Input: &base, Output: &out,
		ImageIn: &imageRate, CachedImageIn: &cachedImageRate, ImageOut: &imageOutRate,
	}, []Tier{{ThresholdTokens: 1000, ImageIn: &tierImageRate}}, Usage{
		TextInput: &textIn, TextOutput: &textOut, Input: &input, Output: &output,
		ImageIn: &imageIn, CachedImageIn: &cachedImageIn, ImageOut: &imageOut,
	})
	if !ok || got == nil {
		t.Fatalf("image tier cost: %v %v", got, ok)
	}
	// 1000*20 + 100*2 + 200*40 = 28200 microdollars.
	if *got != "0.028200" {
		t.Fatalf("image tier cost = %s", *got)
	}
}

// TestBreakdownPartsAreRoundedPerComponent pins the display contract: each
// component is rounded to the microdollar on its own, while the stored total is
// the exact sum rounded once. The parts can therefore sit a few microdollars
// away from the total, and TestCalculateRoundsTheExactSumOnce is the case where
// they do; this fixture has no drift, which is why both read 0.000275 here.
func TestBreakdownPartsAreRoundedPerComponent(t *testing.T) {
	textIn, textOut := int64(80), int64(416)
	input, cached, output := int64(256), int64(176), int64(416)
	rateIn, rateCached, rateOut := "0.15", "0.075", "0.6"
	prices := Prices{Input: &rateIn, Cached: &rateCached, Output: &rateOut}
	usage := Usage{TextInput: &textIn, TextOutput: &textOut, Input: &input, Cached: &cached, Output: &output}

	parts, ok := Breakdown(prices, nil, usage)
	if !ok {
		t.Fatal("breakdown refused a priceable usage")
	}
	// 80*0.15 + 176*0.075 + 416*0.6 = 274.8 microdollars.
	if parts.InputText.USD == nil || *parts.InputText.USD != "0.000012" {
		t.Fatalf("input text part = %v", parts.InputText.USD)
	}
	if parts.CachedInput.Tokens != 176 || parts.CachedInput.USD == nil || *parts.CachedInput.USD != "0.000013" {
		t.Fatalf("cached part = %+v", parts.CachedInput)
	}
	if parts.OutputText.USD == nil || *parts.OutputText.USD != "0.000250" {
		t.Fatalf("output text part = %v", parts.OutputText.USD)
	}
	total, ok := Calculate(prices, nil, usage)
	if !ok || total == nil || *total != "0.000275" {
		t.Fatalf("total = %v %v, want 0.000275", total, ok)
	}
	if got := parts.TotalUSD(); got == nil || *got != "0.000275" {
		t.Fatalf("parts total = %v, want 0.000275", got)
	}
}

// TestCalculateRoundsTheExactSumOnce pins the invariant every stored cost
// depends on: the total is the exact sum rounded once, not the sum of the
// rounded components. One token in and three out at 0.15/mtok is exactly 0.6
// microdollars, which rounds to 1; each component on its own rounds to 0, so a
// split-then-add total would report 0.000000 and move a stored cost.
func TestCalculateRoundsTheExactSumOnce(t *testing.T) {
	textIn, textOut := int64(1), int64(3)
	in, out := int64(1), int64(3)
	rate := "0.15"
	prices := Prices{Input: &rate, Output: &rate}
	usage := Usage{TextInput: &textIn, TextOutput: &textOut, Input: &in, Output: &out}

	parts, ok := Breakdown(prices, nil, usage)
	if !ok {
		t.Fatal("breakdown refused a priceable usage")
	}
	if parts.InputText.USD == nil || *parts.InputText.USD != "0.000000" {
		t.Fatalf("input text part = %v", parts.InputText.USD)
	}
	if parts.OutputText.USD == nil || *parts.OutputText.USD != "0.000000" {
		t.Fatalf("output text part = %v", parts.OutputText.USD)
	}
	if got := parts.TotalUSD(); got == nil || *got != "0.000001" {
		t.Fatalf("parts total = %v, want the once-rounded 0.000001", got)
	}
	total, ok := Calculate(prices, nil, usage)
	if !ok || total == nil || *total != "0.000001" {
		t.Fatalf("total = %v %v, want 0.000001", total, ok)
	}
}

// TestCalculateRejectsACostBeyondTheStorageColumn pins the boolean the ingest,
// recalc and attribution callers read as a hard failure. An out-of-range cost
// must not come back as merely unknown, or the event is stored costless instead
// of rejected.
func TestCalculateRejectsACostBeyondTheStorageColumn(t *testing.T) {
	tokens := int64(2_000_000)
	rate := "99999999.999999"
	prices := Prices{Input: &rate, Output: &rate}
	usage := Usage{TextInput: &tokens, TextOutput: &tokens, Input: &tokens, Output: &tokens}
	total, ok := Calculate(prices, nil, usage)
	if ok || total != nil {
		t.Fatalf("out-of-range cost = %v %v, want nil false", total, ok)
	}
}

// TestBreakdownUnpriceableComponentIsNil covers the guard: a component with
// tokens but no rate must not be reported as a zero-dollar part.
func TestBreakdownUnpriceableComponentIsNil(t *testing.T) {
	textIn, textOut := int64(10), int64(10)
	input, output, write := int64(10), int64(10), int64(500)
	rate := "1"
	parts, ok := Breakdown(Prices{Input: &rate, Output: &rate}, nil, Usage{
		TextInput: &textIn, TextOutput: &textOut, Input: &input, Output: &output, CacheWrite: &write,
	})
	if !ok {
		t.Fatal("breakdown refused a structurally valid usage")
	}
	if parts.CacheWrite.USD != nil {
		t.Fatalf("rate-less cache write reported as %v", *parts.CacheWrite.USD)
	}
	if parts.CacheWrite.Tokens != 500 {
		t.Fatalf("cache write tokens = %d", parts.CacheWrite.Tokens)
	}
	if parts.TotalUSD() != nil {
		t.Fatal("total stayed known despite an unpriced component")
	}
}
