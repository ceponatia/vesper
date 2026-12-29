export declare const instruction: string;
export declare const scene: { id: string; sheet: string; steps: readonly ({ input: string } | { branch: true })[] };
export declare const choices: Record<"started" | "agreed" | "declined" | "unclear", string>;
export declare const models: readonly string[];
