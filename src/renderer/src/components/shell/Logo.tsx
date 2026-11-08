import { useId } from 'react'

/** The Relay mark (same drawing as build/logo.svg, the app icon). */
export function Logo({ size = 18, className }: { size?: number; className?: string }) {
  // ids must be unique per instance or the second logo on a page loses its gradients
  const id = useId()
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 256 256" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}t`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#1c1640" />
          <stop offset="1" stopColor="#08061a" />
        </linearGradient>
        <linearGradient id={`${id}b`} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="#8b5cf6" />
          <stop offset="1" stopColor="#f472b6" />
        </linearGradient>
      </defs>
      <rect x="12" y="12" width="232" height="232" rx="56" fill={`url(#${id}t)`} />
      <path d="M56 172 C56 98 98 56 172 56" fill="none" stroke={`url(#${id}b)`} strokeWidth="8" strokeLinecap="round" strokeOpacity="0.35" />
      <path d="M82 174 C82 118 118 82 174 82" fill="none" stroke={`url(#${id}b)`} strokeWidth="20" strokeLinecap="round" />
      <circle cx="82" cy="174" r="22" fill="#8b5cf6" />
      <circle cx="174" cy="82" r="22" fill="#f472b6" />
      <circle cx="82" cy="174" r="8" fill="#08061a" />
      <circle cx="174" cy="82" r="8" fill="#08061a" />
    </svg>
  )
}
