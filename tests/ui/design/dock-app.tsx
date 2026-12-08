import { createRoot } from "react-dom/client";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { ToastProvider } from "@/components/toast";
import { AppearanceProvider } from "@/components/appearance/appearance-provider";
import { CustomizeProvider } from "@/components/appearance/customize-provider";
import { DashboardSidebar } from "@/components/dashboard/sidebar";
import { galleryData } from "./stubs/convex-react";

// The specialist dock in the real sidebar, connected for real.
//
// Nothing here fakes the dock: the sidebar mounts SpecialistDock because the
// tree says a workspace mirrors an Admetos org, and SpecialistDock then asks
// Operate's token route and talks to the agent layer over HTTP and SSE.
// scripts/verify-dock.mjs serves both — the token route and a fake agent layer
// that streams — so this page shows the component doing exactly what it does
// in production, against a server that only differs in being local.

galleryData["sidebar.tree"] = {
  currentClerkId: "u1",
  personal: null,
  personalSpaces: [],
  workspaces: [
    {
      _id: "w1",
      name: "Acme",
      slug: "acme",
      role: "member",
      admetosOrgId: "org_acme",
      spaces: [
        {
          _id: "s1",
          name: "HQ",
          color: undefined,
          private: false,
          projects: [],
          lists: [{ _id: "l1", name: "Backlog", position: 0 }],
          pages: [],
          scopeType: "workspace" as const,
          scopeId: "w1",
          whiteboards: [],
        },
      ],
    },
  ],
};
galleryData["favorites.listForCurrentUser"] = [];
galleryData["mentions.unreadCountForCurrent"] = 0;
galleryData["notificationCenter.unreadCount"] = 0;
galleryData["obligations.countForCurrentUser"] = 2;
galleryData["timeEntries.runningForCurrent"] = null;
galleryData["users.current"] = { clerkId: "u1", name: "Ada Lovelace" };
galleryData["admin.me"] = null;
galleryData["screens.layoutFor"] = null;
galleryData["appearance.forCurrentUser"] = null;

function Page() {
  return (
    <ToastProvider>
      <AppearanceProvider>
        <CustomizeProvider>
          <SidebarProvider>
            <DashboardSidebar />
            <SidebarInset>
              <header className="flex items-center gap-2 p-3">
                <SidebarTrigger />
              </header>
            </SidebarInset>
          </SidebarProvider>
        </CustomizeProvider>
      </AppearanceProvider>
    </ToastProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Page />);
