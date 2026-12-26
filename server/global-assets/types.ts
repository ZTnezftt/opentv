export type GlobalAssetTier = 'scene' | 'prop' | 'character';

/** Optional hint on props; outfits normally live directly as derived looks under a character. */
export type PropSubKind = 'uniform' | 'weapon' | 'accessory' | 'other';

export type CharacterRoleLevel = 'lead' | 'supporting';

export type GlobalAssetSource = 'official' | 'user';

export type LookScope = 'global' | 'episode';

export type LookStatus = 'draft' | 'confirmed';

export interface GlobalAssetRefImage {
  /** Relative path inside <globalAssetsDir>/files/ */
  path: string;
  /** Human-readable label, e.g. "正面三视图" / "警局大厅夜景" */
  label?: string;
}

export interface GlobalAsset {
  id: string;
  tier: GlobalAssetTier;
  /** Optional hint when tier === 'prop' (for shared uniforms or key objects; outfits normally live as derived looks under a character) */
  subKind?: PropSubKind;
  /** Populated when tier === 'character' */
  roleLevel?: CharacterRoleLevel;
  name: string;
  /** Optional synonyms / colloquial names to improve lookup & LLM matching */
  aliases?: string[];
  /** Human-readable description (used by humans and LLM matching) */
  description: string;
  /** User-editable visual anchor prompt injected across scenes/shots to lock appearance */
  anchorPrompt?: string;
  refImages: GlobalAssetRefImage[];
  source: GlobalAssetSource;
  version: number;
  updatedAt: string;
}

export interface GlobalLookComponents {
  /** Base asset id (character, scene, or prop) */
  base: string;
  /** Optional shared prop / uniform asset id (tier === 'prop', e.g. subKind === 'uniform') */
  outfit?: string;
  /** Makeup / injury / styling / scene-state text or asset id */
  makeup?: string;
}

export interface GlobalLook {
  id: string;
  /** Base character asset id */
  baseId: string;
  /** Readable role label, e.g. "主角" / "张三" */
  role: string;
  name: string;
  /** Readable description used by both humans and cheap LLMs for semantic matching */
  description: string;
  components: GlobalLookComponents;
  /** Readable combination key for exact lookup, e.g. "主角|常服|腿伤" */
  key: string;
  /** Relative path of rendered look image inside <globalAssetsDir>/files/ (if generated) */
  refImage?: string;
  scope: LookScope;
  status: LookStatus;
  /** Whether this is the default look when a shot doesn't specify outfit/makeup */
  isDefault?: boolean;
  /** Snapshot of parent asset versions when this look was created/confirmed */
  sourceParentVersions?: { base?: number; outfit?: number };
  parentVersions?: {
    base?: number;
    outfit?: number;
  };
  version: number;
  updatedAt: string;
}

export interface GlobalAssetIndex {
  schemaVersion: 1;
  updatedAt: string;
  assets: GlobalAsset[];
  looks: GlobalLook[];
}

export interface LookCompactMeta {
  id: string;
  role: string;
  name: string;
  key: string;
  description: string;
  components: GlobalLookComponents;
  scope: LookScope;
  status: LookStatus;
  isDefault?: boolean;
  hasImage: boolean;
}

export interface AssetCompactMeta {
  id: string;
  tier: GlobalAssetTier;
  subKind?: PropSubKind;
  roleLevel?: CharacterRoleLevel;
  name: string;
  aliases?: string[];
  description: string;
  anchorPrompt?: string;
  hasImage: boolean;
}

export interface CompactGlobalLibraryView {
  characters: AssetCompactMeta[];
  props: AssetCompactMeta[];
  scenes: AssetCompactMeta[];
  looks: LookCompactMeta[];
}

export interface GlobalAssetMissingFile {
  ownerType: 'asset' | 'look';
  ownerId: string;
  path: string;
}

export interface GlobalAssetDerivedIndex {
  schemaVersion: 1;
  rebuiltAt: string;
  /** Reverse index: base character asset id -> look ids */
  looksByBase: Record<string, string[]>;
  /** Reverse index: outfit asset id -> look ids */
  looksByOutfit: Record<string, string[]>;
  /** Reverse lookup: normalized name or alias -> asset ids */
  aliasToAssetIds: Record<string, string[]>;
  /** Looks whose parent base/outfit asset version is newer than parentVersions snapshot (or parent deleted) */
  staleLookIds: string[];
  /** Referenced file paths missing from disk */
  missingFiles: GlobalAssetMissingFile[];
  /** Files present under files/ not referenced by any asset or look */
  untrackedFiles: string[];
}

export interface ReconcileReport {
  ok: true;
  derivedIndexPath: string;
  assetCount: number;
  lookCount: number;
  staleLookCount: number;
  missingFileCount: number;
  untrackedFileCount: number;
  derived: GlobalAssetDerivedIndex;
}

