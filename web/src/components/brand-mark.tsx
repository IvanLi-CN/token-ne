/**
 * The product mark: an S-coil ribbon.
 *
 * The two groups carry the palette themselves (`--primary` / `--accent`), so the
 * mark sits on a surface without a plate and still follows the active theme. The
 * viewBox is the optically tightened square from `web/public/favicon.svg`; the
 * path geometry is shared with `docs/assets/brand/logo.svg`.
 */
const TRANSFORM = "translate(0 371) scale(0.1 -0.1)";

const MAIN_PATHS = [
  "M912 2295 c3 -230 3 -230 68 -262 167 -85 430 -135 998 -193 193 -20 331 -40 397 -58 28 -8 22 -11 -73 -42 -101 -34 -126 -50 -76 -50 57 0 328 -64 443 -105 56 -19 51 -20 89 14 32 30 32 30 32 270 0 240 0 240 -30 261 -100 71 -417 141 -795 175 -38 4 -135 13 -215 22 -80 8 -156 15 -170 15 -142 -2 -594 110 -647 160 -23 22 -23 22 -21 -207z",
  "M960 1844 c-49 -33 -50 -39 -50 -211 0 -163 0 -164 25 -188 77 -71 409 -155 788 -200 458 -54 677 -88 677 -106 0 -23 -293 -69 -439 -69 -122 0 -519 81 -849 174 -123 35 -123 35 -156 15 -41 -24 -46 -47 -46 -217 0 -124 0 -124 30 -152 74 -69 731 -230 941 -230 191 0 469 79 718 205 203 102 191 79 191 358 0 278 7 259 -121 312 -175 71 -418 117 -869 165 -327 35 -551 76 -719 134 -88 31 -89 31 -121 10z",
];

const ACCENT_PATH =
  "M2160 3037 c-194 -86 -275 -118 -454 -179 -473 -159 -717 -255 -778 -306 -58 -49 157 -130 479 -182 141 -23 143 -23 240 -5 121 22 382 108 489 161 l79 39 3 243 c3 266 5 258 -58 229z";

export function BrandMark({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className ? `brand-mark-svg ${className}` : "brand-mark-svg"}
      width={size}
      height={size}
      viewBox="38.8 39.45 292 292"
      aria-hidden="true"
      focusable="false"
    >
      <g className="mark-main" transform={TRANSFORM}>
        {MAIN_PATHS.map((d) => (
          <path key={d.slice(0, 12)} d={d} />
        ))}
      </g>
      <g className="mark-accent" transform={TRANSFORM}>
        <path d={ACCENT_PATH} />
      </g>
    </svg>
  );
}
