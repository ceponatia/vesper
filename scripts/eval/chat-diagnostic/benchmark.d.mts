export const instruction: string;
export const scene: { id: string; sheet: string; steps: readonly ({ input: string } | { branch: true })[] };
export const choices: Record<"started" | "agreed" | "declined" | "unclear", string>;
export const models: readonly string[];
