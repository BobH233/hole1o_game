import type { LobbyViewState, PlayerProfile } from './model';

/**
 * Commands the lobby UI can issue. `OnlineSession` is the production
 * implementation; the removable dev harness supplies a scripted one for
 * layout/interaction screenshots only.
 */
export interface LobbyController {
  getViewState(): LobbyViewState;
  subscribe(listener: (state: LobbyViewState) => void): () => void;
  /** Stores the in-progress nickname / colour choice (used by later create/join commands). */
  updateProfile(profile: PlayerProfile): void;
  createRoom(): void;
  joinRoom(code: string): void;
  /** Leave the current room (lobby, countdown, game or result) and return to the entry screen. */
  leaveRoom(): void;
  setReady(ready: boolean): void;
  setAiFill(enabled: boolean): void;
  /** Opens the host-transfer picker (current online lobby host only). */
  openHostTransfer(): void;
  /** Selects an online human teammate as the proposed successor; does not transfer yet. */
  selectHostTransferTarget(playerId: string): void;
  /** Cancels the picker/confirmation without sending anything. */
  cancelHostTransfer(): void;
  /** Sends the transfer request for the confirmed target; server roomState is authoritative. */
  confirmHostTransfer(): void;
  startGame(): void;
  /** "再来一局": return to the room lobby and mark ready again. */
  rematch(): void;
  reconnectNow(): void;
  /** Cancel a pending entry connection and release the socket. */
  closeEntry(): void;
}
