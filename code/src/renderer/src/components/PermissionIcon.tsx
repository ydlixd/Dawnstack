import type { RunModeKey } from '@shared/modes'

/**
 * 权限模式图标（盾牌 + 对勾 / 编辑 / 感叹号）。
 * 图形语义与 DeepSeek Harness 的权限预设一致：仅可查看、工作区内修改、完全权限。
 */
export function PermissionIcon({
  mode,
  size = 16,
  strokeWidth = 1.3,
  className
}: {
  mode: RunModeKey
  size?: number
  strokeWidth?: number
  className?: string
}): React.JSX.Element {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth,
    className,
    'aria-hidden': true
  } as const

  if (mode === 'read-only') {
    return (
      <svg {...common}>
        <path vectorEffect="non-scaling-stroke" d="M5.08545 8.13775L7.18455 10.2368C7.26636 10.3187 7.4003 10.3142 7.47649 10.2271L11.5148 5.61194" />
        <path vectorEffect="non-scaling-stroke" d="M6.59624 2.14853C7.50155 1.80917 8.49914 1.80919 9.40444 2.14859L14 4V7.11961C14 11.6089 10.5565 13.5975 8.00035 14.5779C5.44423 13.5975 2 11.6089 2 7.11961V4L6.59624 2.14853Z" strokeLinejoin="round" />
      </svg>
    )
  }
  if (mode === 'workspace-write') {
    return (
      <svg {...common}>
        <path vectorEffect="non-scaling-stroke" d="M14 6.68994V4L9.40444 2.14859C8.49914 1.80919 7.50155 1.80917 6.59624 2.14853L2 4V7.11961C2 11.6089 5.44423 13.5975 8.00035 14.5779C8.404 14.4231 8.8303 14.2432 9.264 14.035" strokeLinejoin="round" />
        <path vectorEffect="non-scaling-stroke" d="M5.5 6.5H10.5M5.5 10H8.5" />
        <path vectorEffect="non-scaling-stroke" d="M10.37865 13.47795L14.23015 8.23882M12.5 13H15.5" />
      </svg>
    )
  }
  return (
    <svg {...common}>
      <path vectorEffect="non-scaling-stroke" d="M6.59624 2.14853C7.50155 1.80917 8.49914 1.80919 9.40444 2.14859L14 4V7.11961C14 11.6089 10.5565 13.5975 8.00035 14.5779C5.44423 13.5975 2 11.6089 2 7.11961V4L6.59624 2.14853Z" strokeLinejoin="round" />
      <path vectorEffect="non-scaling-stroke" d="M8 4.5V10" />
      <path vectorEffect="non-scaling-stroke" d="M8 11V12" />
    </svg>
  )
}
