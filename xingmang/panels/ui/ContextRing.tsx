interface ContextRingProps {
  /** 0 到 100。还没聊过就没有这个数，画成虚线。 */
  usedPercent: number | null
  size?: number
}

const radius = 7.2
const circumference = 2 * Math.PI * radius

export function ContextRing({ usedPercent, size = 18 }: ContextRingProps) {
  const dash = usedPercent === null ? `${circumference / 12 * .56} ${circumference / 12 * .44}` : undefined
  return (
    <svg className="xm-context-ring" width={size} height={size} viewBox="0 0 18 18" aria-hidden="true">
      <circle cx="9" cy="9" r={radius} fill="none" stroke="var(--ring-track)" strokeWidth="2.4" strokeDasharray={dash} />
      {usedPercent !== null && usedPercent > 0 && (
        <circle
          cx="9"
          cy="9"
          r={radius}
          fill="none"
          stroke={usedPercent >= 80 ? '#d3a452' : '#3a78d0'}
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeDasharray={`${circumference * usedPercent / 100} ${circumference}`}
          transform="rotate(-90 9 9)"
        />
      )}
    </svg>
  )
}
