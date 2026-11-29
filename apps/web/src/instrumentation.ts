export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  if (!process.env.DATABASE_URL) return;
  const { kickAppearanceBlurbs } = await import("@/server/authoring/appearance-blurb");
  kickAppearanceBlurbs();
}
