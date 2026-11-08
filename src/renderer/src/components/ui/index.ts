// Relay UI primitives. Import from here:  import { Button, IconButton, Popover } from '../ui'
//
// Conventions every feature component should follow:
// - Sizes: controls and rows are 28px (sm = 24px); icons are 16px (14px in meta rows), stroke 1.75
//   (set globally by <LucideProvider> in main.tsx, so plain <Folder /> is already right).
// - Radius: surfaces var(--r-surface) 12, controls var(--r-control) 8, small parts var(--r-tiny) 6.
// - Color: text-1/2/3 tokens for text, --accent only for interactive affordances, status colors
//   always next to an icon and a word. No colored left/top borders, no gradient text, no pills.
// - Glass: use .glass.glass--3 only for floating parts you render yourself (the composer bar).
//   Overlays go through Popover/Menu/Select/Dialog/Tooltip, which portal to <body>.
// - Escape: Popover/Menu/Select/Dialog register in a layer stack; only the topmost closes.
//   Use hasOpenLayers() before acting on a global key.

export { Button, IconButton } from './Button'
export type { ButtonProps, ButtonVariant, ButtonSize, IconButtonProps } from './Button'
export { Tooltip } from './Tooltip'
export type { TooltipProps } from './Tooltip'
export { Popover, usePopoverState } from './Popover'
export type { PopoverProps } from './Popover'
export { Menu, MenuItem, MenuSeparator, MenuLabel } from './Menu'
export type { MenuProps, MenuItemProps } from './Menu'
export { Dialog } from './Dialog'
export type { DialogProps } from './Dialog'
export { Switch } from './Switch'
export type { SwitchProps } from './Switch'
export { Slider } from './Slider'
export type { SliderProps } from './Slider'
export { Select } from './Select'
export type { SelectProps, SelectOption } from './Select'
export { Segmented } from './Segmented'
export type { SegmentedProps, SegmentedOption } from './Segmented'
export { TextField, TextArea } from './TextField'
export type { TextFieldProps, TextAreaProps } from './TextField'
export { Spinner } from './Spinner'
export type { SpinnerProps } from './Spinner'
export { Kbd, Badge, StatusDot, Chip, EmptyState, ScrollArea, Field, Separator } from './Display'
export type { KbdProps, BadgeProps, Tone, StatusDotProps, ChipProps, EmptyStateProps, ScrollAreaProps, FieldProps } from './Display'
export { hasOpenLayers, hasModalLayer, useLayer } from './layers'
export { cx, mergeRefs, nextId, computePosition, cssZoom } from './utils'
export type { Placement, Align } from './utils'
