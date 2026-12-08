import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

// Every button in the product is a pill.
//
// It was `rounded-md` — a 6px corner, the shadcn default, which is the corner
// of a 2015 admin panel and the single most "generic template" thing on the
// screen. A fully round button is a decision; a 6px one is what you get when
// nobody made one. The size variants below used to re-state `rounded-md` and
// therefore quietly won over anything set here, which is why changing this in
// one place had to mean deleting it in five.
const buttonVariants = cva(
  // `tap-target`: every size here paints under the 44px thumb floor (xs 24 to
  // lg 40), so on a coarse pointer each button carries the invisible halo that
  // brings its hit area up to the floor. Desktop is untouched — the halo only
  // exists under `pointer: coarse`.
  "tap-target inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full text-sm font-medium transition-all disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90",
        // Compatibility alias: our pre-fusion Button's default variant name.
        // Call sites migrate to "default" over the shell-fusion cycles.
        primary: "bg-primary text-primary-foreground hover:bg-primary/90",
        destructive:
          "bg-destructive text-white hover:bg-destructive/90 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60",
        outline:
          "border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost:
          "hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50",
        link: "text-primary underline-offset-4 hover:underline",
        // A control that reads as the line of text it sits in (a group's
        // name, which folds it): no fill, the surrounding type and colour.
        bare: "bg-transparent text-inherit [font:inherit]",
        // A word in a muted line that does something (a hidden group's name,
        // which shows it again).
        "inline-link":
          "text-inherit [font:inherit] underline-offset-4 hover:text-foreground hover:underline",
        // A word that acts inside a quiet line of small type (a fact's
        // action): the line's size, set apart by weight and ink.
        "inline-action":
          "text-[length:inherit] text-foreground underline-offset-2 hover:underline",
        // A small glyph control that stays out of the way until wanted.
        quiet: "text-muted-foreground hover:bg-muted hover:text-foreground",
      },
      size: {
        default: "h-9 px-4 py-2 has-[>svg]:px-3",
        // Compatibility alias for our pre-fusion "md" size.
        md: "h-9 px-4 py-2 has-[>svg]:px-3",
        xs: "h-6 gap-1 px-2.5 text-xs has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-8 gap-1.5 px-3.5 has-[>svg]:px-2.5",
        lg: "h-10 px-6 has-[>svg]:px-4",
        icon: "size-9 tap-target",
        "icon-xs": "size-6 tap-target [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-8 tap-target",
        "icon-lg": "size-10",
        // No box of its own: as tall as its line, no padding.
        inline: "h-auto gap-2.5 p-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
