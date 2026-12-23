// Decorative vector artwork stays sharp at every screen size. Colours come
// from the --pr-art-* tokens, so it follows the light and dark themes.
const mesh = (top: number[], bottom: number[], rows: number) =>
  Array.from({ length: rows }, (_, index) => {
    const t = index / (rows - 1);
    const y = top.map((value, i) => value + (bottom[i] - value) * t);
    return `M0 ${y[0]} C140 ${y[1]} 166 ${y[2]} 279 ${y[3]} C398 ${y[4]} 502 ${y[5]} 600 ${y[6]} C682 ${y[7]} 740 ${y[8]} 805 ${y[9]}`;
  });
const backWave = mesh(
  [643, 624, 773, 778, 813, 712, 709, 700, 752, 779],
  [866, 782, 777, 808, 871, 772, 782, 778, 814, 849],
  44,
);
const frontWave = mesh(
  [760, 748, 854, 870, 897, 790, 782, 775, 802, 813],
  [891, 795, 827, 837, 828, 849, 882, 922, 974, 1024],
  48,
);

export function LoginArtwork() {
  return (
    <svg
      className="auth-artwork"
      viewBox="0 0 805 1024"
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id="auth-wave-fill" x1="0" y1="0" x2="0" y2="1">
          <stop style={{ stopColor: "var(--pr-art-wave)" }} stopOpacity=".13" />
          <stop
            offset="1"
            style={{ stopColor: "var(--pr-art-wave-deep)" }}
            stopOpacity=".015"
          />
        </linearGradient>
        <linearGradient id="auth-wave-stroke" x1="0" y1="0" x2="1" y2="0">
          <stop style={{ stopColor: "var(--pr-art-line)" }} stopOpacity=".12" />
          <stop
            offset=".4"
            style={{ stopColor: "var(--pr-art-line)" }}
            stopOpacity=".025"
          />
          <stop
            offset=".75"
            style={{ stopColor: "var(--pr-art-highlight)" }}
            stopOpacity=".16"
          />
          <stop
            offset="1"
            style={{ stopColor: "var(--pr-art-line)" }}
            stopOpacity=".05"
          />
        </linearGradient>
        <linearGradient id="auth-grid-fade" x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="white" stopOpacity="0" />
          <stop offset="1" stopColor="white" stopOpacity=".7" />
        </linearGradient>
        <radialGradient id="auth-marker-glow">
          <stop
            style={{ stopColor: "var(--pr-art-highlight)" }}
            stopOpacity=".4"
          />
          <stop
            offset="1"
            style={{ stopColor: "var(--pr-art-highlight)" }}
            stopOpacity="0"
          />
        </radialGradient>
        <pattern
          id="auth-grid"
          width="63"
          height="64"
          patternUnits="userSpaceOnUse"
        >
          <path
            d="M63 0H0V64"
            fill="none"
            style={{ stroke: "var(--pr-art-line)" }}
            strokeWidth=".7"
            strokeDasharray="2 4"
            opacity=".17"
          />
        </pattern>
        <pattern
          id="auth-dots"
          width="8"
          height="8"
          patternUnits="userSpaceOnUse"
        >
          <circle
            cx="1"
            cy="1"
            r=".65"
            style={{ fill: "var(--pr-art-line)" }}
            opacity=".06"
          />
        </pattern>
        <mask id="auth-grid-mask">
          <rect width="805" height="1024" fill="url(#auth-grid-fade)" />
        </mask>
      </defs>
      <rect
        width="805"
        height="1024"
        fill="url(#auth-grid)"
        mask="url(#auth-grid-mask)"
      />
      <path
        d="M535 701C670 670 726 597 805 557V1024H535Z"
        fill="url(#auth-wave-fill)"
        opacity=".25"
      />
      <path
        d="M535 701C670 670 726 597 805 557"
        fill="none"
        style={{ stroke: "var(--pr-art-line)" }}
        strokeWidth=".6"
        opacity=".45"
      />
      <path d={`${backWave[0]} L805 1024H0Z`} fill="url(#auth-wave-fill)" />
      {backWave.map((d, i) => (
        <path
          key={`back-${i}`}
          d={d}
          fill="none"
          stroke="url(#auth-wave-stroke)"
          strokeWidth=".55"
        />
      ))}
      <path d={`${frontWave[0]} L805 1024H0Z`} fill="url(#auth-wave-fill)" />
      {frontWave.map((d, i) => (
        <path
          key={`front-${i}`}
          d={d}
          fill="none"
          stroke="url(#auth-wave-stroke)"
          strokeWidth=".55"
        />
      ))}
      <path
        d={frontWave[0]}
        fill="none"
        style={{ stroke: "var(--pr-art-highlight)" }}
        strokeWidth=".8"
        opacity=".75"
      />
      <path
        d={backWave[0]}
        fill="none"
        style={{ stroke: "var(--pr-art-line)" }}
        strokeWidth=".65"
        opacity=".7"
      />
      <path
        d={`${backWave[0]} L805 1024H0Z`}
        fill="url(#auth-dots)"
        mask="url(#auth-grid-mask)"
      />
      {[
        { x: 92, y: 754, label: "RELIABLE", end: 858 },
        { x: 254, y: 711, label: "SELF-HOSTED", end: 829 },
        { x: 605, y: 667, label: "OBSERVABLE", end: 810 },
      ].map(({ x, y, label, end }) => (
        <g key={label}>
          <path
            d={`M${x} ${y}V${end}`}
            style={{ stroke: "var(--pr-art-highlight)" }}
            strokeWidth=".8"
            opacity=".5"
          />
          <circle cx={x} cy={y} r="17" fill="url(#auth-marker-glow)" />
          <circle
            cx={x}
            cy={y}
            r="4.2"
            style={{ fill: "var(--pr-art-highlight)" }}
          />
          <text
            x={x + 16}
            y={y + 4}
            style={{ fill: "var(--pr-art-label)" }}
            fontSize="10"
            letterSpacing="2.5"
          >
            {label}
          </text>
        </g>
      ))}
    </svg>
  );
}
