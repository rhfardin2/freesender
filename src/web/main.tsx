import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { LoginPage, SetupPage } from "./routes/auth-pages";
import { CampaignPage } from "./routes/campaign";
import { CampaignsPage } from "./routes/campaigns";
import { DeliverabilityPage } from "./routes/deliverability";
import { InboxesPage } from "./routes/inboxes";
import { AppLayout } from "./routes/layout";
import { LeadsPage } from "./routes/leads";
import { ComingPage, OverviewPage } from "./routes/pages";
import { RepliesPage } from "./routes/replies";
import { ReportsPage } from "./routes/reports";
import { SettingsPage } from "./routes/settings";
import "./styles.css";

const rootRoute = createRootRoute({
  component: () => (
    <>
      <Outlet />
      <Toaster position="bottom-right" richColors closeButton toastOptions={{ style: { borderRadius: "0.875rem", fontFamily: "inherit" } }} />
    </>
  ),
});

const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: "/login", component: LoginPage });
const setupRoute = createRoute({ getParentRoute: () => rootRoute, path: "/setup", component: SetupPage });
const appRoute = createRoute({ getParentRoute: () => rootRoute, id: "app", component: AppLayout });

const app = (path: string, component: () => React.JSX.Element) =>
  createRoute({ getParentRoute: () => appRoute, path, component });

const routeTree = rootRoute.addChildren([
  loginRoute,
  setupRoute,
  appRoute.addChildren([
    app("/", OverviewPage),
    app("/campaigns", CampaignsPage),
    app("/campaigns/$id", CampaignPage),
    app("/leads", LeadsPage),
    app("/inboxes", InboxesPage),
    app("/replies", RepliesPage),
    app("/reports", ReportsPage),
    app("/deliverability", DeliverabilityPage),
    app("/settings", SettingsPage),
  ]),
]);

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: 1 } },
});

const router = createRouter({ routeTree, defaultPreload: "intent" });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
