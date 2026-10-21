export interface ModelsCommandOptions {
    config?: string;
    json?: boolean;
    models?: string;
    activate?: boolean;
}
interface Selection {
    source: string;
    model: string;
    effort?: string;
}
/** Participant id for a selection: reuse the source id for its own model. */
export declare function participantIdFor(raw: Record<string, unknown>, sel: Selection): string;
export declare function parseSelections(spec: string): Selection[];
export declare function runModelsCommand(opts: ModelsCommandOptions): Promise<void>;
export {};
