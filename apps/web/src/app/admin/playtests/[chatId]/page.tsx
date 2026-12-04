import type { Metadata } from "next";
import { ChatPlaytestRunPage } from "@/components/admin/chat-playtest-page";

export const metadata: Metadata = { title: "Character Chat playtest" };

export default async function PlaytestPage({ params }: { params: Promise<{ chatId: string }> }) {
  const { chatId } = await params;
  return <ChatPlaytestRunPage chatId={chatId} />;
}
