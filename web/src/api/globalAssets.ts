import { apiRequest } from './client';
import { apiUrl } from './transport';

export type GlobalAssetTier = 'scene' | 'prop' | 'character';

export type PropSubKind = 'uniform' | 'weapon' | 'accessory' | 'other';

export type CharacterRoleLevel = 'lead' | 'supporting';

export type GlobalAssetSource = 'official' | 'user';

export type LookScope = 'global' | 'episode';

export type LookStatus = 'draft' | 'confirmed';

export interface GlobalAssetRefImage {
  path: string;
  label?: string;
}

export interface GlobalAsset {
  id: string;
  tier: GlobalAssetTier;
  subKind?: PropSubKind;
  roleLevel?: CharacterRoleLevel;
  name: string;
  aliases?: string[];
  description: string;
  anchorPrompt?: string;
  refImages: GlobalAssetRefImage[];
  source: GlobalAssetSource;
  version: number;
  updatedAt: string;
}

export interface GlobalLookComponents {
  base: string;
  outfit?: string;
  makeup?: string;
}

export interface GlobalLook {
  id: string;
  baseId: string;
  role: string;
  name: string;
  description: string;
  components: GlobalLookComponents;
  key: string;
  refImage?: string;
  scope: LookScope;
  status: LookStatus;
  isDefault?: boolean;
  parentVersions?: {
    base?: number;
    outfit?: number;
  };
  version: number;
  updatedAt: string;
}

export interface GlobalAssetMissingFile {
  ownerType: 'asset' | 'look';
  ownerId: string;
  path: string;
}

export interface GlobalAssetDerivedIndex {
  schemaVersion: 1;
  rebuiltAt: string;
  looksByBase: Record<string, string[]>;
  looksByOutfit: Record<string, string[]>;
  aliasToAssetIds: Record<string, string[]>;
  staleLookIds: string[];
  missingFiles: GlobalAssetMissingFile[];
  untrackedFiles: string[];
}

export interface GlobalAssetsResponse {
  ok: true;
  projectId: string;
  assets: GlobalAsset[];
  looks: GlobalLook[];
  derived: GlobalAssetDerivedIndex;
}

export interface UpsertGlobalAssetInput {
  id?: string;
  tier: GlobalAssetTier;
  subKind?: PropSubKind;
  roleLevel?: CharacterRoleLevel;
  name: string;
  aliases?: string[];
  description?: string;
  anchorPrompt?: string;
}

export interface UpsertGlobalAssetResponse {
  ok: true;
  projectId: string;
  asset: GlobalAsset;
  derived: GlobalAssetDerivedIndex;
}

export interface DeleteGlobalItemResponse {
  ok: true;
  deleted: boolean;
  derived: GlobalAssetDerivedIndex;
}

export type UploadGlobalAssetImageInput =
  | { file: File; label?: string }
  | { filename: string; base64: string; mimeType: string; label?: string };

export interface UploadGlobalAssetImageResponse {
  ok: true;
  asset: GlobalAsset;
  savedPath: string;
  derived: GlobalAssetDerivedIndex;
}

export interface UpsertGlobalLookInput {
  id?: string;
  baseId: string;
  role: string;
  name: string;
  description: string;
  key: string;
  components: GlobalLookComponents;
  scope?: LookScope;
  status?: LookStatus;
  isDefault?: boolean;
}

export interface UpsertGlobalLookResponse {
  ok: true;
  projectId: string;
  look: GlobalLook;
  derived: GlobalAssetDerivedIndex;
}

export interface ReconcileGlobalAssetsResponse {
  ok: true;
  projectId: string;
  derivedIndexPath: string;
  assetCount: number;
  lookCount: number;
  staleLookCount: number;
  missingFileCount: number;
  untrackedFileCount: number;
  derived: GlobalAssetDerivedIndex;
}

function projectBasePath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/global-assets`;
}

export async function fetchGlobalAssets(projectId: string): Promise<GlobalAssetsResponse> {
  return apiRequest<GlobalAssetsResponse>(projectBasePath(projectId));
}

export async function upsertGlobalAsset(
  projectId: string,
  input: UpsertGlobalAssetInput,
): Promise<UpsertGlobalAssetResponse> {
  return apiRequest<UpsertGlobalAssetResponse>(`${projectBasePath(projectId)}/assets`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function deleteGlobalAsset(
  projectId: string,
  assetId: string,
): Promise<DeleteGlobalItemResponse> {
  return apiRequest<DeleteGlobalItemResponse>(
    `${projectBasePath(projectId)}/assets/${encodeURIComponent(assetId)}`,
    { method: 'DELETE' },
  );
}

export async function uploadGlobalAssetImage(
  projectId: string,
  assetId: string,
  input: UploadGlobalAssetImageInput,
): Promise<UploadGlobalAssetImageResponse> {
  const url = `${projectBasePath(projectId)}/assets/${encodeURIComponent(assetId)}/image`;
  if ('file' in input) {
    const form = new FormData();
    form.set('file', input.file);
    if (input.label) form.set('label', input.label);
    return apiRequest<UploadGlobalAssetImageResponse>(url, {
      method: 'POST',
      body: form,
    });
  }
  return apiRequest<UploadGlobalAssetImageResponse>(url, {
    method: 'POST',
    body: JSON.stringify({
      filename: input.filename,
      base64: input.base64,
      mimeType: input.mimeType,
      ...(input.label ? { label: input.label } : {}),
    }),
  });
}

export function getGlobalAssetFileUrl(projectId: string, relativePath: string): string {
  return apiUrl(`${projectBasePath(projectId)}/file?path=${encodeURIComponent(relativePath)}`);
}

export async function upsertGlobalLook(
  projectId: string,
  input: UpsertGlobalLookInput,
): Promise<UpsertGlobalLookResponse> {
  return apiRequest<UpsertGlobalLookResponse>(`${projectBasePath(projectId)}/looks`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function deleteGlobalLook(
  projectId: string,
  lookId: string,
): Promise<DeleteGlobalItemResponse> {
  return apiRequest<DeleteGlobalItemResponse>(
    `${projectBasePath(projectId)}/looks/${encodeURIComponent(lookId)}`,
    { method: 'DELETE' },
  );
}

export async function reconcileGlobalAssets(
  projectId: string,
): Promise<ReconcileGlobalAssetsResponse> {
  return apiRequest<ReconcileGlobalAssetsResponse>(`${projectBasePath(projectId)}/reconcile`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function keepGlobalOutput(projectId: string, canvasId: string, nodeId: string, outputId: string) {
  return apiRequest(`${projectBasePath(projectId)}/keep`, {
    method: 'POST', body: JSON.stringify({ canvasId, nodeId, outputId }),
  });
}

export function uploadLookImage(projectId: string, lookId: string, file: File) {
  const body = new FormData();
  body.set('file', file);
  return apiRequest(`${projectBasePath(projectId)}/looks/${encodeURIComponent(lookId)}/image`, { method: 'POST', body });
}

export { projectBasePath as baseEndpoint };
