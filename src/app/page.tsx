import { redirect } from "next/navigation";
import { getAuthenticatedUser } from "@/lib/auth";
import { VALID_TABS } from "@/lib/config";
import { toPublicUser } from "@/lib/db";
import DashboardClient from "@/components/DashboardClient";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const user = await getAuthenticatedUser();
  if (!user) {
    redirect("/login");
  }

  return <DashboardClient initialUser={toPublicUser(user)} validTabs={[...VALID_TABS]} />;
}
