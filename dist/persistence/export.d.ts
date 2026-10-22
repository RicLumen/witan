export interface StateExport {
    export_version: 1;
    exported_at: string;
    consistency: 'per-file visible snapshot';
    max_seq_global: number;
    jobs: unknown[];
    handoffs: unknown[];
}
export declare function buildStateExport(dir?: string): StateExport;
