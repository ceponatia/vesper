import type { Metadata } from "next";
import { EconomicSandboxPage } from "@/components/economic-sandbox/economic-sandbox-page";

export const metadata: Metadata = { title: "Economic Sandbox" };

export default function EconomicSandboxRoute() {
  return <EconomicSandboxPage />;
}
