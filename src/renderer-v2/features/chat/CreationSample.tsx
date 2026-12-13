import { memo, useId } from 'react'
import type { ChatMode } from './state'

// 三个小样共用主题里的纸、墨和星芒金。每个实例单独引用自己的渐变，避免多窗口预览串色。
export const CreationSample = memo(function CreationSample({ mode }: { mode: ChatMode }) {
  const id = useId()
  const sky = `url(#${id}-sky)`
  const light = `url(#${id}-light)`
  return <svg className="chat-mode-art" viewBox="0 0 200 112" fill="none" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id={`${id}-sky`} x2=".22" y2="1">
        <stop stopColor="var(--sample-night)" />
        <stop offset=".6" stopColor="var(--sample-sky)" />
        <stop offset="1" stopColor="var(--sample-sun)" />
      </linearGradient>
      <linearGradient id={`${id}-light`} x2="1" y2=".7">
        <stop stopColor="var(--sample-paper)" />
        <stop offset="1" stopColor="var(--sample-sun)" />
      </linearGradient>
    </defs>
    {mode === 'image' ? <>
      <g transform="rotate(-13 100 52)">
        <rect x="42" y="14" width="104" height="74" rx="6" fill="var(--sample-sky)" opacity=".42" />
        <rect x="42" y="14" width="104" height="74" rx="6" stroke="var(--info)" strokeOpacity=".4" />
      </g>
      <g className="chat-sample-front">
        <g transform="rotate(5 100 59)">
          <rect x="51" y="21" width="104" height="74" rx="6" fill={sky} />
          <circle cx="121" cy="53" r="16" fill={light} />
          <path d="M51 72 74 49l5 4 13-9 25 29 20-11 18 7v18H51Z" fill="var(--sample-night)" opacity=".58" />
          <path d="m64 59 10-10 5 4 13-9 15 17-16-11-13 9-5-4Z" fill="var(--sample-paper)" opacity=".75" />
          <path d="M51 60q20 2 44 20 11-4 27-4l33-14v27q0 6-6 6H57q-6 0-6-6Z" fill="var(--sample-ink)" />
          <path d="M88 95q-4-6 21-11t0-10l12-2q-14 4-3 6t-8 10q-10 4-6 7" fill={light} opacity=".85" />
          <rect x="51" y="21" width="104" height="74" rx="6" stroke="var(--sample-paper)" strokeOpacity=".55" />
        </g>
        <path d="M40 42V22h20M147 91h20V71" stroke="var(--gold)" strokeWidth="2.5" strokeLinecap="round" />
      </g>
    </> : mode === 'video' ? <>
      {[0, 1, 2].map((frame) => <g key={frame} transform={`translate(${20 + frame * 54} 27)`} opacity={frame === 1 ? 1 : .75}>
        <rect width="50" height="48" rx="4" fill={sky} />
        <circle cx={30 - frame * 5} cy={25 - frame * 5} r="9" fill={light} />
        <path d={`M0 34 16 ${24 + frame * 2} 28 32 50 ${29 - frame * 3}v11H0Z`} fill="var(--sample-night)" opacity=".55" />
        <path d="M0 32q18 10 50-1v13q0 4-4 4H4q-4 0-4-4Z" fill="var(--sample-ink)" />
        <path d="M6 42h38" stroke="var(--sample-paper)" strokeWidth="2" strokeDasharray="3 4" opacity=".36" />
      </g>)}
      <path d="M20 87h158" stroke="var(--info)" opacity=".4" />
      <path d="M25 84v6m6-4v2m6-9v16m6-12v8m6-3v-2m6-4v10m6-7v4m6-3v2m6-8v14m6-11v8m6-6v4m6-7v10m6-12v14m6-10v6m6-5v4m6-7v10m6-13v16m6-11v6m6-7v8m6-2v-2m6-5v12m6-10v8m6-6v4m6-9v14m6-11v8" stroke="var(--info)" strokeWidth="2" strokeLinecap="round" opacity=".76" />
      <g className="chat-sample-front">
        <path d="M117 16h10v6l-5 5-5-5zM122 24v75" stroke="var(--gold)" strokeWidth="2" fill="var(--gold)" />
        <path d="M94 39v19l15-9.5Z" stroke="var(--sample-ink)" strokeWidth="3" strokeLinejoin="round" paintOrder="stroke" fill="var(--sample-paper)" />
      </g>
    </> : <>
      <path d="M38 26q0-9 9-9h77q9 0 9 9v19q0 9-9 9H59L39 65Z" fill="var(--sample-sky)" opacity=".38" />
      <path d="M51 30h63M51 40h39" stroke="var(--info)" strokeLinecap="round" strokeWidth="4" />
      <g className="chat-sample-front">
        <path d="M70 53q0-9 9-9h73q10 0 10 9v43l-18-12H79q-9 0-9-9Z" stroke="var(--gold)" fill={light} />
        <path d="M84 58h60m-60 11h40" stroke="var(--sample-ink)" strokeWidth="4" strokeLinecap="round" opacity=".75" />
        <path d="M50 65c1 12 3 15 14 17-11 2-13 5-14 17-1-12-3-15-14-17 11-2 13-5 14-17Z" fill="var(--gold)" />
        <path d="M28 92q-1-7 16-15m13-1q20-7 15 1-4 6-20 12t-24 3Z" stroke="var(--gold)" strokeLinecap="round" />
      </g>
    </>}
  </svg>
})
