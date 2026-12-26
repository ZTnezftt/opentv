export type GlobalAssetSlotKind = 'lead' | 'scene' | 'supporting' | 'prop' | 'extra';

export interface GlobalAssetSlotRef {
  slot: GlobalAssetSlotKind;
  /** Optional L1 derived look / scene-state id */
  lookId?: string;
  /** Optional L0 base asset id */
  assetId?: string;
  /** Optional inline text fallback (e.g. one-off extra or prompt-only state) */
  inlineText?: string;
  /** Legacy description and parent references, interpreted without generating a look */
  ensure?: {
    key: string;
    baseId: string;
    role: string;
    name: string;
    description: string;
    scope?: 'global' | 'episode';
    outfit?: string;
    makeup?: string;
  };
}

export interface GlobalAssetNodeSnapshot {
  /** Recorded L0 asset versions used when this node last generated */
  directAssetIds?: string[];
  referenceIds?: string[];
  missingImages?: string[];
  assetVersions: Record<string, number>;
  /** Recorded L1 look/state versions used when this node last generated */
  lookVersions: Record<string, number>;
  /** ID of the rendered keyframe asset take */
  keyframeTakeId: string;
}

declare module './types.ts' {
  interface ProjectMetadata {
    assetSystemVersion?: 1 | 2;
  }
  interface ScriptShot {
    globalAssetSlots?: GlobalAssetSlotRef[];
  }
  interface StoryEntity {
    identityPrompt?: string;
    initialOutfit?: string;
  }
  interface NodeTake {
    globalAssetSnapshot?: GlobalAssetNodeSnapshot;
    sourceKeyframeTakeId?: string;
  }
  interface CanvasNodeData {
    globalAssetApproval?: { output: string; snapshot?: GlobalAssetNodeSnapshot; frameId?: string };
    /** Opt-in: bind project-scoped shared asset library slots to an image node. */
    globalAssetSlots?: GlobalAssetSlotRef[];
    /** Recorded version snapshot after an opted-in L2 image node renders. */
    globalAssetSnapshot?: GlobalAssetNodeSnapshot;
    /** Recorded upstream L2 keyframe take ID used when an L3 video node renders. */
    sourceKeyframeTakeId?: string;
  }
}
