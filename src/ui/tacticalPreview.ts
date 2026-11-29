// src/ui/tacticalPreview.ts
// S.U.C.S. — Saf, Deterministik Taktik Sonuç Önizlemesi, Düşman Menzil İncelemesi,
// Moral Koruma Bağlantıları, Adil Geri Alma Kontrolü ve Tek Seferlik İlk-Temas İpuçları.

import { coordEquals, getPieceAt, inBounds } from '../engine/board';
import { hasMiasma, isArrowEmitter, isPressurePlate } from '../engine/dungeon';
import { getPieceVisionRadius } from '../engine/fog';
import {
  canPieceAttackSquare,
  getComposure,
  getEffectiveTraits,
  isComposureImmune,
  isSilenced,
} from '../engine/psychology';
import type { LegalAbility } from '../engine/traits';
import type {
  AbilityId,
  Coord,
  LegalMove,
  LegalMoveMeta,
  Piece,
  TileState,
  VisibleState,
} from '../engine/types';

export interface PreviewArrowPath {
  readonly from: Coord;
  readonly path: readonly Coord[];
  readonly flaming: boolean;
}

export interface ActionConsequencePreview {
  readonly kind: 'MOVE' | 'PUSH' | 'BREAK_WALL';
  readonly targetCoord: Coord;
  readonly needsConfirm: boolean;
  readonly severity: 'danger' | 'warn' | 'tactical' | 'normal';
  readonly summaryText: string;
  readonly slidePath?: readonly Coord[];
  readonly finalPos?: Coord | null;
  readonly pushPath?: readonly Coord[];
  readonly pushFellInPit?: boolean;
  readonly plateArrowPaths: readonly PreviewArrowPath[];
  readonly gasChainTiles: readonly Coord[];
  readonly explosiveBlastTiles: readonly Coord[];
  readonly disobeyed: boolean;
  readonly isDrifted: boolean;
  readonly lethalWarning?: LegalMoveMeta['lethalWarning'];
}

export interface EnemyInspectionPreview {
  readonly pieceId: string;
  readonly origin: Coord;
  readonly attackCoords: readonly Coord[];
  readonly auraTiles: readonly Coord[];
  readonly visionRadius: number;
}

export interface TrapInspectionPreview {
  readonly origin: Coord;
  readonly arrowPaths: readonly PreviewArrowPath[];
  readonly gasChainTiles: readonly Coord[];
}

export interface MoralProtectionLinks {
  readonly protected: boolean;
  readonly protectors: readonly Coord[];
}

export interface ContextualTip {
  readonly id: string;
  readonly title: string;
  readonly text: string;
}

const ORTHO_DIRS: readonly Coord[] = [
  { x: 0, y: -1 },
  { x: -1, y: 0 },
  { x: 1, y: 0 },
  { x: 0, y: 1 },
];

function coordKey(c: Coord): string {
  return `${c.x},${c.y}`;
}

function addUniqueCoord(list: Coord[], seen: Set<string>, c: Coord): void {
  const k = coordKey(c);
  if (!seen.has(k)) {
    seen.add(k);
    list.push({ x: c.x, y: c.y });
  }
}

function collectVisibleMiasmaChain(visible: VisibleState, seed: Coord): Coord[] {
  const startTile = visible.tiles[seed.y]?.[seed.x];
  if (!hasMiasma(startTile)) return [];

  const result: Coord[] = [];
  const visited = new Set<string>([coordKey(seed)]);
  const queue: Coord[] = [{ x: seed.x, y: seed.y }];

  while (queue.length > 0 && result.length < 48) {
    const cur = queue.shift()!;
    result.push(cur);
    for (let d = 0; d < ORTHO_DIRS.length; d++) {
      const nb: Coord = { x: cur.x + ORTHO_DIRS[d]!.x, y: cur.y + ORTHO_DIRS[d]!.y };
      if (!inBounds(visible, nb)) continue;
      if ((visible.fog[nb.y]?.[nb.x] ?? 'UNEXPLORED') === 'UNEXPLORED') continue;
      const k = coordKey(nb);
      if (visited.has(k)) continue;
      const nbTile = visible.tiles[nb.y]?.[nb.x];
      if (hasMiasma(nbTile)) {
        visited.add(k);
        queue.push(nb);
      }
    }
  }
  return result;
}

function traceVisibleEmitterPreview(
  visible: VisibleState,
  emitterPos: Coord,
  emitter: Extract<NonNullable<TileState['trap']>, { kind: 'ARROW_EMITTER' }>,
  ignorePieceId?: string,
): { arrowPath: PreviewArrowPath; gasHits: Coord[] } | null {
  if (emitter.ammo === 0) return null;
  const path: Coord[] = [];
  const gasHits: Coord[] = [];
  let cx = emitterPos.x + emitter.dir.dx;
  let cy = emitterPos.y + emitter.dir.dy;

  while (inBounds(visible, { x: cx, y: cy })) {
    if ((visible.fog[cy]?.[cx] ?? 'UNEXPLORED') === 'UNEXPLORED') break;
    const tile = visible.tiles[cy]?.[cx];
    if (tile === null || tile === undefined || tile.type === 'WALL') break;
    path.push({ x: cx, y: cy });
    if (emitter.flaming && hasMiasma(tile)) {
      gasHits.push({ x: cx, y: cy });
    }
    const occ = getPieceAt(visible.pieces, { x: cx, y: cy }, ignorePieceId);
    if (occ !== undefined && !emitter.piercing) {
      break;
    }
    cx += emitter.dir.dx;
    cy += emitter.dir.dy;
  }

  if (path.length === 0) return null;
  return {
    arrowPath: { from: { x: emitterPos.x, y: emitterPos.y }, path, flaming: emitter.flaming },
    gasHits,
  };
}

function collectPlateTrapPreview(
  visible: VisibleState,
  steppedCoords: readonly Coord[],
  ignorePieceId?: string,
): { arrowPaths: PreviewArrowPath[]; gasChainTiles: Coord[] } {
  const arrowPaths: PreviewArrowPath[] = [];
  const gasChainTiles: Coord[] = [];
  const gasSeen = new Set<string>();
  const firedEmitterIds = new Set<string>();

  for (let i = 0; i < steppedCoords.length; i++) {
    const pos = steppedCoords[i]!;
    if ((visible.fog[pos.y]?.[pos.x] ?? 'UNEXPLORED') === 'UNEXPLORED') continue;
    const tile = visible.tiles[pos.y]?.[pos.x];
    if (!isPressurePlate(tile) || tile === null || tile === undefined || tile.trap?.kind !== 'PRESSURE_PLATE') {
      continue;
    }
    if (tile.trap.cooldown > 0) continue;

    for (let t = 0; t < tile.trap.targetIds.length; t++) {
      const targetId = tile.trap.targetIds[t]!;
      if (firedEmitterIds.has(targetId)) continue;
      firedEmitterIds.add(targetId);

      // Find visible emitter matching targetId
      for (let y = 0; y < visible.height; y++) {
        for (let x = 0; x < visible.width; x++) {
          if ((visible.fog[y]?.[x] ?? 'UNEXPLORED') === 'UNEXPLORED') continue;
          const emTile = visible.tiles[y]?.[x];
          if (
            isArrowEmitter(emTile) &&
            emTile !== null &&
            emTile !== undefined &&
            emTile.trap?.kind === 'ARROW_EMITTER' &&
            emTile.trap.id === targetId
          ) {
            const traced = traceVisibleEmitterPreview(visible, { x, y }, emTile.trap, ignorePieceId);
            if (traced !== null) {
              arrowPaths.push(traced.arrowPath);
              for (let g = 0; g < traced.gasHits.length; g++) {
                const chain = collectVisibleMiasmaChain(visible, traced.gasHits[g]!);
                for (let c = 0; c < chain.length; c++) {
                  addUniqueCoord(gasChainTiles, gasSeen, chain[c]!);
                }
              }
            }
          }
        }
      }
    }
  }

  return { arrowPaths, gasChainTiles };
}

/**
 * Computes full Into-the-Breach-style spatial consequence preview for a candidate move or ability.
 */
export function computeActionConsequencePreview(opts: {
  visible: VisibleState;
  selectedPiece: Piece;
  targetCoord: Coord;
  legalMoves: readonly LegalMove[];
  legalMovesMeta: readonly LegalMoveMeta[];
  legalAbilities: readonly LegalAbility[];
  activeAbility: AbilityId | null;
  confirmAllMoves?: boolean;
}): ActionConsequencePreview | null {
  const {
    visible,
    selectedPiece,
    targetCoord,
    legalMoves,
    legalMovesMeta,
    legalAbilities,
    activeAbility,
    confirmAllMoves = false,
  } = opts;

  // 1) Check matching active or direct ability
  const matchedAbility =
    activeAbility !== null
      ? legalAbilities.find((a) => a.ability === activeAbility && coordEquals(a.target, targetCoord))
      : undefined;

  const matchedMove =
    activeAbility === null
      ? legalMoves.find((m) => coordEquals(m.to, targetCoord))
      : undefined;

  const directAbility =
    activeAbility === null && matchedMove === undefined
      ? legalAbilities.find((a) => coordEquals(a.target, targetCoord))
      : undefined;

  const ab = matchedAbility ?? directAbility;
  if (ab !== undefined) {
    if (ab.ability === 'BREAK_WALL') {
      return {
        kind: 'BREAK_WALL',
        targetCoord: { x: targetCoord.x, y: targetCoord.y },
        needsConfirm: true,
        severity: 'tactical',
        summaryText: 'DUVAR KIR: Kuşatma hamlesi duvarı yıkıp geçit açar.',
        plateArrowPaths: [],
        gasChainTiles: [],
        explosiveBlastTiles: [],
        disobeyed: false,
        isDrifted: false,
      };
    }

    const pp = ab.pushPreview;
    const rawPath: Coord[] =
      pp !== undefined && !pp.blocked
        ? pp.slidePath.length > 0
          ? [ab.target, ...pp.slidePath]
          : [ab.target, pp.dest]
        : [];
    const trapPrev =
      rawPath.length > 1
        ? collectPlateTrapPreview(visible, rawPath.slice(1))
        : { arrowPaths: [], gasChainTiles: [] };

    let summary = 'İTME: Bitişik düşmanı 1 kare iter.';
    let severity: ActionConsequencePreview['severity'] = 'tactical';
    if (pp?.blocked) {
      summary = 'İTME ENGELLİ: Arkası dolu (taş hareket etmez).';
      severity = 'warn';
    } else if (pp?.fellInPit) {
      summary = 'İTME KOMBO: Rakip çukura düşüp anında yok olacak!';
      severity = 'tactical';
    } else if (trapPrev.gasChainTiles.length > 0) {
      summary = `İTME ZİNCİRİ: Plaka tetiklenir → ${trapPrev.gasChainTiles.length} gaz karesi patlar!`;
      severity = 'warn';
    } else if (trapPrev.arrowPaths.length > 0) {
      summary = 'İTME TUZAĞI: Rakip baskı plakasına itilip duvar okunu tetikler!';
      severity = 'tactical';
    } else if ((pp?.slidePath.length ?? 0) > 1) {
      summary = 'İTME + BUZ: Rakip buz üzerinde kayacak!';
      severity = 'tactical';
    }

    return {
      kind: 'PUSH',
      targetCoord: { x: targetCoord.x, y: targetCoord.y },
      needsConfirm: true,
      severity,
      summaryText: summary,
      pushPath: rawPath,
      pushFellInPit: pp?.fellInPit === true,
      plateArrowPaths: trapPrev.arrowPaths,
      gasChainTiles: trapPrev.gasChainTiles,
      explosiveBlastTiles: [],
      disobeyed: false,
      isDrifted: false,
    };
  }

  if (matchedMove === undefined) return null;

  const meta = legalMovesMeta.find((m) => coordEquals(m.to, targetCoord));
  const disobeyed = meta?.disobeyed === true;
  const lethalWarning = meta?.lethalWarning;
  const isDrifted = matchedMove.isDrifted === true;

  // Trace plates triggered along move path[1..n]
  const trapPrev = collectPlateTrapPreview(
    visible,
    matchedMove.resolution.path.slice(1),
    selectedPiece.id,
  );

  // Check if capturing an unsilenced EXPLOSIVE victim triggers + blast & adjacent miasma detonation
  const explosiveBlastTiles: Coord[] = [];
  const blastSeen = new Set<string>();
  const gasChainTiles: Coord[] = trapPrev.gasChainTiles.slice();
  const gasSeen = new Set<string>(gasChainTiles.map(coordKey));

  if (matchedMove.resolution.captured && matchedMove.resolution.hitPieceId !== null && matchedMove.resolution.hitPos !== null) {
    const victim = visible.pieces.find((p) => p.id === matchedMove.resolution.hitPieceId);
    if (victim !== undefined && !isSilenced(victim)) {
      const victimTraits = getEffectiveTraits(victim, visible.factions);
      if (victimTraits.includes('EXPLOSIVE')) {
        const center = matchedMove.resolution.hitPos;
        for (let d = 0; d < ORTHO_DIRS.length; d++) {
          const nb: Coord = { x: center.x + ORTHO_DIRS[d]!.x, y: center.y + ORTHO_DIRS[d]!.y };
          if (!inBounds(visible, nb)) continue;
          const nt = visible.tiles[nb.y]?.[nb.x];
          if (nt === null || nt === undefined || nt.type === 'WALL') continue;
          addUniqueCoord(explosiveBlastTiles, blastSeen, nb);
          if (hasMiasma(nt)) {
            const chain = collectVisibleMiasmaChain(visible, nb);
            for (let c = 0; c < chain.length; c++) {
              addUniqueCoord(gasChainTiles, gasSeen, chain[c]!);
            }
          }
        }
      }
    }
  }

  let severity: ActionConsequencePreview['severity'] = 'normal';
  let summary = '';

  if (disobeyed) {
    severity = 'danger';
    summary = `İTAATSİZLİK RİSKİ: Kırılgan taş tehdit altındaki bu hamleyi reddedecek (tur yanar)!`;
  } else if (lethalWarning === 'PIT' || matchedMove.resolution.fellInPit) {
    severity = 'danger';
    summary = 'ÖLÜMCÜL TEHLİKE: Taşın buzdan kayıp ÇUKURA düşecek!';
  } else if (lethalWarning === 'SPIKES') {
    severity = 'danger';
    summary = 'ÖLÜMCÜL TEHLİKE: Açık KAZIKLAR taşını şişleyecek!';
  } else if (lethalWarning === 'BURNING' || matchedMove.resolution.endsOnBurning) {
    severity = 'danger';
    summary = 'TEHLİKE: Hamle YANAN KARE üzerinde bitecek!';
  } else if (lethalWarning === 'MIASMA') {
    severity = 'warn';
    summary = 'ZEHİRLİ SİS: Miasma içine giriyor (Piyon/Şah donar, 2 turda boğar).';
  } else if (gasChainTiles.length > 0) {
    severity = 'warn';
    summary = `ZİNCİRLEME PATLAMA: ${gasChainTiles.length} Miasma karesi tutuşacak!`;
  } else if (explosiveBlastTiles.length > 0) {
    severity = 'warn';
    summary = 'PATLAYICI HEDEF: Bu taşı yemek 4 bitişik kareyi ateşe verecek!';
  } else if (trapPrev.arrowPaths.length > 0) {
    severity = 'tactical';
    summary = 'BASKI PLAKASI: Bağlı duvar ok atıcısını tetikler!';
  } else if (isDrifted) {
    severity = 'warn';
    summary = '45° STRES YALPALAMASI: Kırılgan taş kavisli rotayla ilerleyecek.';
  } else if (matchedMove.resolution.slid) {
    severity = 'tactical';
    summary = 'BUZ KAYMASI: Taş buz üzerinde kayarak ilerleyecek.';
  } else if (matchedMove.resolution.brokeShield) {
    severity = 'tactical';
    summary = 'KALKAN KIRMA: Düşman kalkanını kırar, taşın geri seker.';
  } else if (matchedMove.resolution.captured) {
    severity = 'tactical';
    summary = 'ELE GEÇİRME: Rakip taşı yok eder (+1 Moral).';
  } else {
    summary = 'Hamleyi uygulamak için onayla.';
  }

  const needsConfirm =
    confirmAllMoves ||
    disobeyed ||
    matchedMove.isHazardous ||
    lethalWarning !== undefined ||
    isDrifted ||
    matchedMove.resolution.slid ||
    trapPrev.arrowPaths.length > 0 ||
    gasChainTiles.length > 0 ||
    explosiveBlastTiles.length > 0;

  return {
    kind: 'MOVE',
    targetCoord: { x: targetCoord.x, y: targetCoord.y },
    needsConfirm,
    severity,
    summaryText: summary,
    slidePath: matchedMove.resolution.path,
    finalPos: matchedMove.resolution.finalPos,
    plateArrowPaths: trapPrev.arrowPaths,
    gasChainTiles,
    explosiveBlastTiles,
    disobeyed,
    isDrifted,
    lethalWarning,
  };
}

/**
 * Computes individual enemy attack range + 5x5 aura preview when player taps an enemy piece.
 * Strictly consumes `VisibleState` (100% fair, zero fog leak).
 */
export function computeEnemyInspectionPreview(
  visible: VisibleState,
  enemyPiece: Piece,
): EnemyInspectionPreview {
  const attackCoords: Coord[] = [];
  for (let y = 0; y < visible.height; y++) {
    for (let x = 0; x < visible.width; x++) {
      if ((visible.fog[y]?.[x] ?? 'UNEXPLORED') === 'UNEXPLORED') continue;
      const tile = visible.tiles[y]?.[x];
      if (tile === null || tile === undefined || tile.type === 'WALL' || tile.type === 'PIT') {
        continue;
      }
      if (canPieceAttackSquare(visible, enemyPiece, { x, y })) {
        attackCoords.push({ x, y });
      }
    }
  }

  const auraTiles: Coord[] = [];
  if (
    (enemyPiece.type === 'SAINT_FAITH' || enemyPiece.type === 'SAINT_MADNESS') &&
    !isSilenced(enemyPiece)
  ) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const c = { x: enemyPiece.pos.x + dx, y: enemyPiece.pos.y + dy };
        if (inBounds(visible, c) && (visible.fog[c.y]?.[c.x] ?? 'UNEXPLORED') !== 'UNEXPLORED') {
          auraTiles.push(c);
        }
      }
    }
  }

  return {
    pieceId: enemyPiece.id,
    origin: { x: enemyPiece.pos.x, y: enemyPiece.pos.y },
    attackCoords,
    auraTiles,
    visionRadius: getPieceVisionRadius(visible, enemyPiece),
  };
}

/**
 * Computes firing lane + gas detonation preview when tapping a PRESSURE_PLATE or ARROW_EMITTER.
 */
export function computeTrapInspectionPreview(
  visible: VisibleState,
  coord: Coord,
): TrapInspectionPreview | null {
  if ((visible.fog[coord.y]?.[coord.x] ?? 'UNEXPLORED') === 'UNEXPLORED') return null;
  const tile = visible.tiles[coord.y]?.[coord.x];
  if (tile === null || tile === undefined || tile.trap === undefined) return null;

  if (tile.trap.kind === 'PRESSURE_PLATE') {
    const res = collectPlateTrapPreview(visible, [coord]);
    if (res.arrowPaths.length === 0) return null;
    return { origin: { x: coord.x, y: coord.y }, ...res };
  }

  if (tile.trap.kind === 'ARROW_EMITTER') {
    const traced = traceVisibleEmitterPreview(visible, coord, tile.trap);
    if (traced === null) return null;
    const gasChainTiles: Coord[] = [];
    const seen = new Set<string>();
    for (let g = 0; g < traced.gasHits.length; g++) {
      const chain = collectVisibleMiasmaChain(visible, traced.gasHits[g]!);
      for (let c = 0; c < chain.length; c++) {
        addUniqueCoord(gasChainTiles, seen, chain[c]!);
      }
    }
    return {
      origin: { x: coord.x, y: coord.y },
      arrowPaths: [traced.arrowPath],
      gasChainTiles,
    };
  }

  return null;
}

/**
 * Computes moral protection links (friendly KING or unsilenced SAINT_FAITH within Chebyshev <= 2)
 * when a fragile (composure === 1) piece is selected.
 */
export function computeMoralProtectionLinks(
  visible: VisibleState,
  selectedPiece: Piece,
): MoralProtectionLinks | null {
  if (isComposureImmune(selectedPiece) || selectedPiece.type === 'KING') return null;
  if (getComposure(selectedPiece) !== 1) return null;

  const protectors: Coord[] = [];
  for (let i = 0; i < visible.pieces.length; i++) {
    const other = visible.pieces[i]!;
    if (other.side !== selectedPiece.side) continue;
    const dist = Math.max(
      Math.abs(other.pos.x - selectedPiece.pos.x),
      Math.abs(other.pos.y - selectedPiece.pos.y),
    );
    if (dist > 2) continue;
    if (other.type === 'KING' || (other.type === 'SAINT_FAITH' && !isSilenced(other))) {
      protectors.push({ x: other.pos.x, y: other.pos.y });
    }
  }

  return { protected: protectors.length > 0, protectors };
}

/**
 * Anti-scouting check for fair 1x Campaign Undo:
 * Returns true if the move revealed a previously unseen enemy piece or enemy `?` silhouette.
 */
export function didActionRevealNewEnemyInfo(
  prevView: VisibleState,
  nextView: VisibleState,
  playerSide: 'PLAYER' | 'ENEMY' = 'PLAYER',
): boolean {
  const prevEnemyIds = new Set(
    prevView.pieces.filter((p) => p.side !== playerSide).map((p) => p.id),
  );
  for (let i = 0; i < nextView.pieces.length; i++) {
    const p = nextView.pieces[i]!;
    if (p.side !== playerSide && !prevEnemyIds.has(p.id)) {
      return true;
    }
  }

  const prevSil = new Set(prevView.silhouettes.map((s) => coordKey(s.pos)));
  for (let i = 0; i < nextView.silhouettes.length; i++) {
    const s = nextView.silhouettes[i]!;
    if (s.side !== playerSide && !prevSil.has(coordKey(s.pos))) {
      return true;
    }
  }
  return false;
}

/**
 * Detects a single unseen contextual micro-tip for first-time mechanic encounters.
 */
export function detectContextualFirstTip(opts: {
  visible: VisibleState;
  selectedPiece: Piece | null;
  inspectedCoord: Coord | null;
  seenTips: readonly string[];
}): ContextualTip | null {
  const seen = new Set(opts.seenTips);
  const { visible, selectedPiece, inspectedCoord } = opts;

  if (selectedPiece !== null) {
    if (!seen.has('COMPOSURE_LOW') && getComposure(selectedPiece) === 1 && !isComposureImmune(selectedPiece)) {
      return {
        id: 'COMPOSURE_LOW',
        title: 'İPUCU · KIRILGAN PSİKOLOJİ (1/3)',
        text: 'Kırılgan taşlar 45° yalpalar ve tehditli karede itaat etmeyebilir. Şah/Ocaklı yanında koru veya rakip yiyerek/Kuleye çıkarak +1 Moral topla!',
      };
    }
    if (!seen.has('PUSHER') && selectedPiece.traits.includes('PUSHER')) {
      return {
        id: 'PUSHER',
        title: 'İPUCU · İTİCİ (PUSH)',
        text: 'Bitişik düşmanı "İT" yeteneğiyle çukura, kazığa, baskı plakasına veya buza itip kombo yapabilirsin.',
      };
    }
    if (!seen.has('CHIMERA') && selectedPiece.type === 'CHIMERA') {
      return {
        id: 'CHIMERA',
        title: 'İPUCU · GULYABANİ (EFSUN TUTMAZ)',
        text: 'Donma, zehirli sis ve susturmaya bağışıktır; yediği son 2 özel taşın hareketini ve özelliklerini çalar.',
      };
    }
    if (!seen.has('SAINT') && (selectedPiece.type === 'SAINT_FAITH' || selectedPiece.type === 'SAINT_MADNESS')) {
      return {
        id: 'SAINT',
        title: 'İPUCU · AZİZE AURALARI (5×5)',
        text: 'Ocaklı 5×5 dostlara moral & 3 turda susturma verir; Meczup hız & kalkan delme + Kanlı Cinnet yükler.',
      };
    }
  }

  if (inspectedCoord !== null && (visible.fog[inspectedCoord.y]?.[inspectedCoord.x] ?? 'UNEXPLORED') !== 'UNEXPLORED') {
    const tile = visible.tiles[inspectedCoord.y]?.[inspectedCoord.x];
    if (tile !== null && tile !== undefined) {
      if (!seen.has('ICE') && tile.type === 'ICE') {
        return {
          id: 'ICE',
          title: 'İPUCU · BUZ ZEMİNİ',
          text: 'Buz üstüne giren taş durana veya engele çarpana dek düz kayar. Çukur önünde dikkatli nişan al!',
        };
      }
      if (!seen.has('MIASMA') && hasMiasma(tile)) {
        return {
          id: 'MIASMA',
          title: 'İPUCU · ZEHİRLİ SİS (MIASMA)',
          text: 'Miasma görüşü keser ve 2 tur sonunda boğar; alevli ok veya patlamayla temas edince zincirleme patlar!',
        };
      }
      if (!seen.has('PRESSURE_PLATE') && tile.trap?.kind === 'PRESSURE_PLATE') {
        return {
          id: 'PRESSURE_PLATE',
          title: 'İPUCU · KABLOLU TUZAK',
          text: 'Baskı plakasına basmak (veya düşmanı üstüne itmek) bakır kabloyla bağlı duvar okunu ateşler!',
        };
      }
      if (!seen.has('SPIKES') && tile.trap?.kind === 'SPIKES') {
        return {
          id: 'SPIKES',
          title: 'İPUCU · RİTİMLİ KAZIKLAR',
          text: 'Kazıklar 3 fazlı döner: Kapalı → Sarı Uyarı → Açık (Ölümcül). Sarı uyarı karesinden uzaklaş veya düşmanı üstüne it!',
        };
      }
      if (!seen.has('WATCHTOWER') && tile.type === 'WATCHTOWER') {
        return {
          id: 'WATCHTOWER',
          title: 'İPUCU · GÖZCÜ KULESİ',
          text: 'Kuleye çıkmak +2 kare görüş menzili sağlar ve taşın dayanıklılığını +1 toparlar.',
        };
      }
    }
  }

  return null;
}
