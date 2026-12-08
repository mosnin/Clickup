import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ToastProvider } from "@/components/toast";
import { AppearanceProvider } from "@/components/appearance/appearance-provider";
import { CustomizeProvider } from "@/components/appearance/customize-provider";
import { MintablePanelsProvider } from "@/components/appearance/mintable-panels";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { SHELL_INSET, SHELL_PAGE, SHELL_PROVIDER } from "@/lib/shell";
import { DashboardSidebar } from "@/components/dashboard/sidebar";
import { galleryData } from "./stubs/convex-react";
import { galleryRoute } from "./stubs/next-navigation";

// The Work shell around any one screen, for the screens Home's harness does not
// reach: the list page and the Inbox. The same shell constants and the same
// sidebar as the dashboard layout, so a shot of a screen is a shot of the
// screen where it actually lives rather than of a component on a blank sheet.

galleryData["sidebar.tree"] = {
  currentClerkId: "u1",
  personal: {
    _id: "sp_personal",
    name: "Personal",
    projects: [],
    lists: [{ _id: "lp1", name: "Someday", position: 0 }],
    pages: [{ _id: "pgp1", title: "Weekly review", pinned: false }],
    scopeType: "user" as const,
    scopeId: "u1",
    whiteboards: [],
  },
  workspaces: [
    {
      _id: "w1",
      name: "Northwind",
      spaces: [
        {
          _id: "s1",
          name: "HQ",
          color: undefined,
          private: false,
          projects: [
            {
              _id: "p1",
              name: "Billing migration",
              position: 0,
              color: undefined,
              projectStatus: "at_risk",
              roadmapId: undefined,
              lists: [
                { _id: "l1", name: "Backlog", position: 0 },
                { _id: "l3", name: "In review", position: 1 },
              ],
            },
          ],
          lists: [{ _id: "l2", name: "Loose ends", position: 0 }],
          pages: [{ _id: "pg1", title: "How we ship", pinned: true }],
          scopeType: "workspace" as const,
          scopeId: "w1",
          whiteboards: [],
        },
      ],
    },
  ],
};
galleryData["favorites.listForCurrentUser"] = [];
galleryData["mentions.unreadCountForCurrent"] = 4;
galleryData["notificationCenter.unreadCount"] = 2;
galleryData["obligations.countForCurrentUser"] = 3;
galleryData["chat.scopesForCurrentUser"] = [
  { scopeType: "user", scopeId: "u1", name: "Personal" },
];
galleryData["chat.channels"] = [];
galleryData["timeEntries.runningForCurrent"] = null;
galleryData["users.current"] = { clerkId: "u1", name: "Ada Lovelace" };
galleryData["admin.me"] = null;
galleryData["appearance.forCurrentUser"] = {
  personal: null,
  patchVersion: 2,
  spaceOverrides: {},
  componentStyle: null,
  componentStyleBySpace: {},
  panelStyles: {},
  panelMemory: {},
  panelWatches: {},
};
galleryData["appearance.spaceContext"] = null;

export function mountInShell(pathname: string, page: ReactNode) {
  galleryRoute.pathname = pathname;
  createRoot(document.getElementById("root")!).render(
    <ToastProvider>
      <AppearanceProvider>
        <CustomizeProvider>
          <MintablePanelsProvider>
            <SidebarProvider className={SHELL_PROVIDER}>
              <DashboardSidebar />
              <SidebarInset data-mode-surface="content" className={SHELL_INSET}>
                <div className={SHELL_PAGE}>{page}</div>
              </SidebarInset>
            </SidebarProvider>
          </MintablePanelsProvider>
        </CustomizeProvider>
      </AppearanceProvider>
    </ToastProvider>,
  );
}
