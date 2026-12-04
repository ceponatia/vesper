import type { Metadata } from "next";
import { ChatPlaytestIndexPage } from "@/components/admin/chat-playtest-page";

export const metadata: Metadata = { title: "Character Chat playtests" };

export default function PlaytestsPage() {
  return <ChatPlaytestIndexPage />;
}
