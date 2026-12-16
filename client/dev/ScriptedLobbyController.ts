// DEV/TEST FIXTURE ONLY — never imported by the game or by OnlineSession.
// It drives LobbyUI with scripted view states so layout and interaction can be
// verified without a server. It does not open sockets and is not a fake online mode.

import type { LobbyController } from '../lobby/controller';
import {
  HOLE_COLORS,
  MAX_SEATS,
  buildResultView,
  canHostStart,
  colorOption,
  createInitialLobbyState,
  isHostTransferCandidate,
  loadProfile,
  sanitizeRoomCode,
  saveProfile,
  type LobbyViewState,
  type MemberView,
  type PlayerProfile,
  type RankablePlayer,
  type RoomView,
} from '../lobby/model';

function makeMember(partial: Partial<MemberView> & { playerId: string; name: string; colorId: string }): MemberView {
  const c = colorOption(partial.colorId);
  return {
    colorA: c.colorA,
    colorB: c.colorB,
    colorC: c.colorC,
    isHost: false,
    isSelf: false,
    ready: false,
    isAi: false,
    online: true,
    ...partial,
  };
}

function names(count: number, names: string[]): Array<{ name: string; colorId: string }> {
  const palette = HOLE_COLORS.map((c) => c.id);
  const out: Array<{ name: string; colorId: string }> = [];
  for (let i = 0; i < count; i++) out.push({ name: names[i % names.length], colorId: palette[(i + 1) % palette.length] });
  return out;
}

export class ScriptedLobbyController implements LobbyController {
  private state: LobbyViewState;
  private listeners = new Set<(state: LobbyViewState) => void>();
  private timers: number[] = [];

  constructor(scenario = 'fresh') {
    this.state = createInitialLobbyState(loadProfile());
    this.applyScenario(scenario);
  }

  getViewState(): LobbyViewState {
    return this.state;
  }

  subscribe(listener: (state: LobbyViewState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const l of this.listeners) l(this.state);
  }

  private later(ms: number, fn: () => void): void {
    const id = window.setTimeout(() => {
      this.timers = this.timers.filter((t) => t !== id);
      fn();
    }, ms);
    this.timers.push(id);
  }

  private clearTimers(): void {
    for (const t of this.timers) window.clearTimeout(t);
    this.timers = [];
  }

  private resetToEntry(error: string | null = null): void {
    this.clearTimers();
    const profile = this.state.profile;
    this.state = { ...createInitialLobbyState(profile), error };
    this.emit();
  }

  private setMembers(members: MemberView[], patch: Partial<RoomView> = {}): void {
    const room = this.state.room;
    if (!room) return;
    this.state.room = { ...room, ...patch, members };
  }

  // -------------------------------------------------------------------------
  // Scenarios
  // -------------------------------------------------------------------------

  private applyScenario(scenario: string): void {
    const p = this.state.profile;
    switch (scenario) {
      case 'lobby-host':
      case 'lobby-ready': {
        const selfReady = scenario === 'lobby-ready';
        const profile: PlayerProfile = { name: p.name.trim() || '小桃', colorId: 'pink' };
        this.state = { ...createInitialLobbyState(profile), phase: 'lobby', connection: 'connected', rttMs: 42 };
        this.state.room = {
          roomId: 'fixture-room-1',
          code: 'K7M2QX',
          phase: 'lobby',
          hostId: 'p1',
          aiFill: false,
          maxPlayers: MAX_SEATS,
          roundId: null,
          roundNumber: 1,
          countdownEndsAt: null,
          countdownSeconds: null,
          members: [
            makeMember({ playerId: 'p1', name: profile.name, colorId: 'pink', isHost: true, isSelf: true, ready: selfReady }),
            makeMember({ playerId: 'p2', name: '阿澈', colorId: 'mint', ready: true }),
            makeMember({ playerId: 'p3', name: '布丁', colorId: 'grape', ready: selfReady }),
            makeMember({ playerId: 'p4', name: '小满', colorId: 'sun', ready: selfReady }),
          ],
        };
        break;
      }
      case 'lobby-guest': {
        const profile: PlayerProfile = { name: p.name.trim() || '小柚', colorId: 'sky' };
        this.state = { ...createInitialLobbyState(profile), phase: 'lobby', connection: 'connected', rttMs: 36 };
        this.state.room = {
          roomId: 'fixture-room-2',
          code: 'K7M2QX',
          phase: 'lobby',
          hostId: 'p1',
          aiFill: false,
          maxPlayers: MAX_SEATS,
          roundId: null,
          roundNumber: 1,
          countdownEndsAt: null,
          countdownSeconds: null,
          members: [
            makeMember({ playerId: 'p1', name: '星河旅人', colorId: 'mint', isHost: true, ready: true }),
            makeMember({ playerId: 'p2', name: '薄荷汽水', colorId: 'grape', ready: true }),
            makeMember({ playerId: 'p3', name: profile.name, colorId: 'sky', isSelf: true, ready: false }),
          ],
        };
        break;
      }
      case 'lobby-full': {
        const profile: PlayerProfile = { name: '小桃', colorId: 'pink' };
        this.state = { ...createInitialLobbyState(profile), phase: 'lobby', connection: 'connected', rttMs: 58 };
        const extra = names(6, ['星河旅人', '薄荷汽水', '阿澈', '布丁', '小满', '星河旅人']);
        this.state.room = {
          roomId: 'fixture-room-3',
          code: 'K7M2QX',
          phase: 'lobby',
          hostId: 'p1',
          aiFill: true,
          maxPlayers: MAX_SEATS,
          roundId: null,
          roundNumber: 1,
          countdownEndsAt: null,
          countdownSeconds: null,
          members: [
            makeMember({ playerId: 'p1', name: '小桃', colorId: 'pink', isHost: true, isSelf: true, ready: true }),
            ...extra.map((e, i) =>
              makeMember({ playerId: `p${i + 2}`, name: e.name, colorId: e.colorId, ready: i < 5 }),
            ),
            makeMember({ playerId: 'ai_1', name: '桃桃', colorId: 'coral', isAi: true, ready: true }),
          ],
        };
        break;
      }
      case 'lobby-transfer': {
        const profile: PlayerProfile = { name: '小桃', colorId: 'pink' };
        this.state = { ...createInitialLobbyState(profile), phase: 'lobby', connection: 'connected', rttMs: 48 };
        this.state.room = {
          roomId: 'fixture-room-6',
          code: 'K7M2QX',
          phase: 'lobby',
          hostId: 'p1',
          aiFill: true,
          maxPlayers: MAX_SEATS,
          roundId: null,
          roundNumber: 1,
          countdownEndsAt: null,
          countdownSeconds: null,
          members: [
            makeMember({ playerId: 'p1', name: '小桃', colorId: 'pink', isHost: true, isSelf: true, ready: true }),
            makeMember({ playerId: 'p2', name: '阿澈', colorId: 'mint', ready: true }),
            makeMember({ playerId: 'p3', name: '星河旅人超长名字', colorId: 'grape', ready: true }),
            makeMember({ playerId: 'p4', name: '掉线的朋友', colorId: 'sun', ready: false, online: false }),
            makeMember({ playerId: 'p5', name: '薄荷汽水', colorId: 'sky', ready: true }),
            makeMember({ playerId: 'p6', name: '布丁', colorId: 'coral', ready: true }),
            makeMember({ playerId: 'p7', name: '小满', colorId: 'lime', ready: false }),
            makeMember({ playerId: 'ai_1', name: '桃桃', colorId: 'rose', isAi: true, ready: true }),
          ],
        };
        break;
      }
      case 'countdown': {
        this.applyScenario('lobby-ready');
        if (this.state.room) {
          this.state.phase = 'countdown';
          this.state.room.phase = 'countdown';
          this.state.room.roundId = 'fixture-round-1';
          this.state.room.countdownEndsAt = Date.now() + 3000;
          this.state.room.countdownSeconds = 3;
        }
        break;
      }
      case 'result-tie': {
        const profile: PlayerProfile = { name: '星河旅人', colorId: 'pink' };
        this.state = { ...createInitialLobbyState(profile), phase: 'result', connection: 'connected', rttMs: 47 };
        const members = [
          makeMember({ playerId: 'h1', name: '星河旅人', colorId: 'pink', isHost: true, isSelf: true, ready: true }),
          makeMember({ playerId: 'h2', name: '阿澈', colorId: 'mint', ready: true }),
          makeMember({ playerId: 'h3', name: '薄荷汽水', colorId: 'grape', ready: true }),
          makeMember({ playerId: 'h4', name: '小满', colorId: 'sun', ready: true }),
          makeMember({ playerId: 'h5', name: '布丁', colorId: 'sky', ready: true }),
          makeMember({ playerId: 'ai1', name: '桃桃', colorId: 'coral', isAi: true, ready: true }),
        ];
        this.state.room = {
          roomId: 'fixture-room-4',
          code: 'K7M2QX',
          phase: 'ended',
          hostId: 'h1',
          aiFill: true,
          maxPlayers: MAX_SEATS,
          roundId: 'fixture-round-7',
          roundNumber: 1,
          countdownEndsAt: null,
          countdownSeconds: null,
          members,
        };
        const players: RankablePlayer[] = [
          { holeId: 'h1', name: '星河旅人', score: 3280, buildingsEaten: 12, holesEaten: 2, colorA: '#ff3d9a', colorB: '#22e3ff', colorC: '#ffe04a', isSelf: true, isAi: false },
          { holeId: 'h2', name: '阿澈', score: 3280, buildingsEaten: 10, holesEaten: 1, colorA: '#2fe0b0', colorB: '#baffea', colorC: '#fff', isSelf: false, isAi: false },
          { holeId: 'h3', name: '薄荷汽水', score: 2140, buildingsEaten: 8, holesEaten: 0, colorA: '#9a6bff', colorB: '#e3d0ff', colorC: '#fff', isSelf: false, isAi: false },
          { holeId: 'h4', name: '小满', score: 1560, buildingsEaten: 5, holesEaten: 0, colorA: '#ffb020', colorB: '#ffe58a', colorC: '#fff', isSelf: false, isAi: false },
          { holeId: 'h5', name: '布丁', score: 980, buildingsEaten: 3, holesEaten: 0, colorA: '#2f9bff', colorB: '#b5e0ff', colorC: '#fff', isSelf: false, isAi: false },
          { holeId: 'ai1', name: '桃桃', score: 420, buildingsEaten: 1, holesEaten: 0, colorA: '#ff5f6d', colorB: '#ffc2c7', colorC: '#fff', isSelf: false, isAi: true },
        ];
        this.state.result = buildResultView('fixture-round-7', 'K7M2QX', players, members.map((m) => m.playerId), false);
        break;
      }
      case 'result-lose': {
        const profile: PlayerProfile = { name: '小柚', colorId: 'sky' };
        this.state = { ...createInitialLobbyState(profile), phase: 'result', connection: 'connected', rttMs: 39 };
        const members = [
          makeMember({ playerId: 'h1', name: '阿澈', colorId: 'mint', isHost: true, ready: true }),
          makeMember({ playerId: 'h2', name: '星河旅人', colorId: 'pink', ready: true }),
          makeMember({ playerId: 'h3', name: '小柚', colorId: 'sky', isSelf: true, ready: true }),
          makeMember({ playerId: 'h4', name: '布丁', colorId: 'grape', ready: true }),
        ];
        this.state.room = {
          roomId: 'fixture-room-5',
          code: 'K7M2QX',
          phase: 'ended',
          hostId: 'h1',
          aiFill: false,
          maxPlayers: MAX_SEATS,
          roundId: 'fixture-round-8',
          roundNumber: 1,
          countdownEndsAt: null,
          countdownSeconds: null,
          members,
        };
        const players: RankablePlayer[] = [
          { holeId: 'h1', name: '阿澈', score: 3400, buildingsEaten: 13, holesEaten: 2, colorA: '#2fe0b0', colorB: '#baffea', colorC: '#fff', isSelf: false, isAi: false },
          { holeId: 'h2', name: '星河旅人', score: 2600, buildingsEaten: 10, holesEaten: 1, colorA: '#ff3d9a', colorB: '#22e3ff', colorC: '#ffe04a', isSelf: false, isAi: false },
          { holeId: 'h3', name: '小柚', score: 1980, buildingsEaten: 7, holesEaten: 1, colorA: '#2f9bff', colorB: '#b5e0ff', colorC: '#fff', isSelf: true, isAi: false },
          { holeId: 'h4', name: '布丁', score: 1240, buildingsEaten: 4, holesEaten: 0, colorA: '#9a6bff', colorB: '#e3d0ff', colorC: '#fff', isSelf: false, isAi: false },
        ];
        this.state.result = buildResultView('fixture-round-8', 'K7M2QX', players, members.map((m) => m.playerId), false);
        break;
      }
      case 'reconnecting': {
        this.applyScenario('lobby-host');
        this.state.connection = 'reconnecting';
        this.state.reconnectAttempt = 2;
        this.state.reconnectDeadlineAt = Date.now() + 12000;
        break;
      }
      case 'playing-reconnect': {
        this.applyScenario('lobby-host');
        this.state.phase = 'playing';
        if (this.state.room) {
          this.state.room.phase = 'playing';
          this.state.room.roundId = 'fixture-round-2';
        }
        this.state.connection = 'reconnecting';
        this.state.reconnectAttempt = 1;
        this.state.reconnectDeadlineAt = Date.now() + 10000;
        break;
      }
      case 'fresh':
      default:
        break;
    }
  }

  // -------------------------------------------------------------------------
  // LobbyController
  // -------------------------------------------------------------------------

  updateProfile(profile: PlayerProfile): void {
    const next: PlayerProfile = {
      name: profile.name.slice(0, 12),
      colorId: colorOption(profile.colorId).id,
    };
    this.state = { ...this.state, profile: next };
    saveProfile(next);
    this.emit();
  }

  createRoom(): void {
    const profile = this.state.profile;
    const name = profile.name.trim().slice(0, 12) || '小桃';
    this.state = { ...this.state, busy: true, error: null, connection: 'connecting', profile: { ...profile, name } };
    saveProfile(this.state.profile);
    this.emit();
    this.later(140, () => {
      this.state = { ...this.state, phase: 'lobby', busy: false, connection: 'connected', rttMs: 41, error: null, result: null };
      this.state.room = {
        roomId: 'fixture-room-new',
        code: 'K7M2QX',
        phase: 'lobby',
        hostId: 'p1',
        aiFill: false,
        maxPlayers: MAX_SEATS,
        roundId: null,
        roundNumber: 1,
        countdownEndsAt: null,
        countdownSeconds: null,
        members: [
          makeMember({ playerId: 'p1', name, colorId: profile.colorId, isHost: true, isSelf: true, ready: false }),
          makeMember({ playerId: 'p2', name: '阿澈', colorId: 'mint', ready: true }),
        ],
      };
      this.emit();
    });
  }

  joinRoom(rawCode: string): void {
    const code = sanitizeRoomCode(rawCode);
    const profile = this.state.profile;
    const name = profile.name.trim().slice(0, 12) || '玩家';
    this.state = { ...this.state, busy: true, error: null, connection: 'connecting', profile: { ...profile, name } };
    saveProfile(this.state.profile);
    this.emit();
    this.later(140, () => {
      if (code.startsWith('OLD') || code === '000000') {
        this.state = { ...this.state, busy: false, connection: 'idle', error: '房间不存在或邀请已失效，请确认房间码' };
        this.emit();
        return;
      }
      this.state = { ...this.state, phase: 'lobby', busy: false, connection: 'connected', rttMs: 38, error: null, result: null };
      this.state.room = {
        roomId: 'fixture-room-join',
        code,
        phase: 'lobby',
        hostId: 'h1',
        aiFill: false,
        maxPlayers: MAX_SEATS,
        roundId: null,
        roundNumber: 1,
        countdownEndsAt: null,
        countdownSeconds: null,
        members: [
          makeMember({ playerId: 'h1', name: '星河旅人', colorId: 'mint', isHost: true, ready: true }),
          makeMember({ playerId: 'h2', name: '薄荷汽水', colorId: 'grape', ready: true }),
          makeMember({ playerId: 'p-self', name, colorId: profile.colorId, isSelf: true, ready: false }),
        ],
      };
      this.emit();
    });
  }

  leaveRoom(): void {
    this.resetToEntry(null);
  }

  setReady(ready: boolean): void {
    const room = this.state.room;
    if (!room || room.phase !== 'lobby') return;
    this.setMembers(
      room.members.map((m) => (m.isSelf ? { ...m, ready } : m)),
      { aiFill: room.aiFill },
    );
    this.emit();
  }

  setAiFill(enabled: boolean): void {
    const room = this.state.room;
    if (!room || room.phase !== 'lobby') return;
    const self = room.members.find((m) => m.isSelf);
    if (!self || room.hostId !== self.playerId) return;
    // Docs: changing the AI fill option resets every ready state.
    this.setMembers(
      room.members.map((m) => (m.isAi ? m : { ...m, ready: false })),
      { aiFill: enabled },
    );
    this.emit();
  }

  openHostTransfer(): void {
    const room = this.state.room;
    const self = room?.members.find((m) => m.isSelf);
    if (!room || room.phase !== 'lobby' || self?.isAi || room.hostId !== self?.playerId) return;
    if (!room.members.some(isHostTransferCandidate)) {
      this.state = { ...this.state, transferHostOpen: false, transferHostTargetId: null, transferHostSubmitting: false };
      this.emit();
      return;
    }
    this.state = {
      ...this.state,
      transferHostOpen: true,
      transferHostTargetId: null,
      transferHostSubmitting: false,
      error: null,
    };
    this.emit();
  }

  selectHostTransferTarget(playerId: string): void {
    const room = this.state.room;
    const self = room?.members.find((m) => m.isSelf);
    if (!room || room.phase !== 'lobby' || !this.state.transferHostOpen || this.state.transferHostSubmitting) return;
    if (!self || self.isAi || room.hostId !== self.playerId) return;
    const target = room.members.find((m) => m.playerId === playerId);
    if (!target || !isHostTransferCandidate(target)) return;
    this.state = { ...this.state, transferHostTargetId: playerId, error: null };
    this.emit();
  }

  cancelHostTransfer(): void {
    if (this.state.transferHostSubmitting) return;
    if (!this.state.transferHostOpen && this.state.transferHostTargetId === null) return;
    this.state = {
      ...this.state,
      transferHostOpen: false,
      transferHostTargetId: null,
      transferHostSubmitting: false,
      error: null,
    };
    this.emit();
  }

  confirmHostTransfer(): void {
    const room = this.state.room;
    const self = room?.members.find((m) => m.isSelf);
    if (!room || room.phase !== 'lobby' || !self || self.isAi || room.hostId !== self.playerId) return;
    if (!this.state.transferHostOpen || this.state.transferHostSubmitting) return;
    const target = room.members.find((m) => m.playerId === this.state.transferHostTargetId);
    if (!target || !isHostTransferCandidate(target)) {
      this.state = { ...this.state, transferHostTargetId: null, transferHostSubmitting: false };
      this.emit();
      return;
    }
    this.state = { ...this.state, transferHostSubmitting: true, error: null };
    this.emit();
    this.later(180, () => {
      const current = this.state.room;
      const currentSelf = current?.members.find((m) => m.isSelf);
      const currentTarget = current?.members.find((m) => m.playerId === target.playerId);
      if (!current || !currentSelf || current.hostId !== currentSelf.playerId || !currentTarget || !isHostTransferCandidate(currentTarget)) {
        this.state = {
          ...this.state,
          transferHostTargetId: null,
          transferHostSubmitting: false,
          error: '转让目标已失效，请重新选择',
        };
        this.emit();
        return;
      }
      this.state = {
        ...this.state,
        transferHostOpen: false,
        transferHostTargetId: null,
        transferHostSubmitting: false,
        notice: `已将房主转让给 ${currentTarget.name}`,
        room: {
          ...current,
          hostId: currentTarget.playerId,
          members: current.members.map((m) => ({ ...m, isHost: m.playerId === currentTarget.playerId })),
        },
      };
      this.emit();
    });
  }

  startGame(): void {
    const room = this.state.room;
    const self = room?.members.find((m) => m.isSelf);
    if (!room || !self || !canHostStart(room, self.playerId).ok) return;
    this.state = { ...this.state, phase: 'countdown', error: null };
    this.state.room = {
      ...room,
      phase: 'countdown',
      roundId: `fixture-round-${room.roundNumber}`,
      countdownEndsAt: Date.now() + 3000,
      countdownSeconds: 3,
    };
    this.emit();
    this.later(3000, () => {
      const r = this.state.room;
      if (!r) return;
      this.state = { ...this.state, phase: 'playing' };
      this.state.room = { ...r, phase: 'playing', countdownEndsAt: null, countdownSeconds: null };
      this.emit();
    });
  }

  rematch(): void {
    if (!this.state.result) return;
    this.state = { ...this.state, result: { ...this.state.result, rematchPending: true } };
    this.emit();
    this.later(260, () => {
      const room = this.state.room;
      if (!room) return;
      this.state = { ...this.state, phase: 'lobby', result: null, notice: '新一局已准备，房主可开始游戏' };
      this.state.room = {
        ...room,
        phase: 'lobby',
        roundId: null,
        roundNumber: room.roundNumber + 1,
        countdownEndsAt: null,
        countdownSeconds: null,
        members: room.members.map((m) => (m.isAi ? m : { ...m, ready: m.isSelf })),
      };
      this.emit();
    });
  }

  reconnectNow(): void {
    if (this.state.connection !== 'reconnecting') return;
    const nextAttempt = this.state.reconnectAttempt + 1;
    if (nextAttempt >= 4) {
      this.state = {
        ...this.state,
        connection: 'connected',
        reconnectAttempt: 0,
        reconnectDeadlineAt: null,
        rttMs: 44,
      };
    } else {
      this.state = { ...this.state, connection: 'reconnecting', reconnectAttempt: nextAttempt };
    }
    this.emit();
  }

  closeEntry(): void {
    if (this.state.phase === 'entry' && (this.state.busy || this.state.connection === 'connecting')) {
      this.resetToEntry(null);
    }
  }
}
