import type { Metadata } from "next";
import { RunpodPage } from "@/components/settings/runpod-page";

export const metadata: Metadata = { title: "Runpod worker" };

export default function RunpodRoute() {
  return <RunpodPage />;
}
