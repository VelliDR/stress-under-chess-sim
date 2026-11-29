import { describe, expect, it } from 'vitest';
import { createEmptyTiles, createTile, getLegalMoves } from '../src/engine/board';
import { buildLegalMovesMeta } from '../src/engine/psychology';
import { createGameState, stepGame } from '../src/engine/reducer';
import { getLegalAbilities } from '../src/engine/traits';
import { Piece } from '../src/engine/types';
import { getVisibleState, getVisibleStateForPerspective } from '../src/engine/visibility';
import {
  computeActionConsequencePreview,
  computeEnemyInspectionPreview,
  computeMoralProtectionLinks,
  computeTrapInspectionPreview,
  detectContextualFirstTip,
  didActionRevealNewEnemyInfo,
} from '../src/ui/tacticalPreview';

function makePiece(overrides: Partial<Piece> & Pick<Piece, 'id' | 'type' | 'side' | 'pos'>): Piece {
  return {
    traits: [],
    shieldActive: false,
    frozenTurns: 0,
    hasMoved: false,
    aggro: 'ACTIVE',
    usedDashThisTurn: false,
    wasVisibleAtTurnStart: true,
    composure: 3,
    ...overrides,
  };
}

describe('Tactical Preview, Morale Recovery & Fair 1x Undo Helpers', () => {
  it('recovers +1 Composure when a stressed piece lands on a WATCHTOWER (capped at 3)', () => {
    const tiles = createEmptyTiles(8, 8);
    tiles[4]![4] = createTile('WATCHTOWER');
    const state = createGameState({
      width: 8,
      height: 8,
      tiles,
      pieces: [
        makePiece({ id: 'p_king', type: 'KING', side: 'PLAYER', pos: { x: 0, y: 7 } }),
        makePiece({ id: 'p_rook', type: 'ROOK', side: 'PLAYER', pos: { x: 4, y: 6 }, composure: 1 }),
        makePiece({ id: 'e_king', type: 'KING', side: 'ENEMY', pos: { x: 7, y: 0 } }),
      ],
      turn: 'PLAYER',
    });

    const res = stepGame(state, { type: 'MOVE', pieceId: 'p_rook', to: { x: 4, y: 4 } });
    expect(res.error).toBeUndefined();
    const movedRook = res.nextState.pieces.find((p) => p.id === 'p_rook')!;
    expect(movedRook.composure).toBe(2);
    expect(
      res.events.some(
        (e) =>
          e.type === 'COMPOSURE_CHANGED' &&
          e.pieceId === 'p_rook' &&
          e.from === 1 &&
          e.to === 2 &&
          e.reason === 'WATCHTOWER',
      ),
    ).toBe(true);
  });

  it('flags disobedience before clicking and respects confirmAllMoves setting', () => {
    const tiles = createEmptyTiles(8, 8);
    const state = createGameState({
      width: 8,
      height: 8,
      tiles,
      pieces: [
        makePiece({ id: 'p_king', type: 'KING', side: 'PLAYER', pos: { x: 0, y: 7 } }),
        makePiece({ id: 'p_rook', type: 'ROOK', side: 'PLAYER', pos: { x: 4, y: 6 }, composure: 1 }),
        makePiece({ id: 'e_rook', type: 'ROOK', side: 'ENEMY', pos: { x: 4, y: 4 } }),
        makePiece({ id: 'e_king', type: 'KING', side: 'ENEMY', pos: { x: 7, y: 0 } }),
      ],
      turn: 'PLAYER',
    });

    const visible = getVisibleStateForPerspective(state, 'OMNISCIENT');
    const rook = visible.pieces.find((p) => p.id === 'p_rook')!;
    const legalMoves = getLegalMoves(visible, rook, null);
    const legalMovesMeta = buildLegalMovesMeta(visible, rook, legalMoves, visible.fog, visible.turnNumber);
    const legalAbilities = getLegalAbilities(visible, rook, null);

    // Move onto threatened square (4, 5) — attacked by enemy rook at (4, 4), far from King
    const disobeyPreview = computeActionConsequencePreview({
      visible,
      selectedPiece: rook,
      targetCoord: { x: 4, y: 5 },
      legalMoves,
      legalMovesMeta,
      legalAbilities,
      activeAbility: null,
      confirmAllMoves: false,
    });
    expect(disobeyPreview).not.toBeNull();
    expect(disobeyPreview!.disobeyed).toBe(true);
    expect(disobeyPreview!.needsConfirm).toBe(true);
    expect(disobeyPreview!.severity).toBe('danger');

    // Safe move to (3, 6): 1-tap when confirmAllMoves=false, 2-tap when confirmAllMoves=true
    const safeFast = computeActionConsequencePreview({
      visible,
      selectedPiece: rook,
      targetCoord: { x: 3, y: 6 },
      legalMoves,
      legalMovesMeta,
      legalAbilities,
      activeAbility: null,
      confirmAllMoves: false,
    });
    expect(safeFast).not.toBeNull();
    expect(safeFast!.disobeyed).toBe(false);
    expect(safeFast!.needsConfirm).toBe(false);

    const safeConfirmAll = computeActionConsequencePreview({
      visible,
      selectedPiece: rook,
      targetCoord: { x: 3, y: 6 },
      legalMoves,
      legalMovesMeta,
      legalAbilities,
      activeAbility: null,
      confirmAllMoves: true,
    });
    expect(safeConfirmAll!.needsConfirm).toBe(true);
  });

  it('previews pressure plate -> flaming arrow emitter -> BFS miasma chain detonation', () => {
    const tiles = createEmptyTiles(8, 8);
    tiles[4]![4] = createTile('PLAIN', 0, undefined, {
      trap: { kind: 'PRESSURE_PLATE', id: 'pl1', targetIds: ['em1'], cooldown: 0, maxCooldown: 1 },
    });
    tiles[2]![1] = createTile('WALL', 0, undefined, {
      trap: {
        kind: 'ARROW_EMITTER',
        id: 'em1',
        dir: { dx: 1, dy: 0 },
        flaming: true,
        piercing: false,
        ammo: null,
      },
    });
    tiles[2]![4] = createTile('PLAIN', 0, undefined, { gas: { kind: 'MIASMA', turnsRemaining: null } });
    tiles[2]![5] = createTile('PLAIN', 0, undefined, { gas: { kind: 'MIASMA', turnsRemaining: null } });
    tiles[1]![5] = createTile('PLAIN', 0, undefined, { gas: { kind: 'MIASMA', turnsRemaining: null } });

    const state = createGameState({
      width: 8,
      height: 8,
      tiles,
      pieces: [
        makePiece({ id: 'p_king', type: 'KING', side: 'PLAYER', pos: { x: 0, y: 7 } }),
        makePiece({ id: 'p_rook', type: 'ROOK', side: 'PLAYER', pos: { x: 4, y: 6 } }),
        makePiece({ id: 'e_king', type: 'KING', side: 'ENEMY', pos: { x: 7, y: 0 } }),
      ],
      turn: 'PLAYER',
    });

    const visible = getVisibleStateForPerspective(state, 'OMNISCIENT');
    const rook = visible.pieces.find((p) => p.id === 'p_rook')!;
    const legalMoves = getLegalMoves(visible, rook, null);
    const legalMovesMeta = buildLegalMovesMeta(visible, rook, legalMoves, visible.fog, visible.turnNumber);

    const preview = computeActionConsequencePreview({
      visible,
      selectedPiece: rook,
      targetCoord: { x: 4, y: 4 },
      legalMoves,
      legalMovesMeta,
      legalAbilities: [],
      activeAbility: null,
    });
    expect(preview).not.toBeNull();
    expect(preview!.needsConfirm).toBe(true);
    expect(preview!.plateArrowPaths).toHaveLength(1);
    expect(preview!.plateArrowPaths[0]!.flaming).toBe(true);
    expect(preview!.gasChainTiles).toHaveLength(3);

    // Direct trap inspection on the pressure plate produces the same firing lane + gas chain
    const trapInspect = computeTrapInspectionPreview(visible, { x: 4, y: 4 });
    expect(trapInspect).not.toBeNull();
    expect(trapInspect!.arrowPaths).toHaveLength(1);
    expect(trapInspect!.gasChainTiles).toHaveLength(3);
  });

  it('previews PUSH into pit and EXPLOSIVE capture blast zones', () => {
    const tiles = createEmptyTiles(8, 8);
    tiles[3]![4] = createTile('PIT');

    const state = createGameState({
      width: 8,
      height: 8,
      tiles,
      pieces: [
        makePiece({ id: 'p_king', type: 'KING', side: 'PLAYER', pos: { x: 0, y: 7 } }),
        makePiece({ id: 'p_push', type: 'ROOK', side: 'PLAYER', pos: { x: 4, y: 5 }, traits: ['PUSHER'] }),
        makePiece({ id: 'e_victim', type: 'PAWN', side: 'ENEMY', pos: { x: 4, y: 4 }, traits: ['EXPLOSIVE'] }),
        makePiece({ id: 'e_king', type: 'KING', side: 'ENEMY', pos: { x: 7, y: 0 } }),
      ],
      turn: 'PLAYER',
    });

    const visible = getVisibleStateForPerspective(state, 'OMNISCIENT');
    const pusher = visible.pieces.find((p) => p.id === 'p_push')!;
    const legalMoves = getLegalMoves(visible, pusher, null);
    const legalMovesMeta = buildLegalMovesMeta(visible, pusher, legalMoves, visible.fog, visible.turnNumber);
    const legalAbilities = getLegalAbilities(visible, pusher, null);

    const pushPreview = computeActionConsequencePreview({
      visible,
      selectedPiece: pusher,
      targetCoord: { x: 4, y: 4 },
      legalMoves,
      legalMovesMeta,
      legalAbilities,
      activeAbility: 'PUSH',
    });
    expect(pushPreview).not.toBeNull();
    expect(pushPreview!.kind).toBe('PUSH');
    expect(pushPreview!.pushFellInPit).toBe(true);
    expect(pushPreview!.needsConfirm).toBe(true);

    const capturePreview = computeActionConsequencePreview({
      visible,
      selectedPiece: pusher,
      targetCoord: { x: 4, y: 4 },
      legalMoves,
      legalMovesMeta,
      legalAbilities,
      activeAbility: null,
    });
    expect(capturePreview).not.toBeNull();
    expect(capturePreview!.kind).toBe('MOVE');
    expect(capturePreview!.explosiveBlastTiles.length).toBeGreaterThanOrEqual(3);
    expect(capturePreview!.needsConfirm).toBe(true);
  });

  it('computes enemy inspection attack coords, Saint 5x5 aura, and fragile moral protection links', () => {
    const tiles = createEmptyTiles(8, 8);
    const state = createGameState({
      width: 8,
      height: 8,
      tiles,
      pieces: [
        makePiece({ id: 'p_king', type: 'KING', side: 'PLAYER', pos: { x: 2, y: 6 } }),
        makePiece({ id: 'p_fragile', type: 'KNIGHT', side: 'PLAYER', pos: { x: 4, y: 6 }, composure: 1 }),
        makePiece({ id: 'p_far', type: 'PAWN', side: 'PLAYER', pos: { x: 7, y: 6 }, composure: 1 }),
        makePiece({ id: 'e_saint', type: 'SAINT_FAITH', side: 'ENEMY', pos: { x: 4, y: 2 } }),
        makePiece({ id: 'e_king', type: 'KING', side: 'ENEMY', pos: { x: 7, y: 0 } }),
      ],
      turn: 'PLAYER',
    });

    const visible = getVisibleStateForPerspective(state, 'OMNISCIENT');
    const saint = visible.pieces.find((p) => p.id === 'e_saint')!;
    const enemyInspect = computeEnemyInspectionPreview(visible, saint);
    expect(enemyInspect.attackCoords.length).toBeGreaterThan(0);
    expect(enemyInspect.auraTiles.length).toBe(25);

    const protectedLinks = computeMoralProtectionLinks(
      visible,
      visible.pieces.find((p) => p.id === 'p_fragile')!,
    );
    expect(protectedLinks).not.toBeNull();
    expect(protectedLinks!.protected).toBe(true);
    expect(protectedLinks!.protectors).toEqual([{ x: 2, y: 6 }]);

    const unprotectedLinks = computeMoralProtectionLinks(
      visible,
      visible.pieces.find((p) => p.id === 'p_far')!,
    );
    expect(unprotectedLinks).not.toBeNull();
    expect(unprotectedLinks!.protected).toBe(false);
  });

  it('blocks fair Campaign Undo when a move reveals a new enemy or silhouette, and emits one-time contextual tips', () => {
    const tiles = createEmptyTiles(9, 9);
    tiles[7]![2] = createTile('WATCHTOWER');
    const state = createGameState({
      width: 9,
      height: 9,
      tiles,
      pieces: [
        makePiece({ id: 'p_king', type: 'KING', side: 'PLAYER', pos: { x: 1, y: 8 } }),
        makePiece({ id: 'p_rook', type: 'ROOK', side: 'PLAYER', pos: { x: 4, y: 7 }, traits: ['PUSHER'] }),
        makePiece({ id: 'e_hidden', type: 'PAWN', side: 'ENEMY', pos: { x: 4, y: 1 } }),
        makePiece({ id: 'e_king', type: 'KING', side: 'ENEMY', pos: { x: 8, y: 0 } }),
      ],
      turn: 'PLAYER',
    });

    const prevView = getVisibleState(state, 'PLAYER');
    // Small sideways move doesn't uncover enemy at (4,1)
    const safeRes = stepGame(state, { type: 'MOVE', pieceId: 'p_rook', to: { x: 3, y: 7 } });
    const safeNextView = getVisibleState(safeRes.nextState, 'PLAYER');
    expect(didActionRevealNewEnemyInfo(prevView, safeNextView, 'PLAYER')).toBe(false);

    // Big advance north uncovers enemy at (4,1) (or its ? silhouette)
    const scoutRes = stepGame(state, { type: 'MOVE', pieceId: 'p_rook', to: { x: 4, y: 3 } });
    const scoutNextView = getVisibleState(scoutRes.nextState, 'PLAYER');
    expect(didActionRevealNewEnemyInfo(prevView, scoutNextView, 'PLAYER')).toBe(true);

    // Contextual first-encounter micro-tips
    const rook = prevView.pieces.find((p) => p.id === 'p_rook')!;
    const tip1 = detectContextualFirstTip({
      visible: prevView,
      selectedPiece: rook,
      inspectedCoord: null,
      seenTips: [],
    });
    expect(tip1?.id).toBe('PUSHER');

    const tip2 = detectContextualFirstTip({
      visible: prevView,
      selectedPiece: rook,
      inspectedCoord: { x: 2, y: 7 },
      seenTips: ['PUSHER'],
    });
    expect(tip2?.id).toBe('WATCHTOWER');

    const tip3 = detectContextualFirstTip({
      visible: prevView,
      selectedPiece: rook,
      inspectedCoord: { x: 2, y: 7 },
      seenTips: ['PUSHER', 'WATCHTOWER'],
    });
    expect(tip3).toBeNull();
  });
});
