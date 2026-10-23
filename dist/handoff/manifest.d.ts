/**
 * Manifest renderer (HIL spec: docs/protocols/hil-handoff.md).
 *
 * Renders the frozen assignment content into the human-readable
 * Markdown manifest, template version 1. The renderer is a pure,
 * deterministic function: the same frozen content always produces
 * byte-identical text. The text is stored verbatim at creation and
 * never re-rendered — later template versions only affect new
 * assignments. The manifest contains ONLY the frozen zone: no open/
 * closed state, no overdue flag, no receipts (those live in the
 * status projection).
 */
import type { HandoffAction, HumanAssignmentInput } from './types.js';
export declare function renderManifest(input: HumanAssignmentInput, action: HandoffAction, manifestDigest: string): {
    manifest: string;
    template_version: number;
};
