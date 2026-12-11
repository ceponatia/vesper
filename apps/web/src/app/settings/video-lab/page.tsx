import type { Metadata } from "next";
import { VideoLab } from "@/components/settings/video-lab";

export const metadata: Metadata = { title: "Video Lab" };

export default function VideoLabPage() {
  return <VideoLab />;
}
