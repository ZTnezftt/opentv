import { GlobalAssetStore } from './store.ts';

/**
 * Seeds a realistic Chinese short-drama sample library for Phase 1 verification
 * and Phase 2 LLM matching evaluation.
 */
export async function seedSampleGlobalLibrary(store: GlobalAssetStore): Promise<void> {
  // Characters (base bodies)
  await store.upsertAsset({
    id: 'char-zhangsan',
    tier: 'character',
    roleLevel: 'lead',
    name: '张三',
    aliases: ['主角', '男主', '张警官'],
    description: '28岁男性，冷峻干练，短黑发，左眉尾有一道浅疤，身形挺拔。',
    source: 'user',
  });

  await store.upsertAsset({
    id: 'char-lisi',
    tier: 'character',
    roleLevel: 'supporting',
    name: '李四',
    aliases: ['搭档', '法医'],
    description: '32岁男性，戴细框眼镜，斯文沉稳，说话温和。',
    source: 'user',
  });

  // Shared props (outfits normally live directly as derived looks under a character;
  // only shared uniforms or plot-critical clothing stay in props)
  await store.upsertAsset({
    id: 'outfit-casual',
    tier: 'prop',
    subKind: 'uniform',
    name: '深灰连帽夹克',
    aliases: ['便服', '平时外套', '夹克'],
    description: '深灰色连帽夹克、黑色工装裤、旧皮靴。',
    source: 'user',
  });

  await store.upsertAsset({
    id: 'outfit-suit',
    tier: 'prop',
    subKind: 'other',
    name: '炭黑正装西服',
    aliases: ['西装', '黑色西装', '礼服'],
    description: '剪裁合身的炭黑色西装套装、白衬衫、暗纹领带。',
    source: 'user',
  });

  await store.upsertAsset({
    id: 'outfit-labcoat',
    tier: 'prop',
    subKind: 'uniform',
    name: '法医白大褂',
    aliases: ['实验服', '白大褂'],
    description: '白色长款法医白大褂，内搭浅蓝衬衫（科室统一制服）。',
    source: 'user',
  });

  await store.upsertAsset({
    id: 'prop-badge',
    tier: 'prop',
    subKind: 'accessory',
    name: '警徽证件',
    aliases: ['证件', '警官证'],
    description: '黑色折叠皮夹，内有金属警徽和身份卡。',
    source: 'user',
  });

  await store.upsertAsset({
    id: 'prop-raincoat',
    tier: 'prop',
    subKind: 'uniform',
    name: '黑色反光雨衣',
    aliases: ['雨衣', '防雨风衣'],
    description: '湿漉漉的黑色连帽长款雨衣，带有反光条（公用装备）。',
    source: 'user',
  });

  // Scenes
  await store.upsertAsset({
    id: 'scene-police-lobby',
    tier: 'scene',
    name: '警局大厅',
    aliases: ['派出所', '分局', '大厅'],
    description: '冷白色荧光灯，玻璃门外下雨，前台与值班窗口整齐排列。',
    source: 'user',
  });

  await store.upsertAsset({
    id: 'scene-rooftop',
    tier: 'scene',
    name: '天台',
    aliases: ['楼顶', '屋顶'],
    description: '夜间高楼天台，铁丝网围栏，远处城市霓虹模糊闪烁。',
    source: 'user',
  });

  // Derived looks
  await store.upsertLook({
    id: 'look-zs-default',
    baseId: 'char-zhangsan',
    role: '主角',
    name: '主角·常服',
    description: '张三平时穿着深灰色连帽夹克与黑色工装裤，状态完好无伤。',
    components: { base: 'char-zhangsan', outfit: 'outfit-casual' },
    key: '主角|常服',
    refImage: 'looks/zs-default.png',
    scope: 'global',
    status: 'confirmed',
    isDefault: true,
  });

  await store.upsertLook({
    id: 'look-zs-injured',
    baseId: 'char-zhangsan',
    role: '主角',
    name: '主角·常服·腿伤',
    description: '张三穿深灰色连帽夹克与工装裤，右腿缠着白色绷带渗血，略显疲惫。',
    components: { base: 'char-zhangsan', outfit: 'outfit-casual', makeup: '右腿绷带渗血' },
    key: '主角|常服|腿伤',
    refImage: 'looks/zs-injured.png',
    scope: 'global',
    status: 'confirmed',
  });

  await store.upsertLook({
    id: 'look-zs-suit',
    baseId: 'char-zhangsan',
    role: '主角',
    name: '主角·正装西服',
    description: '张三身穿炭黑色正装西服与白衬衫，出席正式场合。',
    components: { base: 'char-zhangsan', outfit: 'outfit-suit' },
    key: '主角|正装西服',
    refImage: 'looks/zs-suit.png',
    scope: 'global',
    status: 'confirmed',
  });

  await store.upsertLook({
    id: 'look-ls-default',
    baseId: 'char-lisi',
    role: '李四',
    name: '李四·白大褂',
    description: '李四戴细框眼镜，穿白色法医白大褂，内搭浅蓝衬衫。',
    components: { base: 'char-lisi', outfit: 'outfit-labcoat' },
    key: '李四|白大褂',
    refImage: 'looks/ls-default.png',
    scope: 'global',
    status: 'confirmed',
    isDefault: true,
  });

  await store.upsertLook({
    id: 'look-ls-casual-draft',
    baseId: 'char-lisi',
    role: '李四',
    name: '李四·常服',
    description: '李四脱下白大褂，换上深灰色便服外套，下班状态。',
    components: { base: 'char-lisi', outfit: 'outfit-casual' },
    key: '李四|常服',
    refImage: 'looks/ls-casual.png',
    scope: 'episode',
    status: 'draft',
  });
}
