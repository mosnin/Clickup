// The Work shell's own class strings, in one place.
//
// They were written out twice — once in `app/dashboard/layout.tsx` and once in
// `tests/ui/design/home-app.tsx`, the harness the design gallery renders — and
// the two drifted the moment one of them changed. That is not a cosmetic
// problem: the gallery is the only place anybody LOOKS at this product, and a
// gallery rendering a shell nobody ships reports a design that does not exist.
// It cost a whole round of "the canvas is white" versus "the canvas is tinted",
// because both were true, of different files.
//
// `layout.tsx` is a Next.js route segment file and may not export anything but
// its default and the framework's own metadata hooks, so the constants live
// here rather than there.

/**
 * The column beside the nav: the view header's slot on the window, then the
 * card. `.app-frame` (globals.css) is a flex column the height of the window.
 * It carries `data-mode-surface="content"` in the layout, so the header and
 * the card move together in the Work and Chat transition.
 */
export const SHELL_INSET = "app-frame min-w-0";

/**
 * The scroll container, and the one card the work lives on.
 *
 * `.app-card` (globals.css) insets it from the window, gives it the hairline,
 * the lit top edge and the concentric corner, and makes it, not the
 * document, what scrolls. `bg-background`: the card is one value step above
 * the window (`--color-page`) in both themes.
 */
export const SHELL_CARD = "app-card min-w-0 overscroll-x-contain bg-background";

/**
 * The provider wrapper — and the window itself.
 *
 * `.app-slab` (globals.css) is the window: `--color-page`, pinned to the
 * viewport with its own overflow hidden. The nav sits on it directly; the
 * card sits on it inset.
 */
export const SHELL_PROVIDER = "app-slab flex";

/**
 * The gutter every dashboard page is drawn inside.
 *
 * 24px on a wide card (the measured view-header inset), 16px on a phone.
 * A screen's second row (`.ui-view-band`) cancels it to run edge to edge
 * across the top of the card.
 */
export const SHELL_PAGE = "w-full px-4 pb-10 pt-6 sm:px-6";
