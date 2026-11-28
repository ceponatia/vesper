import { vi } from "vitest";

/** Mock the two authenticated reads that can retrieve a receipt's original bytes. */
export function stubCivitaiEvaluationReads(workflowId: string, outputId: string, png: Buffer) {
  vi.stubEnv("CIVITAI_API_TOKEN", "synthetic-evaluation-token");
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if ((init?.method ?? "GET") !== "GET") throw new Error("Recovery tried to submit a new workflow");
    if (path.endsWith(`/workflows/${workflowId}`)) return Response.json({
      id: workflowId, status: "succeeded", allowMatureContent: true, currencies: ["yellow"],
      upgradeMode: "manual", transactions: { insufficientBuzz: false },
      steps: [{ $type: "imageGen", input: {}, output: { images: [{ id: outputId, available: true }] } }],
    });
    if (path.endsWith(`/blobs/${outputId}`)) return new Response(new Uint8Array(png), { status: 200 });
    throw new Error("Unexpected recovery request");
  });
}
