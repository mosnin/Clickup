import { getServerUserId } from "@/lib/identity-server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { DashboardSidebar } from "@/components/dashboard/sidebar";
import { EnsureUser } from "@/components/dashboard/ensure-user";
import { ToastProvider } from "@/components/toast";
import { CommandPalette } from "@/components/command-palette";
import { AgentOnlineWatcher } from "@/components/dashboard/agent-online-watcher";
import { NoSupportWidget } from "@/components/dashboard/no-support-widget";
import { RequireBackend } from "@/components/require-backend";
import { SidebarProvider } from "@/components/ui/sidebar";
import { ShellFrame } from "@/components/dashboard/shell-frame";
import { AppearanceProvider } from "@/components/appearance/appearance-provider";
import { FloatingNavToggle } from "@/components/appearance/floating-nav-toggle";
import { SidebarDock } from "@/components/appearance/sidebar-dock";
import { DockSlot } from "@/components/appearance/dock-slot";
import { CustomizeProvider } from "@/components/appearance/customize-provider";
import { MintablePanelsProvider } from "@/components/appearance/mintable-panels";
import { StyleStudio } from "@/components/appearance/style-studio";
import { QueryErrorBoundary } from "@/components/dashboard/query-error-boundary";
import { SHELL_PROVIDER } from "@/lib/shell";
import { PRELOADER_FLAG } from "@/components/preloader/flag";
import { SignInPreloader } from "@/components/preloader/sign-in-preloader";
import { AgentColors } from "@/components/agent-orb/agent-colors";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const userId = await getServerUserId();
  if (!userId) redirect("/sign-in");

  // Read the vendored sidebar's own persistence cookie so the collapsed/
  // expanded state survives a full page load instead of flashing open every
  // time (M3). Name/values must match SIDEBAR_COOKIE_NAME in
  // src/components/ui/sidebar.tsx, which writes "true"/"false" strings.
  const cookieStore = await cookies();
  const sidebarCookie = cookieStore.get("sidebar_state")?.value;
  const defaultOpen = sidebarCookie !== "false";
  // The one-shot flag the sign-in callback sets: play the preloader once.
  const playPreloader = cookieStore.get(PRELOADER_FLAG)?.value === "1";

  // One SidebarProvider for the whole dashboard (DashboardSidebar renders
  // only the <Sidebar>, no provider of its own). The provider wrapper is the
  // window (`.app-slab`): pinned to the viewport with overflow hidden, the nav
  // sitting on it directly. ShellFrame is the column beside it: the view
  // header's slot on the window, then the one inset card the work lives on
  // (`.app-card`), which, not the document, is the scroll container (M1).
  return (
    <RequireBackend>
      {/* Appearance wraps everything: it writes the per-user design tokens
          onto :root, so every surface below it — including the toasts and the
          command palette — renders in the user's own UI. */}
      {/* Toasts wrap appearance, not the other way round: the appearance
          writer needs to be able to say a save failed, and it cannot reach a
          provider mounted below it. */}
      <ToastProvider>
      <SignInPreloader play={playPreloader} />
      <AppearanceProvider>
      <CustomizeProvider>
      {/* Above the page rather than inside it: the studio is a sibling of
          `children`, so a screen offering its built-ins for minting has to
          reach up here to be heard. */}
      <MintablePanelsProvider>
      <AgentColors>
        <SidebarProvider defaultOpen={defaultOpen} className={SHELL_PROVIDER}>
          <EnsureUser />
          <NoSupportWidget />
          <CommandPalette />
          <AgentOnlineWatcher />
          <DashboardSidebar />
          {/* The card clips sideways (`.app-card`): it is the app's real
              scroll container, and without that any too-wide child would let
              the whole "page" pan sideways on mobile. Wide surfaces (tables,
              boards, Gantt) scroll inside their own overflow-x-auto wrappers. */}
          {/* data-mode-surface: the Work half of the Work ⇄ Chat transition.
              The Chat shell tags its own rail and body with the same two
              values, which is what lets the browser morph one shell's
              navigation into the other's instead of cross-fading the whole
              viewport. See the transition block in globals.css. */}
          <ShellFrame data-mode-surface="content">
            <QueryErrorBoundary>{children}</QueryErrorBoundary>
          </ShellFrame>
          {/* The way back to the nav when it is floating and hidden. A
              floating sidebar that can be dismissed with no visible way to
              return is a trap, and the shell's own trigger lives inside the
              page headers — which is exactly what a full-bleed surface
              doesn't have. */}
          <FloatingNavToggle />
          {/* Hold the sidebar for a moment and drag it: dock left, dock
              right, or tear it out to float. The setting IS the drag. */}
          <SidebarDock />
          {/* Dragged to the bottom, the nav stops being a sidebar and becomes
              a dock — a different shape, not the same one rotated. */}
          <DockSlot />
          {/* The inspector. Beside the work, never instead of it. */}
          <StyleStudio />
        </SidebarProvider>
      </AgentColors>
      </MintablePanelsProvider>
      </CustomizeProvider>
      </AppearanceProvider>
      </ToastProvider>
    </RequireBackend>
  );
}
