const bulbColors = ['#ff6a55', '#ffd061', '#59d596', '#6db4ff', '#ff9bd2'] as const
const anchors = [-14, 214, 452, 700, 934, 1080] as const

interface Bulb {
  x: number
  y: number
  tilt: number
  colorIndex: number
  delay: number
}

export function buildLightString(): { wire: string; bulbs: Bulb[] } {
  const bulbs: Bulb[] = []
  let wire = ''
  for (let index = 0; index < anchors.length - 1; index += 1) {
    const from = anchors[index]
    const to = anchors[index + 1]
    const middle = (from + to) / 2
    const depth = (38 + index % 2 * 14) * 2
    wire += `M${from} -4Q${middle} ${depth} ${to} -4`
    const count = Math.round((to - from) / 44)
    for (let step = 1; step < count; step += 1) {
      const t = step / count
      const u = 1 - t
      bulbs.push({
        x: u * u * from + 2 * t * u * middle + t * t * to,
        y: u * u * -4 + 2 * t * u * depth + t * t * -4,
        tilt: (t - .5) * -26,
        colorIndex: bulbs.length % bulbColors.length,
        delay: -(bulbs.length * .37 % 2.6),
      })
    }
  }
  return { wire, bulbs }
}

const lightString = buildLightString()

export function ChristmasLights() {
  return (
    <svg className="home-decoration" viewBox="0 0 1196 90">
      <defs>
        {bulbColors.map((color, index) => (
          <radialGradient key={color} id={`home-bulb-${index}`}>
            <stop offset="0" stopColor={color} stopOpacity=".75" />
            <stop offset=".45" stopColor={color} stopOpacity=".22" />
            <stop offset="1" stopColor={color} stopOpacity="0" />
          </radialGradient>
        ))}
      </defs>
      <path d={lightString.wire} fill="none" stroke="#3d5688" strokeWidth="1.8" />
      {lightString.bulbs.map((bulb, index) => (
        <g key={index} transform={`translate(${bulb.x.toFixed(1)} ${bulb.y.toFixed(1)}) rotate(${bulb.tilt.toFixed(0)})`}>
          <circle className="home-bulb-glow" style={{ animationDelay: `${bulb.delay.toFixed(2)}s` }} cy="13" r="21" fill={`url(#home-bulb-${bulb.colorIndex})`} />
          <rect x="-3.2" y="0" width="6.4" height="6" rx="1.6" fill="#24385c" />
          <path d="M0 5.4C5.2 5.4 6.6 10 5.8 13.6C5 17.4 1.6 21.4 0 21.4C-1.6 21.4 -5 17.4 -5.8 13.6C-6.6 10 -5.2 5.4 0 5.4Z" fill={bulbColors[bulb.colorIndex]} />
          <path d="M-2.9 9.4C-3.6 11.4 -3.2 13.4 -2.4 15" stroke="#fff" strokeOpacity=".75" strokeWidth="1.3" fill="none" strokeLinecap="round" />
        </g>
      ))}
    </svg>
  )
}

const lanterns = [
  { x: 62, length: 62, scale: 1 },
  { x: 136, length: 16, scale: .66 },
  { x: 1130, length: 86, scale: 1 },
  { x: 1052, length: 28, scale: .62 },
] as const

export function Lanterns() {
  return (
    <svg className="home-decoration" viewBox="0 0 1196 420">
      <defs>
        <radialGradient id="home-lantern-body" cx=".5" cy=".55">
          <stop offset="0" stopColor="#ffb35c" /><stop offset=".38" stopColor="#f4502f" /><stop offset="1" stopColor="#b3121a" />
        </radialGradient>
        <radialGradient id="home-lantern-glow">
          <stop offset="0" stopColor="#ffab54" stopOpacity=".55" /><stop offset="1" stopColor="#ffab54" stopOpacity="0" />
        </radialGradient>
      </defs>
      {lanterns.map(({ x, length, scale }, index) => (
        <g key={x} className="home-lantern" style={{ transformOrigin: `${x}px 0`, animationDelay: `${-index * 1.3}s` }}>
          <line x1={x} y1="0" x2={x} y2={length} stroke="#ffd58a" strokeWidth="1.4" />
          <g transform={`translate(${x} ${length}) scale(${scale})`}>
            <circle cy="38" r="86" fill="url(#home-lantern-glow)" />
            <rect x="-15" y="0" width="30" height="8" rx="3" fill="#e2a33c" />
            <ellipse cy="40" rx="45" ry="35" fill="url(#home-lantern-body)" />
            {[30, 15].map((radius) => <ellipse key={radius} cy="40" rx={radius} ry="35" fill="none" stroke="#ffcf86" strokeOpacity=".5" strokeWidth="1.3" />)}
            <line y1="5" y2="75" stroke="#ffcf86" strokeOpacity=".5" strokeWidth="1.3" />
            <rect x="-15" y="72" width="30" height="8" rx="3" fill="#e2a33c" />
            {[-8, -4, 0, 4, 8].map((offset) => <line key={offset} x1={offset} y1="80" x2={offset * 1.25} y2={112 - Math.abs(offset)} stroke="#ffb14a" strokeWidth="1.7" strokeLinecap="round" />)}
          </g>
        </g>
      ))}
    </svg>
  )
}
